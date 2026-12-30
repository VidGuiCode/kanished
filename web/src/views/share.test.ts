import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { RoomInfo } from "../api/client";
import { b64u } from "../crypto/b64u";
import { parseLink } from "../crypto/link";
import { deriveLinkSecret } from "../crypto/secrets";
import type { DeviceRoom } from "../device/rooms";
import { makeState, TEST_ROOM } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import type { RoomSession, SessionEvent } from "../room/session";
import { ApiClient, ApiError } from "../api/client";
import { messageFor } from "../api/messages";
import { hashSecret } from "../crypto/secrets";
import { importKey, seal } from "../crypto/aead";
import { aiAppsLine, LINKS_CHECKING, LINKS_NOT_CHECKED, oldTokensLine, openShareDialog, shareLinks, TOKENS_NOT_CHECKED } from "./share";

const HOST = "http://localhost:8080";
const KEY = new Uint8Array(32).fill(1);
const OWNER = new Uint8Array(32).fill(2);

// tokenRevoked of every fake session: told about each token of the old link that was revoked (P2-FIX-36).
const tokenRevoked = vi.fn<(tokenId: string) => void>();

// The subscribers of the fake sessions: tell gives them what the stream says.
const listeners = new Set<(e: SessionEvent) => void>();
const tell = (e: SessionEvent): void => {
  for (const fn of [...listeners]) fn(e);
};

// leaveNoDialog closes the dialog of a test. One that stays open would go on answering what later tests tell, and look at
// its page three seconds later, when the page can be gone.
const leaveNoDialog = (): void => {
  for (const button of document.querySelectorAll<HTMLElement>(".share-close")) button.click();
  listeners.clear(); // some tests take a dialog off the page without closing it
};

function fakeSession(role: "owner" | "edit" | "view", secret: Uint8Array = OWNER, linkVersions?: { view: number; edit: number }): RoomSession {
  const state = makeState();
  const session = {
    roomId: TEST_ROOM,
    role,
    state,
    link: { host: HOST, roomId: TEST_ROOM, key: KEY, secret },
    api: new ApiClient({ secret }),
    info: { role, linkVersions } as RoomInfo,
    setLinkVersions: (v: { view: number; edit: number }) => {
      session.info = { ...session.info, linkVersions: v };
    },
    send: vi.fn(async () => ({ ok: true as const, id: "x" })),
    tokenRevoked,
    subscribe: (fn: (e: SessionEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return session as unknown as RoomSession;
}

// The dialog derives its links with WebCrypto, which Node runs off the main thread: every test
// waits for the element it checks (waitUntil), never for a fixed number of ticks (P2-FIX-26).
const rowsShown = (): boolean => document.querySelector(".share-row") !== null;
const errorShown = (): boolean => document.querySelector(".dialog .state-error") !== null;

describe("shareLinks", () => {
  it("owner with versions 1/1: both links parse, share the key and carry the derived secrets", async () => {
    const links = await shareLinks({
      roomId: TEST_ROOM,
      host: HOST,
      key: KEY,
      role: "owner",
      secret: OWNER,
      linkVersions: { view: 1, edit: 1 },
    });
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.role)).toEqual(["edit", "view"]);
    for (const l of links) {
      expect(l.link).not.toBeNull();
      const parsed = parseLink(l.link as string);
      expect(parsed.roomId).toBe(TEST_ROOM);
      expect(parsed.host).toBe(HOST);
      expect(b64u(parsed.key)).toBe(b64u(KEY));
      expect(b64u(parsed.secret)).toBe(b64u(await deriveLinkSecret(OWNER, l.role, 1)));
    }
  });

  it("owner with versions 2/3 derives at those versions", async () => {
    const links = await shareLinks({
      roomId: TEST_ROOM,
      host: HOST,
      key: KEY,
      role: "owner",
      secret: OWNER,
      linkVersions: { view: 3, edit: 2 },
    });
    const edit = parseLink(links[0]?.link as string);
    const view = parseLink(links[1]?.link as string);
    expect(b64u(edit.secret)).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 2)));
    expect(b64u(view.secret)).toBe(b64u(await deriveLinkSecret(OWNER, "view", 3)));
  });

  it("owner with link version 0 gets legacy entries (link null)", async () => {
    const links = await shareLinks({
      roomId: TEST_ROOM,
      host: HOST,
      key: KEY,
      role: "owner",
      secret: OWNER,
      linkVersions: { view: 0, edit: 0 },
    });
    expect(links).toEqual([
      { role: "edit", link: null },
      { role: "view", link: null },
    ]);
  });

  it("owner without linkVersions → error (the dialog shows the error state)", async () => {
    await expect(
      shareLinks({ roomId: TEST_ROOM, host: HOST, key: KEY, role: "owner", secret: OWNER }),
    ).rejects.toThrowError("no link versions");
  });

  it("member (edit) gets exactly one entry: its own join link; viewer its own view link", async () => {
    const editSecret = new Uint8Array(32).fill(4);
    const member = await shareLinks({ roomId: TEST_ROOM, host: HOST, key: KEY, role: "edit", secret: editSecret });
    expect(member).toHaveLength(1);
    expect(member[0]?.role).toBe("edit");
    expect(parseLink(member[0]?.link as string).secret).toEqual(editSecret);
    const viewer = await shareLinks({ roomId: TEST_ROOM, host: HOST, key: KEY, role: "view", secret: editSecret });
    expect(viewer).toHaveLength(1);
    expect(viewer[0]?.role).toBe("view");
  });
});

describe("openShareDialog", () => {
  afterEach(() => {
    leaveNoDialog();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  function device(role: "owner" | "edit" | "view"): DeviceRoom {
    return {
      roomId: TEST_ROOM,
      host: HOST,
      link: `${HOST}/r/${TEST_ROOM}#k=${b64u(KEY)}&t=${b64u(OWNER)}`,
      role,
      name: "Uni project",
      memberId: "BBBBBBBBBBB",
      memberName: "Ana",
      joined: true,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: 1,
      lastOpenedAt: 2,
    };
  }

  it("owner: two rows with the derived links, Copy success text, QR toggle, 'Owner key…' button", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(() => document.querySelectorAll(".share-row").length === 2, "the two share rows");
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Share “Uni project”");
    const rows = Array.from(document.querySelectorAll(".share-row"));
    expect(rows.map((r) => r.getAttribute("data-role"))).toEqual(["edit", "view"]);
    expect(rows[0]?.querySelector("h3")?.textContent).toBe("Join link — can edit");
    expect(rows[1]?.querySelector("h3")?.textContent).toBe("View link — view only");
    // The heading is no label: each field has its own name for a screen reader (P2-FIX-37).
    expect(rows.map((r) => r.querySelector(".share-link")?.getAttribute("aria-label"))).toEqual(["Join link", "View link"]);
    expect(document.querySelector(".share-dialog")?.textContent).toContain("Anyone with a link can open this room.");
    expect(rows.map((r) => r.querySelector(".share-copy")?.getAttribute("aria-label"))).toEqual(["Copy edit link", "Copy view-only link"]);
    expect(rows[1]?.querySelector(".share-qr-toggle")?.getAttribute("aria-label")).toBe("Show QR code for view-only link");
    const link0 = (rows[0]?.querySelector(".share-link") as HTMLInputElement).value;
    expect(b64u(parseLink(link0).secret)).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 1)));

    (rows[0]?.querySelector(".share-copy") as HTMLElement).click();
    await waitUntil(() => rows[0]?.querySelector(".share-copy")?.textContent === "Copied", "the Copied text");
    await waitUntil(() => document.querySelector("[aria-live]")?.textContent === "Copied edit link.", "the edit link announcement");
    expect(rows[0]?.querySelector(".share-native")).toBeNull(); // no phone: Copy is the way (P2-FIX-54)
    expect((navigator.clipboard.writeText as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(link0);

    (rows[0]?.querySelector(".share-qr-toggle") as HTMLElement).click();
    await waitUntil(() => rows[0]?.querySelector(".share-qr svg") !== null, "the first QR code");
    expect(rows[0]?.querySelector(".share-qr-toggle")?.getAttribute("aria-label")).toBe("Hide QR code for edit link");
    (rows[1]?.querySelector(".share-qr-toggle") as HTMLElement).click();
    await waitUntil(() => rows[1]?.querySelector(".share-qr svg") !== null, "the second QR code");
    expect(rows.map((r) => r.querySelector(".share-qr svg")?.getAttribute("aria-label"))).toEqual(["QR code of the join link", "QR code of the view link"]);
    (rows[0]?.querySelector(".share-qr-toggle") as HTMLElement).click();
    expect(rows[0]?.querySelector(".share-qr")?.getAttribute("style")).toContain("none");

    expect(document.querySelector(".owner-key-button")?.textContent).toBe("Owner key…");
    // It opens a dialog: secondary, so the Share dialog has no filled button (P2-FIX-28).
    expect(document.querySelector(".owner-key-button")?.classList.contains("secondary-button")).toBe(true);
  });

  it("asks with the client of the open room, which hears that the room is gone (P4-04)", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: "room_not_found", message: "" } }), { status: 404 }));
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    const gone = (session.api.onGone = vi.fn());
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(() => gone.mock.calls.length > 0, "the word that the room is gone");
  });

  it("the focus is on the first Copy button once the links are shown (P2-FIX-32)", async () => {
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    void openShareDialog(session, { device: device("owner") });
    // While the links are being prepared the only control is Close.
    expect(document.activeElement?.classList.contains("share-close")).toBe(true);
    // A browser takes the focus from a button that a rebuild removes; jsdom does not.
    (document.activeElement as HTMLElement).blur();
    await waitUntil(() => document.querySelectorAll(".share-row").length === 2, "the two share rows");
    await waitUntil(() => document.activeElement?.classList.contains("share-copy") === true, "the focus on Copy");
    expect(document.activeElement).toBe(document.querySelector('.share-row[data-role="edit"] .share-copy'));
  });

  it("copy failure selects the text and shows 'Press Ctrl+C to copy.'", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(rowsShown, "the share rows");
    const row = document.querySelector(".share-row") as HTMLElement;
    (row.querySelector(".share-copy") as HTMLElement).click();
    await waitUntil(() => row.querySelector(".share-copy-note")?.textContent !== "", "the copy note");
    expect(row.querySelector(".share-copy-note")?.textContent).toBe("Press Ctrl+C to copy.");
    expect(document.activeElement?.classList.contains("share-link")).toBe(true);
  });

  // openOnPhone opens the owner's dialog in the phone layout with the given navigator parts.
  async function openOnPhone(parts: Record<string, unknown>): Promise<HTMLElement> {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal("navigator", { ...navigator, ...parts });
    void openShareDialog(fakeSession("owner", OWNER, { view: 1, edit: 1 }), { device: device("owner") });
    await waitUntil(rowsShown, "the share rows");
    return document.querySelector(".share-row") as HTMLElement;
  }

  it("on a phone “Share link” hands the link to the phone's share sheet; closing it says nothing (P2-FIX-54)", async () => {
    const share = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("closed", "AbortError"))
      .mockRejectedValueOnce(new DOMException("already open", "InvalidStateError")) // a double tap
      .mockRejectedValueOnce(new Error("no"));
    const row = await openOnPhone({ share });
    const button = row.querySelector(".share-native") as HTMLElement;
    expect(button.textContent).toBe("Share link");
    expect(row.querySelector(".share-native")?.getAttribute("aria-label")).toBe("Share link: edit link");
    expect(Array.from(row.querySelectorAll(".share-actions button")).map((b) => b.textContent)).toEqual(["Share link", "Copy", "Show QR code"]);
    button.click();
    await waitUntil(() => share.mock.calls.length === 1, "the share sheet");
    expect(share).toHaveBeenCalledWith({ url: (row.querySelector(".share-link") as HTMLInputElement).value });
    button.click();
    await waitUntil(() => share.mock.calls.length === 2, "the second tap");
    await new Promise((done) => setTimeout(done, 0));
    expect(row.querySelector(".share-copy-note")?.textContent).toBe("");
    button.click();
    await waitUntil(() => row.querySelector(".share-copy-note")?.textContent !== "", "the note");
    expect(row.querySelector(".share-copy-note")?.textContent).toBe("Sharing did not work. Use Copy.");
  });

  it("on a phone that cannot share or copy, the note speaks of touching, not of Ctrl (P2-FIX-54)", async () => {
    const row = await openOnPhone({ share: undefined, clipboard: undefined });
    expect(row.querySelector(".share-native")).toBeNull();
    (row.querySelector(".share-copy") as HTMLElement).click();
    await waitUntil(() => row.querySelector(".share-copy-note")?.textContent !== "", "the note");
    expect(row.querySelector(".share-copy-note")?.textContent).toBe("The link is selected. Touch and hold it, then choose Copy.");
    expect(document.activeElement).toBe(row.querySelector(".share-link"));
  });

  it("member: one join row plus the 'Only the owner…' line and no 'Owner key…' button", async () => {
    const editSecret = new Uint8Array(32).fill(4);
    const session = fakeSession("edit", editSecret);
    void openShareDialog(session, { device: device("edit") });
    await waitUntil(rowsShown, "the share rows");
    const rows = Array.from(document.querySelectorAll(".share-row"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("data-role")).toBe("edit");
    expect((rows[0]?.querySelector(".share-link") as HTMLInputElement).value).toContain(`t=${b64u(editSecret)}`);
    expect(document.querySelector(".share-dialog")?.textContent).toContain("Only the owner can share a view-only link.");
    expect(document.querySelector(".owner-key-button")).toBeNull();
  });

  it("viewer: one view row, no member line, no owner-key button", async () => {
    const session = fakeSession("view", new Uint8Array(32).fill(5));
    void openShareDialog(session, { device: device("view") });
    await waitUntil(rowsShown, "the share rows");
    const rows = Array.from(document.querySelectorAll(".share-row"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("data-role")).toBe("view");
    expect(document.querySelector(".share-dialog")?.textContent).not.toContain("Only the owner");
    expect(document.querySelector(".owner-key-button")).toBeNull();
  });

  it("legacy room (version 0): the legacy text instead of a link input", async () => {
    const session = fakeSession("owner", OWNER, { view: 0, edit: 0 });
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(rowsShown, "the share rows");
    expect(document.querySelectorAll(".share-link")).toHaveLength(0);
    expect(document.querySelectorAll(".share-legacy")).toHaveLength(2);
    expect(document.querySelector(".share-dialog")?.textContent).toContain("This room was made before Kanished could show links again.");
  });

  it("owner without linkVersions → error state with a Try again button", async () => {
    const session = fakeSession("owner");
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(errorShown, "the error state");
    const err = document.querySelector(".dialog .state-error");
    expect(err).not.toBeNull();
    expect(err?.querySelector("button")?.textContent).toBe("Try again");
  });

  it("the error keeps Close, and Try again closes this dialog and opens a new one (P2-FIX-05)", async () => {
    const session = fakeSession("owner");
    void openShareDialog(session, { device: device("owner") });
    await waitUntil(errorShown, "the error state");
    // Close is still there next to the error.
    expect(document.querySelector(".dialog-actions .share-close")?.textContent).toBe("Close");

    // The second attempt works (the room info now has link versions): the old dialog is gone and
    // exactly one is open, with the links.
    session.setLinkVersions({ view: 1, edit: 1 });
    const retry = document.querySelector(".dialog .state-error button") as HTMLElement;
    retry.click();
    await waitUntil(() => document.querySelectorAll(".share-link").length === 2, "the links of the new dialog");
    expect(document.querySelectorAll(".dialog-backdrop").length).toBe(1);
    expect(document.querySelectorAll(".share-link").length).toBe(2);
  });
});

// storedBefore is what the fake server has stored until the first reset arrives; from then on the
// handler of the test answers. openOwnerShare sets it to the versions the dialog opens with.
let storedBefore: { view: number; edit: number } | null = null;

// fakeApiClient builds an ApiClient whose fetch is the given handler and records every call.
function fakeApiClient(handler: (call: { url: string; init: RequestInit }) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    if (storedBefore !== null && call.url.endsWith(`/rooms/${TEST_ROOM}`) && !calls.some((c) => c.url.includes("/links/"))) {
      return jsonResponse(200, roomInfoBody(storedBefore));
    }
    return handler(call);
  });
  return { calls, api: new ApiClient({ secret: OWNER, fetchFn: fetchFn as unknown as typeof fetch }) };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// roomInfoBody is what GET /rooms/{id} answers in these tests.
function roomInfoBody(linkVersions: { view: number; edit: number }) {
  return {
    roomId: TEST_ROOM,
    role: "owner",
    createdAt: 1,
    lastActivityAt: 1,
    expiresAt: 2,
    inactivityDays: 30,
    webConnectorActive: false,
    limits: { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20, maxRoomSize: 52428800 },
    sizeBytes: 0,
    formatVersion: 1,
    linkVersions,
  };
}

describe("openShareDialog reset link (P2-18)", () => {
  afterEach(() => {
    leaveNoDialog();
    storedBefore = null;
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    localStorage.clear();
  });

  function device(role: "owner" | "edit" | "view"): DeviceRoom {
    return {
      roomId: TEST_ROOM,
      host: HOST,
      link: `${HOST}/r/${TEST_ROOM}#k=${b64u(KEY)}&t=${b64u(OWNER)}`,
      role,
      name: "Uni project",
      memberId: "BBBBBBBBBBB",
      memberName: "Ana",
      joined: true,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: 1,
      lastOpenedAt: 2,
    };
  }

  // openOwnerShare opens the dialog with a fake API, waits for its rows and returns the row of a
  // role from this (the newest) Share dialog.
  async function openOwnerShare(
    api: ApiClient,
    linkVersions: { view: number; edit: number },
    role: "edit" | "view" = "edit",
  ): Promise<HTMLElement> {
    storedBefore = linkVersions;
    void openShareDialog(fakeSession("owner", OWNER, linkVersions), { device: device("owner"), api });
    // openDialog runs before the first await, so the newest .share-dialog is this one.
    const shares = document.querySelectorAll(".share-dialog");
    const share = shares[shares.length - 1] as HTMLElement;
    await waitUntil(() => share.querySelector(".share-row") !== null, "the share rows");
    return share.querySelector(`.share-row[data-role="${role}"]`) as HTMLElement;
  }

  // confirmOpen clicks Reset on the row and returns the text of the confirm dialog.
  async function confirmOpen(row: HTMLElement): Promise<string> {
    const before = document.querySelectorAll(".dialog").length;
    (row.querySelector(".share-reset") as HTMLElement).click();
    await waitUntil(() => document.querySelectorAll(".dialog").length > before, "the confirm dialog");
    const dialogs = document.querySelectorAll(".dialog");
    const dialog = dialogs[dialogs.length - 1] as HTMLElement;
    return dialog.textContent ?? "";
  }

  // resetDone waits until the rows were rebuilt with the "New link" note of a finished reset.
  const resetDone = (): Promise<void> =>
    waitUntil(() => document.querySelector(".share-reset-note") !== null, "the rebuilt rows");
  // retryShown waits until the row's reset status offers its Try again or Reload button.
  const retryShown = (row: HTMLElement): Promise<void> =>
    waitUntil(() => row.querySelector(".share-reset-status .retry-button") !== null, "the retry button");

  it("the confirm text carries the OQ-19 sentence for both rows", async () => {
    const { api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 1, edit: 1 })));
    for (const role of ["edit", "view"] as const) {
      const row = await openOwnerShare(api, { view: 1, edit: 1 }, role);
      const text = await confirmOpen(row);
      expect(text).toContain(role === "edit" ? "Reset the join link?" : "Reset the view link?");
      expect(text).toContain("The old link stops working at once.");
      expect(text).toContain("People who already opened the board can still read what their browser already shows. To lock them out completely, use Move to a fresh room.");
    }
  });

  it("Reset link is a quiet remove action in both rows; the red button is only in the question (P2-FIX-54)", async () => {
    const { api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 1, edit: 1 })));
    for (const role of ["edit", "view"] as const) {
      const row = await openOwnerShare(api, { view: 1, edit: 1 }, role);
      const reset = row.querySelector(".share-reset") as HTMLElement;
      expect(reset.textContent).toBe("Reset link");
      expect(reset.getAttribute("aria-label")).toBe(role === "edit" ? "Reset link: join link" : "Reset link: view link");
      expect(reset.classList.contains("remove-button")).toBe(true);
      expect(row.querySelectorAll(".remove-button").length).toBe(1);
      expect(row.querySelector(".danger-button")).toBeNull();
    }
  });

  it("the question starts on Cancel, with and without tokens to revoke (P2-FIX-32)", async () => {
    const { api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 1, edit: 1 })));
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    const dialogs = document.querySelectorAll(".dialog");
    const question = dialogs[dialogs.length - 1] as HTMLElement;
    expect(document.activeElement).toBe(question.querySelector(".dialog-cancel"));
  });

  it("cancel sends nothing", async () => {
    const { calls, api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 1, edit: 1 })));
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    const confirmBox = document.querySelector(".dialog-confirm")?.closest(".dialog") as HTMLElement;
    (confirmBox.querySelector(".dialog-cancel") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".dialog-confirm") === null, "the confirm dialog to close");
    // The declined confirm returns from resetRow in a few microtasks; no real work is left.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // A started reset turns the button into "Resetting…" before any WebCrypto work: it never did.
    expect(row.querySelector(".share-reset")?.textContent).toBe("Reset link");
    expect(calls.filter((c) => c.url.includes("/links/"))).toHaveLength(0);
    expect(row.querySelector(".share-reset-note")).toBeNull();
  });

  it("confirm sends the hash of the next derived secret with version + 1 and shows the new link", async () => {
    const { calls, api } = fakeApiClient((call) =>
      call.init.method === "POST" ? new Response(null, { status: 204 }) : jsonResponse(200, roomInfoBody({ view: 1, edit: 2 })),
    );
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await resetDone();

    const post = calls.find((c) => c.url.includes("/links/"));
    expect(post?.url).toBe(`/api/v1/rooms/${TEST_ROOM}/links/edit`);
    expect(post?.init.method).toBe("POST");
    const body = JSON.parse(String(post?.init.body)) as { secretHash: string; version: number };
    expect(body.version).toBe(2);
    expect(body.secretHash).toBe(await hashSecret(await deriveLinkSecret(OWNER, "edit", 2)));
    // The secret itself never leaves the browser.
    expect(String(post?.init.body)).not.toContain(b64u(await deriveLinkSecret(OWNER, "edit", 2)));

    // The rows were rebuilt from the refreshed room info.
    const rebuilt = document.querySelector('.share-row[data-role="edit"]') as HTMLElement;
    expect(rebuilt.querySelector(".share-reset-note")?.textContent).toBe("New link — the old one no longer works.");
    const link = (rebuilt.querySelector(".share-link") as HTMLInputElement).value;
    expect(b64u(parseLink(link).secret)).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 2)));
    expect(calls.some((c) => c.url.endsWith(`/rooms/${TEST_ROOM}`) && (c.init.method ?? "GET") === "GET")).toBe(true);
  });

  it("a failed reset keeps the same version for Try again", async () => {
    let fail = true;
    const { calls, api } = fakeApiClient((call) => {
      if (call.init.method === "POST" && fail) return jsonResponse(502, { error: { code: "internal", message: "x" } });
      if (call.init.method === "POST") return new Response(null, { status: 204 });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: 2 }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await retryShown(row);
    expect(row.querySelector(".share-reset-status")?.textContent).toContain("Something went wrong on the server.");
    expect(row.querySelector(".share-reset-status .retry-button")?.textContent).toBe("Try again");

    fail = false;
    (row.querySelector(".share-reset-status .retry-button") as HTMLElement).click();
    await resetDone();
    const posts = calls.filter((c) => c.url.includes("/links/"));
    expect(posts).toHaveLength(2);
    const bodies = posts.map((p) => JSON.parse(String(p.init.body)) as { version: number });
    expect(bodies.map((b) => b.version)).toEqual([2, 2]);
  });

  it("a 409 offers Reload, which re-reads the room info and rebuilds the rows", async () => {
    const { calls, api } = fakeApiClient((call) => {
      if (call.init.method === "POST") {
        return jsonResponse(409, { error: { code: "conflict", message: "This link was reset on another device. Reload and try again." } });
      }
      return jsonResponse(200, roomInfoBody({ view: 1, edit: 3 }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await retryShown(row);
    const status = row.querySelector(".share-reset-status") as HTMLElement;
    expect(status.textContent).toContain("Someone else changed this at the same time. Try again.");
    const reload = status.querySelector(".retry-button") as HTMLElement;
    expect(reload.textContent).toBe("Reload");

    reload.click();
    await waitUntil(() => !row.isConnected, "the rebuilt rows");
    // The rebuilt row shows the version the server really has.
    const rebuilt = document.querySelector('.share-row[data-role="edit"]') as HTMLElement;
    const link = (rebuilt.querySelector(".share-link") as HTMLInputElement).value;
    expect(b64u(parseLink(link).secret)).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 3)));
    expect(calls.filter((c) => c.url.includes("/links/"))).toHaveLength(1); // Reload sends no reset
  });

  it("a legacy row resets to version 1 and shows its link", async () => {
    // The server gains link version 1 for the view link as soon as the reset went through.
    let versions = { view: 0, edit: 0 };
    const { calls, api } = fakeApiClient((call) => {
      if (call.init.method === "POST") {
        versions = { view: 1, edit: 0 };
        return new Response(null, { status: 204 });
      }
      return jsonResponse(200, roomInfoBody(versions));
    });
    const row = await openOwnerShare(api, { view: 0, edit: 0 }, "view");
    expect(row.querySelector(".share-link")).toBeNull();
    await confirmOpen(row);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await resetDone();
    const post = calls.find((c) => c.url.includes("/links/"));
    expect(post?.url).toBe(`/api/v1/rooms/${TEST_ROOM}/links/view`);
    const body = JSON.parse(String(post?.init.body)) as { secretHash: string; version: number };
    expect(body.version).toBe(1);
    expect(body.secretHash).toBe(await hashSecret(await deriveLinkSecret(OWNER, "view", 1)));
    const rebuilt = document.querySelector('.share-row[data-role="view"]') as HTMLElement;
    expect(rebuilt.querySelector(".share-link")).not.toBeNull();
    expect(rebuilt.querySelector(".share-reset-note")).not.toBeNull();
  });

  // ---- The API tokens of the old link (P3-02, OQ-19) ----

  async function tokenRow(tokenId: string, name: string, createdBy?: { role: "edit" | "view" | "owner"; linkVersion: number }, keyBytes = KEY) {
    const nameBlob = await seal(await importKey(keyBytes), TEST_ROOM, "token-name", new TextEncoder().encode(JSON.stringify({ name })));
    return { tokenId, kind: "local", rights: "edit", nameBlob, createdAt: 1, lastUsedAt: null, ...(createdBy ? { createdBy } : {}) };
  }

  // tokenApi answers the token list, a revoke, a reset and the room info. onRevoke may answer a
  // DELETE itself (a failure); linkVersions is what the room info says after the reset.
  function tokenApi(
    tokens: unknown[] | "fail",
    o: { onRevoke?: (tokenId: string, nth: number) => Response | null; linkVersions?: { view: number; edit: number } } = {},
  ) {
    let revokes = 0;
    return fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens") && method === "GET") {
        return tokens === "fail" ? jsonResponse(500, { error: { code: "internal", message: "x" } }) : jsonResponse(200, { tokens });
      }
      if (call.url.includes("/tokens/") && method === "DELETE") {
        revokes += 1;
        return o.onRevoke?.(call.url.slice(call.url.lastIndexOf("/") + 1), revokes) ?? new Response(null, { status: 204 });
      }
      if (method === "POST") return new Response(null, { status: 204 });
      return jsonResponse(200, roomInfoBody(o.linkVersions ?? { view: 1, edit: 2 }));
    });
  }

  type Call = { url: string; init: RequestInit };
  const resets = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes("/links/"));
  const revoked = (calls: Call[]): string[] =>
    calls.filter((c) => c.init.method === "DELETE").map((c) => c.url.slice(c.url.lastIndexOf("/") + 1));
  // The reset dialog is the newest dialog; its buttons, in their order.
  const resetDialog = (): HTMLElement => {
    const dialogs = document.querySelectorAll(".dialog");
    return dialogs[dialogs.length - 1] as HTMLElement;
  };
  const resetButtons = (): (string | null)[] =>
    Array.from(resetDialog().querySelectorAll(".share-reset-actions button")).map((b) => b.textContent);
  const revokeStatus = (): HTMLElement => document.querySelector(".share-revoke-status") as HTMLElement;

  it("oldTokensLine counts one token and several", () => {
    expect(oldTokensLine(["Agent A"])).toBe("1 API token was created with the old link: Agent A.");
    expect(oldTokensLine(["Agent A", "Agent B"])).toBe("2 API tokens were created with the old link: Agent A, Agent B.");
  });

  it("the join row lists exactly the tokens created with the current join link", async () => {
    const { api } = tokenApi([
      await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
      await tokenRow("tokenid0002", "Owner made", { role: "owner", linkVersion: 1 }),
      await tokenRow("tokenid0003", "Older link", { role: "edit", linkVersion: 0 }),
      await tokenRow("tokenid0004", "Newer link", { role: "edit", linkVersion: 2 }),
      await tokenRow("tokenid0005", "No creator"),
      await tokenRow("tokenid0006", "Agent B", { role: "edit", linkVersion: 1 }),
    ]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    const text = await confirmOpen(row);
    expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe(
      "2 API tokens were created with the old link: Agent A, Agent B.",
    );
    expect(text).toContain("The old link stops working at once.");
    expect(resetButtons()).toEqual(["Cancel", "Reset only", "Reset and revoke these"]);
    // One destructive button; "Reset only" is the secondary one.
    expect(resetDialog().querySelector(".share-reset-only")?.classList.contains("secondary-button")).toBe(true);
    expect(resetDialog().querySelector(".dialog-confirm")?.textContent).toBe("Reset and revoke these");
    for (const other of ["Owner made", "Older link", "Newer link", "No creator"]) expect(text).not.toContain(other);
  });

  it("names the AI apps that stay connected, whoever's link is reset, and never revokes them (P3-19)", async () => {
    expect(aiAppsLine(["Claude"])).toBe("The AI app Claude stays connected. You can disconnect it under AI connections.");
    const web = async (id: string, name: string) => ({ ...(await tokenRow(id, name, { role: "owner", linkVersion: 1 })), kind: "web" as const });
    const { calls, api } = tokenApi([
      await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
      await tokenRow("tokenid0002", "Owner made", { role: "owner", linkVersion: 1 }),
      await web("tokenid0003", "Claude"),
      await web("tokenid0004", "Cursor"),
    ]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    const text = await confirmOpen(row);
    expect(resetDialog().querySelector(".share-reset-apps")?.textContent).toBe(
      "These AI apps stay connected: Claude, Cursor. You can disconnect them under AI connections.",
    );
    expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe("1 API token was created with the old link: Agent A.");
    // "Reset and revoke these" means the tokens, so their line is the last one (P3-FIX-13).
    expect(resetDialog().querySelector(".share-reset-apps + .share-reset-tokens + .dialog-actions")).not.toBeNull();
    expect(text).not.toContain("Owner made");
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => revokeStatus().textContent !== "", "the revoke status");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("a name that cannot be read is listed with the fallback text", async () => {
    const { api } = tokenApi([await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }, new Uint8Array(32).fill(9))]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe(
      "1 API token was created with the old link: (name could not be read).",
    );
  });

  it("no token of the old link: the plain two-button question; the view row never lists a join-link token", async () => {
    const { api } = tokenApi([
      await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
      await tokenRow("tokenid0002", "Owner made", { role: "owner", linkVersion: 1 }),
    ]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 }, "view");
    const text = await confirmOpen(row);
    expect(text).toContain("Reset the view link?");
    expect(resetButtons()).toEqual(["Cancel", "Reset"]);
    expect(resetDialog().querySelector(".share-reset-tokens")).toBeNull();
    expect(resetDialog().querySelector(".share-reset-unchecked")).toBeNull();
    expect(text).not.toContain("Agent A");
  });

  it("the token list cannot be read: the dialog says so and the reset still works", async () => {
    const { calls, api } = tokenApi("fail");
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    expect(resetDialog().querySelector(".share-reset-unchecked")?.textContent).toBe("The API tokens could not be checked.");
    expect(TOKENS_NOT_CHECKED).toBe("The API tokens could not be checked.");
    expect(resetButtons()).toEqual(["Cancel", "Reset"]);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await resetDone();
    expect(resets(calls)).toHaveLength(1);
    expect(revoked(calls)).toEqual([]);
    expect(revokeStatus().textContent).toBe("");
  });

  it("Reset and revoke these: one reset, then one revoke per listed token and no other", async () => {
    tokenRevoked.mockClear();
    const { calls, api } = tokenApi([
      await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
      await tokenRow("tokenid0002", "Owner made", { role: "owner", linkVersion: 1 }),
      await tokenRow("tokenid0003", "Agent B", { role: "edit", linkVersion: 1 }),
    ]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(resets(calls)).toHaveLength(1);
    expect(resets(calls)[0]?.url).toBe(`/api/v1/rooms/${TEST_ROOM}/links/edit`);
    expect(revoked(calls)).toEqual(["tokenid0001", "tokenid0003"]);
    // Their agents are marked as revoked from now on: the session is told (P2-FIX-36).
    expect(tokenRevoked.mock.calls).toEqual(revoked(calls).map((id) => [id]));
    // The link is reset first; the tokens go after it.
    const resetAt = calls.findIndex((c) => c.url.includes("/links/"));
    const firstRevokeAt = calls.findIndex((c) => c.init.method === "DELETE");
    expect(resetAt).toBeLessThan(firstRevokeAt);
    expect(revokeStatus().textContent).toBe("The API tokens of the old link were revoked.");
    // The rows show the new link, and the result line stays below them.
    expect(document.querySelector(".share-reset-note")).not.toBeNull();
    expect(revokeStatus().isConnected).toBe(true);
  });

  it("Reset only: the reset is sent and no token is revoked", async () => {
    const { calls, api } = tokenApi([await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".share-reset-only") as HTMLElement).click();
    await resetDone();
    expect(resets(calls)).toHaveLength(1);
    expect(revoked(calls)).toEqual([]);
    expect(revokeStatus().textContent).toBe("");
  });

  it("Cancel with listed tokens: nothing is reset and nothing is revoked", async () => {
    const { calls, api } = tokenApi([await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })]);
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-cancel") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-reset-only") === null, "the reset dialog to close");
    await waitUntil(() => !(row.querySelector(".share-reset") as HTMLButtonElement).disabled, "the Reset button to return");
    expect(row.querySelector(".share-reset")?.textContent).toBe("Reset link");
    expect(resets(calls)).toHaveLength(0);
    expect(revoked(calls)).toEqual([]);
  });

  it("a failed revoke names the token and Try again revokes only what is left, never the link again", async () => {
    let failB = true;
    const { calls, api } = tokenApi(
      [
        await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
        await tokenRow("tokenid0002", "Agent B", { role: "edit", linkVersion: 1 }),
        await tokenRow("tokenid0003", "Agent C", { role: "edit", linkVersion: 1 }),
      ],
      {
        onRevoke: (tokenId) =>
          tokenId === "tokenid0002" && failB ? jsonResponse(500, { error: { code: "internal", message: "x" } }) : null,
      },
    );
    tokenRevoked.mockClear();
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => revokeStatus().querySelector(".retry-button") !== null, "the revoke retry");
    expect(revokeStatus().querySelector(".state-error-inline")?.textContent).toBe("Could not revoke Agent B.");
    expect(revokeStatus().querySelector(".retry-button")?.textContent).toBe("Try again");
    expect(revoked(calls)).toEqual(["tokenid0001", "tokenid0002"]);
    expect(tokenRevoked.mock.calls).toEqual([["tokenid0001"]]); // the page knows of the one that is gone
    // The link was reset all the same: the new link shows.
    expect(document.querySelector(".share-reset-note")).not.toBeNull();

    failB = false;
    (revokeStatus().querySelector(".retry-button") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001", "tokenid0002", "tokenid0002", "tokenid0003"]);
    expect(resets(calls)).toHaveLength(1);
    expect(revokeStatus().querySelector(".retry-button")).toBeNull();
  });

  it("a listed token that is already gone counts as revoked", async () => {
    const { calls, api } = tokenApi(
      [
        await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
        await tokenRow("tokenid0002", "Agent B", { role: "edit", linkVersion: 1 }),
      ],
      { onRevoke: (tokenId) => (tokenId === "tokenid0001" ? jsonResponse(404, { error: { code: "not_found", message: "x" } }) : null) },
    );
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001", "tokenid0002"]);
  });

  it("a failed reset keeps the chosen tokens for Try again and revokes them after it worked", async () => {
    let fail = true;
    const tokens = [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })];
    const { calls, api } = fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens")) return jsonResponse(200, { tokens });
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (method === "POST" && fail) return jsonResponse(502, { error: { code: "internal", message: "x" } });
      if (method === "POST") return new Response(null, { status: 204 });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: 2 }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await retryShown(row);
    // Nothing is revoked while the link still works.
    expect(revoked(calls)).toEqual([]);
    fail = false;
    (row.querySelector(".share-reset-status .retry-button") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(resets(calls)).toHaveLength(2);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    // The retry asked nothing again: the list was read once for the question and once after the reset.
    expect(calls.filter((c) => c.url.endsWith("/tokens"))).toHaveLength(2);
  });

  it("a 409 keeps the chosen tokens: Reload revokes them, because the old link is gone", async () => {
    const { calls, row } = await conflictWithChosenToken(3);
    (row.querySelector(".share-reset-status .retry-button") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(resets(calls)).toHaveLength(1);
  });

  it("Reload revokes nothing while the server still has the old link version", async () => {
    const { calls, row } = await conflictWithChosenToken(1);
    (row.querySelector(".share-reset-status .retry-button") as HTMLElement).click();
    await waitUntil(() => !row.isConnected, "the rebuilt rows");
    await new Promise((r) => setTimeout(r, 20));
    expect(revoked(calls)).toEqual([]);
  });

  // conflictWithChosenToken answers "Reset and revoke these" for one token of join link version 1;
  // the server refuses the reset with a 409 and then reports editVersion as the stored version.
  async function conflictWithChosenToken(editVersion: number) {
    const tokens = [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })];
    const { calls, api } = fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens")) return jsonResponse(200, { tokens });
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (method === "POST") return jsonResponse(409, { error: { code: "conflict", message: "x" } });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: editVersion }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await retryShown(row);
    expect(revoked(calls)).toEqual([]);
    return { calls, row };
  }

  // resetWithLateToken opens the question with one token, lets the old link create a second one
  // while the question is open, and answers "Reset and revoke these". listAfter is the answer to
  // every token list after the question.
  async function resetWithLateToken(listAfter: (tokens: unknown[]) => Response): Promise<Call[]> {
    const first = await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 });
    const late = await tokenRow("tokenid0002", "Late", { role: "edit", linkVersion: 1 });
    const newLink = await tokenRow("tokenid0003", "New link", { role: "edit", linkVersion: 2 });
    let lists = 0;
    const { calls, api } = fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens")) {
        lists += 1;
        return lists === 1 ? jsonResponse(200, { tokens: [first] }) : listAfter([first, late, newLink]);
      }
      if (method === "DELETE" || method === "POST") return new Response(null, { status: 204 });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: 2 }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    return calls;
  }

  it("a token the old link created after the question was opened is revoked as well", async () => {
    const calls = await resetWithLateToken((tokens) => jsonResponse(200, { tokens }));
    expect(revoked(calls)).toEqual(["tokenid0001", "tokenid0002"]);
    expect(revokeStatus().textContent).toBe("The API tokens of the old link were revoked.");
  });

  it("when the list cannot be read after the reset, the named tokens are revoked and the line says to look for others", async () => {
    const calls = await resetWithLateToken(() => jsonResponse(500, { error: { code: "internal", message: "x" } }));
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(revokeStatus().textContent).toBe("The listed API tokens were revoked. Check AI connections for others.");
  });

  // ---- A reset from an old page, and a reset whose answer got lost ----

  // linkServer behaves like the real server for the join link: a reset must send the stored version
  // + 1, everything else is a 409. onReset may lose the answer or act before the request is handled.
  // versionReads "fail" makes the room info fail until the first reset.
  function linkServer(
    stored: number,
    o: { tokens?: unknown[]; onReset?: (nth: number, server: { stored: number }) => "lost" | void; versionReads?: "fail" } = {},
  ) {
    const server = { stored };
    let nth = 0;
    const { calls, api } = fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens")) return jsonResponse(200, { tokens: o.tokens ?? [] });
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (method === "POST") {
        nth += 1;
        const answer = o.onReset?.(nth, server);
        const { version } = JSON.parse(String(call.init.body)) as { version: number };
        const ok = version === server.stored + 1;
        if (ok) server.stored = version;
        if (answer === "lost") throw new TypeError("connection lost");
        return ok ? new Response(null, { status: 204 }) : jsonResponse(409, { error: { code: "conflict", message: "x" } });
      }
      if (o.versionReads === "fail" && nth === 0) return jsonResponse(500, { error: { code: "internal", message: "x" } });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: server.stored }));
    });
    return { calls, api, server };
  }

  // openStale opens the dialog with join link version 1, whatever the server has stored.
  async function openStale(api: ApiClient): Promise<HTMLElement> {
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    storedBefore = null; // linkServer answers every read itself
    return row;
  }
  const confirmReset = (): void => (resetDialog().querySelector(".dialog-confirm") as HTMLElement).click();
  const joinRow = (): HTMLElement => document.querySelector('.share-row[data-role="edit"]') as HTMLElement;
  const joinSecret = (): string => b64u(parseLink((joinRow().querySelector(".share-link") as HTMLInputElement).value).secret);
  const sentVersions = (calls: Call[]): number[] =>
    resets(calls).map((c) => (JSON.parse(String(c.init.body)) as { version: number }).version);

  it("a page that still shows an old version resets the link the server has now", async () => {
    const { calls, api, server } = linkServer(2, {
      tokens: [
        await tokenRow("tokenid0001", "Old link", { role: "edit", linkVersion: 1 }),
        await tokenRow("tokenid0002", "Carol", { role: "edit", linkVersion: 2 }),
      ],
    });
    await openStale(api);
    await confirmOpen(joinRow());
    // The question names the tokens of the link that stops working.
    expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe(oldTokensLine(["Carol"]));
    confirmReset();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(sentVersions(calls)).toEqual([3]);
    expect(server.stored).toBe(3);
    expect(joinSecret()).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 3)));
    expect(revoked(calls)).toEqual(["tokenid0002"]);
  });

  it("the answer to a reset got lost: Try again finds it stored, shows the new link and revokes the chosen tokens", async () => {
    const { calls, api, server } = linkServer(1, {
      tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })],
      onReset: (nth) => (nth === 1 ? "lost" : undefined),
    });
    await openStale(api);
    await confirmOpen(joinRow());
    confirmReset();
    await retryShown(joinRow());
    expect(joinRow().querySelector(".share-reset-status .retry-button")?.textContent).toBe("Try again");
    (joinRow().querySelector(".share-reset-status .retry-button") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(sentVersions(calls)).toEqual([2, 2]);
    expect(server.stored).toBe(2);
    expect(joinRow().querySelector(".share-reset-note")).not.toBeNull();
    expect(joinSecret()).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 2)));
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  // A 409 stays a conflict with Reload, never a success, in each of these cases.
  it.each([
    // Another device was faster while the question was open; no answer of this page got lost.
    { name: "another device reset first", stored: 1, versionReads: undefined, lost: false, otherDevice: 2 },
    // This page's answer got lost, and another device reset the link once more after it.
    { name: "another device reset after a lost answer", stored: 1, versionReads: undefined, lost: true, otherDevice: 3 },
    // The server could not name the version before the question, so version 2 may be older than it.
    { name: "the old version is not known for sure", stored: 2, versionReads: "fail" as const, lost: true, otherDevice: 2 },
  ])("a 409 is no success: $name", async (c) => {
    const { api } = linkServer(c.stored, {
      versionReads: c.versionReads,
      onReset: (nth, server) => {
        if (c.lost && nth === 1) return "lost";
        server.stored = c.otherDevice;
      },
    });
    await openStale(api);
    await confirmOpen(joinRow());
    confirmReset();
    await retryShown(joinRow());
    if (c.lost) {
      (joinRow().querySelector(".share-reset-status .retry-button") as HTMLElement).click();
      await waitUntil(() => joinRow().querySelector(".share-reset-status .retry-button")?.textContent === "Reload", "Reload");
    }
    expect(joinRow().querySelector(".share-reset-status .retry-button")?.textContent).toBe("Reload");
    expect(document.querySelector(".share-reset-note")).toBeNull();
  });

  // ---- A token the old link made while the question was open, after a reset that revokes nothing ----

  // resetWithout answers the question with the given button; before are the tokens it can name, after
  // are the tokens the server lists from then on ("fail" = the list cannot be read).
  async function resetWithout(button: string, before: unknown[], after: unknown[] | "fail"): Promise<Call[]> {
    let lists = 0;
    const { calls, api } = fakeApiClient((call) => {
      const method = call.init.method ?? "GET";
      if (call.url.endsWith("/tokens")) {
        lists += 1;
        const tokens = lists === 1 ? before : after;
        return tokens === "fail" ? jsonResponse(500, { error: { code: "internal", message: "x" } }) : jsonResponse(200, { tokens });
      }
      if (method === "DELETE" || method === "POST") return new Response(null, { status: 204 });
      return jsonResponse(200, roomInfoBody({ view: 1, edit: 2 }));
    });
    const row = await openOwnerShare(api, { view: 1, edit: 1 });
    await confirmOpen(row);
    (resetDialog().querySelector(button) as HTMLElement).click();
    await waitUntil(() => revokeStatus()?.textContent !== "", "the line about the tokens");
    return calls;
  }

  it.each([
    { name: "Reset", button: ".dialog-confirm", named: false, done: "The API tokens of the old link were revoked." },
    {
      name: "Reset only",
      button: ".share-reset-only",
      named: true,
      done: "The listed API tokens were revoked. Check AI connections for others.",
    },
  ])("after '$name' a token made while the question was open is named and can be revoked", async (c) => {
    const known = c.named ? [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })] : [];
    const late = await tokenRow("tokenid0002", "Late", { role: "edit", linkVersion: 1 });
    const newLink = await tokenRow("tokenid0003", "New link", { role: "edit", linkVersion: 2 });
    const calls = await resetWithout(c.button, known, [...known, late, newLink]);
    expect(revokeStatus().querySelector(".share-revoke-named")?.textContent).toBe("1 API token was created with the old link: Late. It still works.");
    expect(revoked(calls)).toEqual([]);
    (revokeStatus().querySelector(".share-revoke-left") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0002"]);
    expect(revokeStatus().textContent).toBe(c.done);
  });

  it("the token list cannot be read after a plain reset: the dialog says so", async () => {
    await resetWithout(".dialog-confirm", [], "fail");
    expect(revokeStatus().textContent).toBe(TOKENS_NOT_CHECKED);
  });

  it("a member gets no Reset button", async () => {
    const { api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 1, edit: 1 })));
    void openShareDialog(fakeSession("edit", new Uint8Array(32).fill(4)), {
      device: device("edit"),
      api,
    });
    await waitUntil(rowsShown, "the share rows");
    expect(document.querySelector(".share-row")).not.toBeNull();
    expect(document.querySelector(".share-reset")).toBeNull();
  });

  // ---- The versions come from the server each time the dialog opens ----

  const shownLink = (role: "edit" | "view"): string =>
    (document.querySelector(`.share-row[data-role="${role}"] .share-link`) as HTMLInputElement).value;
  const secretOf = (link: string): string => b64u(parseLink(link).secret);
  const closeShare = (): void => (document.querySelector(".share-close") as HTMLElement).click();

  it("after a reset the reopened dialog shows the new link, and a second reset goes on from it", async () => {
    let versions = { view: 1, edit: 1 };
    const { calls, api } = fakeApiClient((call) => {
      if (call.init.method === "POST") {
        const { version } = JSON.parse(String(call.init.body)) as { version: number };
        if (version !== versions.edit + 1) return jsonResponse(409, { error: { code: "conflict", message: "x" } });
        versions = { ...versions, edit: version };
        return new Response(null, { status: 204 });
      }
      return jsonResponse(200, roomInfoBody(versions));
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    for (const next of [2, 3]) {
      void openShareDialog(session, { device: device("owner"), api });
      await waitUntil(rowsShown, "the share rows");
      expect(secretOf(shownLink("edit"))).toBe(b64u(await deriveLinkSecret(OWNER, "edit", next - 1)));
      await confirmOpen(document.querySelector('.share-row[data-role="edit"]') as HTMLElement);
      (document.querySelector(".dialog-confirm") as HTMLElement).click();
      await resetDone();
      expect(secretOf(shownLink("edit"))).toBe(b64u(await deriveLinkSecret(OWNER, "edit", next)));
      closeShare();
    }
    expect(resets(calls)).toHaveLength(2);
  });

  it("a link reset on another device shows as it is now", async () => {
    const { api } = fakeApiClient(() => jsonResponse(200, roomInfoBody({ view: 4, edit: 1 })));
    void openShareDialog(fakeSession("owner", OWNER, { view: 1, edit: 1 }), { device: device("owner"), api });
    await waitUntil(rowsShown, "the share rows");
    expect(secretOf(shownLink("view"))).toBe(b64u(await deriveLinkSecret(OWNER, "view", 4)));
    expect(document.querySelector(".share-unchecked")).toBeNull();
  });

  it("a server that does not answer leaves the last known links with a note", async () => {
    const { api } = fakeApiClient(() => jsonResponse(500, { error: { code: "internal", message: "x" } }));
    void openShareDialog(fakeSession("owner", OWNER, { view: 1, edit: 2 }), { device: device("owner"), api });
    await waitUntil(rowsShown, "the share rows");
    expect(secretOf(shownLink("edit"))).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 2)));
    expect(document.querySelector(".share-unchecked")?.textContent).toBe(LINKS_NOT_CHECKED);
  });

  // ---- A reset whose answer got lost, and every way on from there ----

  // roomServer behaves like the real server for both links. fate says what happens to the nth reset:
  // "lost" = stored, but no answer arrives; "dropped" = it never arrives; "refused" = a clear no
  // (429); a promise = the answer waits for it. A gate, while set, holds back the room info as it was when it was asked for.
  function roomServer(o: { tokens?: { tokenId: string }[]; stored?: { view: number; edit: number }; fate?: (nth: number) => "lost" | "dropped" | "refused" | Promise<void> | void } = {}) {
    const server = {
      stored: o.stored ?? { view: 1, edit: 1 },
      tokens: o.tokens ?? [],
      down: false, // no request arrives
      tokensDown: false, // the token list and revoking fail
      gate: null as Promise<void> | null,
    };
    const failed = (): Response => jsonResponse(500, { error: { code: "internal", message: "x" } });
    let nth = 0;
    const { calls, api } = fakeApiClient(async (call) => {
      const method = call.init.method ?? "GET";
      if (server.down) throw new TypeError("offline");
      if (call.url.endsWith("/tokens")) return server.tokensDown ? failed() : jsonResponse(200, { tokens: server.tokens });
      if (method === "DELETE") {
        if (server.tokensDown) return failed();
        server.tokens = server.tokens.filter((t) => !call.url.endsWith(t.tokenId));
        return new Response(null, { status: 204 });
      }
      if (method === "POST") {
        nth += 1;
        const fate = o.fate?.(nth);
        if (fate === "dropped") throw new TypeError("connection lost");
        if (fate === "refused") return jsonResponse(429, { error: { code: "rate_limited", message: "x" } });
        const role = call.url.endsWith("/view") ? "view" : "edit";
        const { version } = JSON.parse(String(call.init.body)) as { version: number };
        const ok = version === server.stored[role] + 1;
        if (ok) server.stored = { ...server.stored, [role]: version };
        if (fate === "lost") throw new TypeError("connection lost");
        await fate;
        return ok ? new Response(null, { status: 204 }) : jsonResponse(409, { error: { code: "conflict", message: "x" } });
      }
      const answer = roomInfoBody(server.stored);
      if (server.gate !== null) await server.gate;
      return jsonResponse(200, answer);
    });
    return { calls, api, server };
  }

  // gate is a promise with its key.
  function gate(): { wait: Promise<void>; open: () => void } {
    let open = (): void => {};
    const wait = new Promise<void>((r) => (open = r));
    return { wait, open };
  }

  const rowOf = (role: "edit" | "view"): HTMLElement => document.querySelector(`.share-row[data-role="${role}"]`) as HTMLElement;
  const retryOf = (role: "edit" | "view"): HTMLElement | null => rowOf(role)?.querySelector<HTMLElement>(".share-reset-status .retry-button") ?? null;
  const questionOpen = (): boolean => document.querySelector(".share-reset-actions") !== null;
  const press = (role: "edit" | "view"): void => (rowOf(role).querySelector(".share-reset") as HTMLElement).click();
  const answer = (button: string): void => (document.querySelector(`.share-reset-actions ${button}`) as HTMLElement).click();
  const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
  const linkIs = async (role: "edit" | "view", version: number): Promise<void> =>
    expect(secretOf(shownLink(role))).toBe(b64u(await deriveLinkSecret(OWNER, role, version)));

  async function openShare(session: RoomSession, api: ApiClient): Promise<void> {
    void openShareDialog(session, { device: device("owner"), api });
    await waitUntil(rowsShown, "the share rows");
  }

  // loseReset opens Share, answers "Reset and revoke these" for the token of the join link, and waits
  // for the failure in the row.
  async function loseReset(fate: "lost" | "dropped") {
    const made = roomServer({
      tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })],
      fate: (nth) => (nth === 1 ? fate : undefined),
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, made.api);
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await waitUntil(() => retryOf("edit") !== null, "the failure");
    expect(retryOf("edit")?.textContent).toBe("Try again");
    return { ...made, session };
  }

  const waysOn: { name: string; go: (session: RoomSession, api: ApiClient) => Promise<void> }[] = [
    { name: "Try again", go: async () => retryOf("edit")?.click() },
    { name: "Reset link again", go: async () => press("edit") },
    {
      name: "Share closed and opened again",
      go: async (session, api) => {
        closeShare();
        await openShare(session, api);
      },
    },
    {
      name: "a cancelled reset of the other link",
      go: async () => {
        press("view");
        await waitUntil(questionOpen, "the question about the view link");
        answer(".dialog-cancel");
      },
    },
    {
      name: "a reset of the other link",
      go: async () => {
        press("view");
        await waitUntil(questionOpen, "the question about the view link");
        answer(".dialog-confirm");
        await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the new view link");
      },
    },
  ];

  it.each(waysOn)("a stored reset without an answer, then $name: the chosen tokens are revoked", async ({ go }) => {
    const { calls, api, server, session } = await loseReset("lost");
    await go(session, api);
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    await waitUntil(() => retryOf("edit") === null, "the finished row");
    expect(revokeStatus().textContent).toBe("The API tokens of the old link were revoked.");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(server.stored.edit).toBe(2);
    await linkIs("edit", 2);
    expect(questionOpen()).toBe(false);
  });

  it.each(waysOn.slice(0, 3))("a stored reset without an answer, then $name: the row shows the new link as reset", async ({ go }) => {
    const { api, session } = await loseReset("lost");
    await go(session, api);
    await waitUntil(() => rowOf("edit")?.querySelector(".share-reset-note") !== null, "the note");
    await linkIs("edit", 2);
  });

  it.each(waysOn.slice(1))("a reset that was never stored, then $name: not shown as done, and nothing is lost", async ({ name, go }) => {
    const { calls, api, server, session } = await loseReset("dropped");
    await go(session, api);
    if (name === "Reset link again") {
      await waitUntil(questionOpen, "the second question");
      expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe(oldTokensLine(["Agent A"]));
      answer(".dialog-cancel");
    }
    await settled();
    expect(server.stored.edit).toBe(1);
    await linkIs("edit", 1);
    expect(rowOf("edit").querySelector(".share-reset-note")).toBeNull();
    expect(revokeStatus().textContent).toBe("");
    expect(revoked(calls)).toEqual([]);
    // The answer of the owner is still there.
    expect(retryOf("edit")?.textContent).toBe("Try again");
    retryOf("edit")?.click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    await linkIs("edit", 2);
  });

  it("a lost reset of a version the server did not name is not shown as done, but its tokens are revoked", async () => {
    // The page knows version 1; another device stored version 2 before the question.
    const { calls, api, server } = roomServer({
      stored: { view: 1, edit: 2 },
      tokens: [
        await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 }),
        await tokenRow("tokenid0002", "Carol", { role: "edit", linkVersion: 2 }),
      ],
      fate: () => "lost",
    });
    const failing = new ApiClient({ secret: OWNER });
    Object.assign(failing, {
      getRoom: () => Promise.reject(new Error("no answer")),
      listTokens: api.listTokens.bind(api),
      replaceLink: api.replaceLink.bind(api),
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, failing);
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await waitUntil(() => retryOf("edit") !== null, "the failure");
    closeShare();
    await openShare(session, api);
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(server.stored.edit).toBe(2);
    await linkIs("edit", 2);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(document.querySelector(".share-reset-note")).toBeNull();
    expect(rowOf("edit").querySelector(".share-reset-status")?.textContent).toContain("Someone else changed this at the same time.");
    expect(retryOf("edit")?.textContent).toBe("Reload");
    retryOf("edit")?.click();
    await waitUntil(() => retryOf("edit") === null, "the row without its message");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("tokens that could not be revoked are revoked when Share opens again", async () => {
    const { calls, api, server, session } = await loseReset("lost");
    server.tokensDown = true;
    retryOf("edit")?.click();
    await waitUntil(() => revokeStatus().querySelector(".retry-button") !== null, "the failed revoke");
    expect(revokeStatus().textContent).toContain("Could not revoke Agent A.");
    // The next reset has nothing to say about tokens and leaves the line alone.
    press("view");
    await waitUntil(questionOpen, "the question about the view link");
    answer(".dialog-confirm");
    await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the new view link");
    await settled();
    expect(revokeStatus().textContent).toContain("Could not revoke Agent A.");
    closeShare();
    server.tokensDown = false;
    await openShare(session, api);
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(server.tokens).toEqual([]);
    expect(resets(calls).filter((c) => c.url.endsWith("/edit"))).toHaveLength(2);
  });

  it("the second question names the tokens of the first one when the list cannot be read any more", async () => {
    const { calls, server } = await loseReset("dropped");
    server.tokensDown = true;
    press("edit");
    await waitUntil(questionOpen, "the second question");
    expect(resetDialog().querySelector(".share-reset-tokens")?.textContent).toBe(oldTokensLine(["Agent A"]));
    expect(resetDialog().querySelector(".share-reset-unchecked")?.textContent).toBe(TOKENS_NOT_CHECKED);
    server.tokensDown = false;
    answer(".dialog-confirm");
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("a reset that still waits when Share is closed goes on in the reopened dialog", async () => {
    const hold = gate();
    const { calls, api } = roomServer({
      tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })],
      fate: () => hold.wait,
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, api);
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await waitUntil(() => resets(calls).length === 1, "the reset");
    closeShare();
    await openShare(session, api);
    await settled();
    const button = rowOf("edit").querySelector(".share-reset") as HTMLButtonElement;
    expect([button.textContent, button.disabled]).toEqual(["Resetting…", true]);
    expect(rowOf("edit").querySelector(".share-reset-note")).toBeNull();
    hold.open();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(rowOf("edit").querySelector(".share-reset-note")).not.toBeNull();
    await linkIs("edit", 2);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  // ---- A reset that fails after Share was closed ----

  const statusOf = (role: "edit" | "view"): string => rowOf(role).querySelector(".share-reset-status")?.textContent ?? "";
  const RATE_LIMITED = "Too many requests. Please wait a moment and try again.";
  const CONFLICT = "Someone else changed this at the same time. Try again.";

  // closedWhileSending answers "Reset and revoke these" for the join link and takes Share away (leave)
  // before the first reset is answered with the given error. fail lets that answer arrive.
  async function closedWhileSending(status: number, code: string, leave: () => void = closeShare) {
    const hold = gate();
    const made = roomServer({ tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })] });
    const replaceLink = made.api.replaceLink.bind(made.api);
    const sent = vi.spyOn(made.api, "replaceLink").mockImplementationOnce(async () => {
      await hold.wait;
      throw new ApiError(status, code, messageFor(code));
    });
    sent.mockImplementation(replaceLink);
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, made.api);
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await waitUntil(() => sent.mock.calls.length === 1, "the reset");
    leave();
    const fail = async (): Promise<void> => {
      hold.open();
      await settled();
    };
    return { ...made, session, sent, fail };
  }

  const refusals: { status: number; code: string; text: string }[] = [
    { status: 429, code: "rate_limited", text: RATE_LIMITED },
    { status: 403, code: "forbidden", text: messageFor("forbidden") },
  ];

  it.each(refusals)("a $status after Share was closed shows when it opens again; Try again also revokes the chosen tokens", async ({ status, code, text }) => {
    const { calls, api, session, sent, fail } = await closedWhileSending(status, code);
    await fail();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe(`${text}Try again`);
    expect(rowOf("edit").querySelector(".share-reset-note")).toBeNull();
    await linkIs("edit", 1);
    expect(revoked(calls)).toEqual([]);
    retryOf("edit")?.click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(sent).toHaveBeenCalledTimes(2);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    await linkIs("edit", 2);
  });

  it("a refusal that a dialog showed is dropped when Share opens again, also when it came after Share was closed", async () => {
    const { api, session, fail } = await closedWhileSending(429, "rate_limited");
    await fail();
    await openShare(session, api);
    await waitUntil(() => retryOf("edit") !== null, "the refusal");
    closeShare();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe("");
  });

  it("a refusal shown at once is dropped when Share opens again", async () => {
    const { api, session } = await refusedOnce();
    closeShare();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe("");
  });

  it("Try again that is refused after Share was closed shows again", async () => {
    const hold = gate();
    const { api, session } = await refusedOnce();
    const sent = vi.spyOn(api, "replaceLink").mockImplementationOnce(async () => {
      await hold.wait;
      throw new ApiError(429, "rate_limited", RATE_LIMITED);
    });
    retryOf("edit")?.click();
    await waitUntil(() => sent.mock.calls.length === 1, "the second attempt");
    closeShare();
    hold.open();
    await settled();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe(`${RATE_LIMITED}Try again`);
  });

  it("a refusal stays when its dialog left the page without being closed, or closed before its rows were there", async () => {
    const { api, server, session, fail } = await closedWhileSending(429, "rate_limited", () => document.body.replaceChildren());
    await fail();
    const versions = gate();
    server.gate = versions.wait;
    void openShareDialog(session, { device: device("owner"), api });
    expect(document.querySelector(".share-row")).toBeNull();
    closeShare();
    server.gate = null;
    versions.open();
    await settled();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe(`${RATE_LIMITED}Try again`);
  });

  it("a refusal that arrives after Share was closed and opened again shows there, next to a second reset", async () => {
    const { calls, api, session, fail } = await closedWhileSending(429, "rate_limited");
    await openShare(session, api);
    press("view");
    await waitUntil(questionOpen, "the question about the view link");
    await fail();
    answer(".dialog-confirm");
    await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the new view link");
    await settled();
    await linkIs("view", 2);
    expect(statusOf("edit")).toBe(`${RATE_LIMITED}Try again`);
    expect(revoked(calls)).toEqual([]);
    closeShare();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe("");
  });

  it.each([
    { status: 429, code: "rate_limited" },
    { status: 409, code: "conflict" },
  ])("a $status after Share was closed, and another device replaced the link: the row says so and the chosen tokens are revoked", async ({ status, code }) => {
    const { calls, api, server, session, sent, fail } = await closedWhileSending(status, code);
    await fail();
    server.stored = { view: 1, edit: 3 };
    await openShare(session, api);
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    expect(rowOf("edit").querySelector(".share-reset-note")).toBeNull();
    await linkIs("edit", 3);
    retryOf("edit")?.click();
    await waitUntil(() => retryOf("edit") === null, "the row without its message");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("a 409 that Share showed is not shown again when it opens again, and the chosen tokens are revoked", async () => {
    const { calls, api, server, session, fail } = await closedWhileSending(409, "conflict", () => {});
    server.stored = { view: 1, edit: 3 };
    await fail();
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    closeShare();
    await openShare(session, api);
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(statusOf("edit")).toBe("");
    await linkIs("edit", 3);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("Reload after a 409 that came while Share was closed finishes the reset at the first press", async () => {
    const { calls, api, server, session, fail } = await closedWhileSending(409, "conflict");
    await fail();
    server.stored = { view: 1, edit: 3 };
    server.down = true;
    await openShare(session, api);
    await waitUntil(() => document.querySelector(".share-unchecked") !== null, "the failed check");
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    server.down = false;
    retryOf("edit")?.click();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(statusOf("edit")).toBe("");
    await linkIs("edit", 3);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("a 409 that arrives after Share was opened again stays when the check of the links ends", async () => {
    const { calls, api, server, session, fail } = await closedWhileSending(409, "conflict");
    server.stored = { view: 1, edit: 3 };
    const versions = gate();
    server.gate = versions.wait;
    await openShare(session, api);
    await fail();
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    const alert = document.querySelector(".alert-region") as HTMLElement;
    await waitUntil(() => alert.textContent === CONFLICT, "the spoken message"); // set in the next frame
    alert.textContent = "";
    server.gate = null;
    versions.open();
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    await settled();
    await linkIs("edit", 3);
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    expect(alert.textContent).toBe(""); // not spoken twice
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    closeShare();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe("");
  });

  it("a 409 that arrives while the closed dialog still reads the links for the other row shows at the next opening", async () => {
    const { calls, api, server, session, fail } = await closedWhileSending(409, "conflict", () => {});
    server.stored = { view: 1, edit: 3 };
    const versions = gate();
    server.gate = versions.wait;
    press("view");
    closeShare();
    await fail();
    server.gate = null;
    versions.open();
    await settled();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    await linkIs("edit", 3);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("Reset link on a row that shows a 409 asks about the new link and drops the message", async () => {
    const { server, fail } = await closedWhileSending(409, "conflict", () => {});
    server.stored = { view: 1, edit: 3 };
    await fail();
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    press("edit");
    await waitUntil(questionOpen, "the question about the new link");
    answer(".dialog-cancel");
    await settled();
    expect(statusOf("edit")).toBe("");
    await linkIs("edit", 3);
  });

  it.each([
    { name: "a 409", finished: false },
    { name: "a 409 whose tokens are dealt with", finished: true },
  ])("Reload of $name that fails after Share was closed is not shown at the next opening", async ({ finished }) => {
    const { calls, api, server, session, fail } = await closedWhileSending(409, "conflict", finished ? closeShare : () => {});
    server.stored = { view: 1, edit: 3 };
    await fail();
    if (finished) {
      await openShare(session, api);
      await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    }
    expect(statusOf("edit")).toBe(`${CONFLICT}Reload`);
    const read = gate();
    const room = vi.spyOn(api, "getRoom").mockImplementationOnce(async () => {
      await read.wait;
      throw new ApiError(500, "internal", messageFor("internal"));
    });
    retryOf("edit")?.click();
    expect(room).toHaveBeenCalledTimes(1);
    closeShare();
    read.open();
    await settled();
    await openShare(session, api);
    await settled();
    expect(statusOf("edit")).toBe("");
    await linkIs("edit", 3);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  // ---- Two answers about the same link ----

  // refusedOnce opens Share with a join link reset that was answered "Reset only" and refused, so
  // nothing of it is stored and the row offers Try again.
  async function refusedOnce(fate?: (nth: number) => "refused" | Promise<void> | void) {
    const made = roomServer({
      tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })],
      fate: fate ?? ((nth) => (nth === 1 ? "refused" : undefined)),
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, made.api);
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".share-reset-only");
    await waitUntil(() => retryOf("edit") !== null, "the failure");
    return { ...made, session };
  }

  it("Try again waits while Reset link prepares and asks its question, so only the new answer is sent", async () => {
    const { calls, server } = await refusedOnce();
    const versions = gate();
    server.gate = versions.wait;
    press("edit");
    await settled();
    const retry = retryOf("edit") as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    retry.click();
    server.gate = null;
    versions.open();
    await waitUntil(questionOpen, "the second question");
    expect((retryOf("edit") as HTMLButtonElement).disabled).toBe(true);
    expect(resets(calls)).toHaveLength(1);
    answer(".dialog-confirm"); // Reset and revoke these
    await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(resets(calls)).toHaveLength(2);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
    expect(rowOf("edit").querySelector(".share-reset-note")).not.toBeNull();
    expect(retryOf("edit")).toBeNull();
    await linkIs("edit", 2);
  });

  it("Try again works again after the second question was cancelled", async () => {
    const { calls } = await refusedOnce();
    press("edit");
    await waitUntil(questionOpen, "the second question");
    answer(".dialog-cancel");
    await waitUntil(() => (retryOf("edit") as HTMLButtonElement | null)?.disabled === false, "the usable button");
    retryOf("edit")?.click();
    await resetDone();
    expect(resets(calls)).toHaveLength(2);
    expect(revoked(calls)).toEqual([]); // the first answer was "Reset only"
  });

  it("Try again also waits until the new answer is sent when the rows are rebuilt before it", async () => {
    // The first reset of the join link is refused. The one of the view link waits for its answer until
    // the join link's second question is open, so its new row is built after that question.
    const hold = gate();
    const { calls, api } = await refusedOnce((nth) => (nth === 1 ? "refused" : nth === 2 ? hold.wait : undefined));
    press("view");
    await waitUntil(questionOpen, "the question about the view link");
    answer(".dialog-confirm");
    await waitUntil(() => resets(calls).length === 2, "the view link's reset");
    press("edit");
    await waitUntil(questionOpen, "the second question about the join link");
    const list = gate();
    const listTokens = api.listTokens.bind(api);
    const listing = vi.spyOn(api, "listTokens").mockImplementationOnce(async (roomId) => {
      await list.wait;
      return [...(await listTokens(roomId)), await tokenRow("tokenid0009", "Late", { role: "view", linkVersion: 1 })] as Awaited<ReturnType<typeof listTokens>>;
    });
    hold.open();
    await waitUntil(() => listing.mock.calls.length === 1, "the token list after the view link's reset");
    // The rows are being built (their links take time) when the line about the token appears, which
    // brings the buttons up to date.
    const derive = gate();
    const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
    const deriving = vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(async (...args) => {
      await derive.wait;
      return deriveBits(...args);
    });
    try {
      answer(".dialog-confirm");
      list.open();
      await waitUntil(() => revokeStatus().querySelector(".share-revoke-left") !== null, "the line about the token");
      expect((retryOf("edit") as HTMLButtonElement).disabled).toBe(true);
      derive.open();
      await waitUntil(() => document.querySelector(".share-revoke-done") !== null, "the revoke result");
    } finally {
      deriving.mockRestore();
    }
    expect(resets(calls)).toHaveLength(3);
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  it("a reset that finishes never drops a newer answer about the same link", async () => {
    // Two Share dialogs of one session, each with its question: "Reset only" is sent first and waits,
    // then "Reset and revoke these" is sent and loses against it.
    const first = gate();
    const second = gate();
    const { calls, api } = roomServer({
      tokens: [await tokenRow("tokenid0001", "Agent A", { role: "edit", linkVersion: 1 })],
      fate: (nth) => (nth === 1 ? first.wait : second.wait),
    });
    const session = fakeSession("owner", OWNER, { view: 1, edit: 1 });
    await openShare(session, api);
    press("edit");
    await waitUntil(questionOpen, "the question of the first dialog");
    const older = document.querySelector(".share-reset-actions .dialog-confirm") as HTMLElement;
    void openShareDialog(session, { device: device("owner"), api });
    const newest = (): HTMLElement => Array.from(document.querySelectorAll<HTMLElement>(".share-dialog")).at(-1) as HTMLElement;
    const row = (): HTMLElement => newest().querySelector('.share-row[data-role="edit"]') as HTMLElement;
    await waitUntil(() => row() !== null, "the rows of the second dialog");
    (row().querySelector(".share-reset") as HTMLElement).click();
    await waitUntil(() => document.querySelectorAll(".share-reset-actions").length === 2, "the question of the second dialog");
    (resetDialog().querySelector(".share-reset-only") as HTMLElement).click();
    await waitUntil(() => resets(calls).length === 1, "the first reset");
    older.click();
    await waitUntil(() => resets(calls).length === 2, "the second reset");
    first.open();
    await waitUntil(() => row().querySelector(".share-reset-note") !== null, "the new link");
    expect(revoked(calls)).toEqual([]);
    second.open();
    await waitUntil(() => row().querySelector(".share-reset-status .retry-button") !== null, "the refused second reset");
    (row().querySelector(".share-reset-status .retry-button") as HTMLElement).click(); // Reload
    await waitUntil(() => newest().querySelector(".share-revoke-done") !== null, "the revoke result");
    expect(revoked(calls)).toEqual(["tokenid0001"]);
  });

  // ---- A server that takes its time ----

  // openHanging opens Share while the server does not answer; the page knows version 1 of both links
  // and the server's answer, when it comes, names join link version 2.
  async function openHanging(o: Parameters<typeof roomServer>[0] = {}) {
    const made = roomServer({ stored: { view: 1, edit: 2 }, ...o });
    const hold = gate();
    made.server.gate = hold.wait;
    await openShare(fakeSession("owner", OWNER, { view: 1, edit: 1 }), made.api);
    made.server.gate = null; // later questions are answered at once
    await linkIs("edit", 1);
    expect(document.querySelector(".share-check")?.textContent).toBe(LINKS_CHECKING);
    return { ...made, answerNow: hold.open };
  }

  it("the known links show without an answer, and a late answer replaces them", async () => {
    const { answerNow } = await openHanging();
    expect(document.querySelectorAll(".share-copy")).toHaveLength(2);
    answerNow();
    const newLink = b64u(await deriveLinkSecret(OWNER, "edit", 2));
    await waitUntil(() => secretOf(shownLink("edit")) === newLink, "the new join link");
    expect(document.querySelector(".share-check")).toBeNull();
    await linkIs("view", 1);
  });

  it("a late answer that names the same versions leaves the rows alone", async () => {
    const { answerNow } = await openHanging({ stored: { view: 1, edit: 1 } });
    const row = rowOf("edit");
    (row.querySelector(".share-qr-toggle") as HTMLElement).click();
    answerNow();
    await waitUntil(() => document.querySelector(".share-check") === null, "the answer");
    await settled();
    await waitUntil(() => row.querySelector(".share-qr svg") !== null, "the QR code"); // drawn in its own time
    expect(rowOf("edit")).toBe(row);
  });

  it("a check that fails late says that the links could not be checked", async () => {
    let fail = (): void => {};
    const { api } = fakeApiClient(() => new Promise((_, reject) => (fail = () => reject(new TypeError("connection lost")))));
    await openShare(fakeSession("owner", OWNER, { view: 1, edit: 1 }), api);
    const row = rowOf("edit");
    fail();
    await waitUntil(() => document.querySelector(".share-unchecked") !== null, "the note");
    expect(document.querySelector(".share-check")?.textContent).toBe(LINKS_NOT_CHECKED);
    expect(rowOf("edit")).toBe(row);
  });

  it("a late answer never changes the rows under an open question; they follow when it is closed", async () => {
    const { answerNow, server } = await openHanging();
    server.down = true; // the reset dialog cannot ask for the versions either
    press("edit");
    await waitUntil(questionOpen, "the question");
    server.down = false;
    const row = rowOf("edit");
    answerNow();
    await settled();
    expect(questionOpen()).toBe(true);
    expect(rowOf("edit")).toBe(row);
    await linkIs("edit", 1);
    answer(".dialog-cancel");
    await waitUntil(() => !row.isConnected, "the new rows");
    await linkIs("edit", 2);
  });

  it("a late answer never changes the rows while a reset waits; they follow when it is over", async () => {
    const hold = gate();
    const { answerNow, server, calls } = await openHanging({ fate: () => hold.wait });
    server.down = true;
    press("view");
    await waitUntil(questionOpen, "the question");
    server.down = false;
    answer(".dialog-confirm");
    await waitUntil(() => resets(calls).length === 1, "the reset");
    const row = rowOf("edit");
    answerNow();
    await settled();
    expect(rowOf("edit")).toBe(row);
    await linkIs("edit", 1);
    hold.open();
    await waitUntil(() => rowOf("view")?.querySelector(".share-reset-note") !== null, "the new view link");
    await linkIs("edit", 2);
    await linkIs("view", 2);
  });

  it("an answer from before a reset does not bring the old link back", async () => {
    const { answerNow } = await openHanging({ stored: { view: 1, edit: 1 } });
    press("edit");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await resetDone();
    await linkIs("edit", 2);
    answerNow(); // it names version 1
    await settled();
    await linkIs("edit", 2);
    expect(document.querySelector(".share-check")).toBeNull();
  });

  // ---- A reset on another page while this dialog is open ----

  // openSynced opens Share with the versions the server has.
  async function openSynced(o: Parameters<typeof roomServer>[0] = {}) {
    const made = roomServer(o);
    await openShare(fakeSession("owner", OWNER, { view: 1, edit: 1 }), made.api);
    await linkIs("edit", 1);
    await waitUntil(() => document.querySelector(".share-check") === null, "the answer");
    await settled();
    return made;
  }
  const secretIn = (link: string): string => b64u(parseLink(link).secret);

  it.each<[string, SessionEvent]>([
    ["the server's room message", { kind: "room" }],
    ["the connection that is back", { kind: "status", status: "online" }],
  ])("shows the new link at once, with its note: %s", async (_how, event) => {
    const { server } = await openSynced();
    const kept = rowOf("edit").querySelector<HTMLInputElement>(".share-link")?.value;
    server.stored = { view: 2, edit: 1 };
    tell(event);
    await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the note");
    await linkIs("view", 2);
    expect(rowOf("view").querySelector(".share-reset-note")?.textContent).toBe("New link — the old one no longer works.");
    expect(rowOf("edit").querySelector(".share-reset-note")).toBeNull();
    expect(rowOf("edit").querySelector<HTMLInputElement>(".share-link")?.value).toBe(kept);
  });

  it.each<["edit" | "view" | "", string]>([
    ["view", ".share-copy"],
    ["view", ".share-qr-toggle"],
    ["view", ".share-reset"],
    ["edit", ".share-link"],
    ["", ".owner-key-button"],
    ["", ".share-close"],
  ])("the focus stays where it was when another page resets a link: %s %s", async (role, name) => {
    const { server } = await openSynced();
    const control = (): HTMLElement | null => document.querySelector(role === "" ? name : `[data-role="${role}"] ${name}`);
    const before = control();
    before?.focus();
    server.stored = { view: 2, edit: 1 };
    tell({ kind: "room" });
    await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the new rows");
    await settled();
    expect(control()).not.toBeNull();
    if (name !== ".share-close") expect(control()).not.toBe(before);
    expect(document.activeElement).toBe(control());
  });

  it("a link that waits for its reset cannot be copied; the other link can, and it is the current one", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const hold = gate();
    const { calls, server } = await openSynced({ fate: () => hold.wait });
    press("view");
    await waitUntil(questionOpen, "the question");
    answer(".dialog-confirm");
    await waitUntil(() => resets(calls).length === 1, "the reset");
    const off = (role: "edit" | "view"): boolean[] => Array.from(rowOf(role).querySelectorAll<HTMLButtonElement>(".share-actions button"), (b) => b.disabled);
    expect([off("view"), off("edit")]).toEqual([[true, true], [false, false]]);

    // Another page resets the join link meanwhile. The rows wait, the clipboard gets the new link.
    server.stored = { view: 2, edit: 2 };
    rowOf("edit").querySelector<HTMLElement>(".share-copy")?.click();
    await waitUntil(() => writeText.mock.calls.length === 1, "the copy");
    expect(secretIn(writeText.mock.calls[0]?.[0] ?? "")).toBe(b64u(await deriveLinkSecret(OWNER, "edit", 2)));
    hold.open();
    await waitUntil(() => rowOf("view").querySelector(".share-reset-note") !== null, "the new view link");
    expect([off("view"), off("edit")]).toEqual([[false, false], [false, false]]);
  });

  it("a room message without a reset changes nothing, and a closed dialog asks nothing", async () => {
    const { calls } = await openSynced();
    const row = rowOf("edit");
    const before = calls.length;
    tell({ kind: "room" });
    await waitUntil(() => calls.length === before + 1, "the question");
    await settled();
    expect(rowOf("edit")).toBe(row);
    closeShare();
    tell({ kind: "room" });
    await settled();
    expect(calls.length).toBe(before + 1);
  });

  it("Copy, the QR code and the share sheet ask first and hand out only the current link", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    const share = vi.fn<(data: { url: string }) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText }, share });
    const { server } = await openSynced();
    const click = (role: "edit" | "view", name: string): void => rowOf(role).querySelector<HTMLElement>(name)?.click();
    // No message came: the connection had gone for a moment.
    server.stored = { view: 2, edit: 1 };
    click("view", ".share-copy");
    await waitUntil(() => writeText.mock.calls.length === 1, "the copy");
    expect(secretIn(writeText.mock.calls[0]?.[0] ?? "")).toBe(b64u(await deriveLinkSecret(OWNER, "view", 2)));
    await waitUntil(() => rowOf("view").querySelector(".share-copy")?.textContent === "Copied", "the word on the new row");
    expect(document.activeElement).toBe(rowOf("view").querySelector(".share-copy"));

    server.stored = { view: 3, edit: 1 };
    click("view", ".share-native");
    await waitUntil(() => share.mock.calls.length === 1, "the share sheet");
    expect(secretIn(share.mock.calls[0]?.[0].url ?? "")).toBe(b64u(await deriveLinkSecret(OWNER, "view", 3)));

    server.stored = { view: 4, edit: 1 };
    const old = rowOf("view");
    click("view", ".share-qr-toggle");
    await waitUntil(() => rowOf("view").querySelector(".share-qr svg") !== null, "the QR code of the new row");
    expect(rowOf("view")).not.toBe(old);
    await linkIs("view", 4);
  });

  it("without an answer the last known link goes out, and the dialog says that it could not be checked", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { server } = await openSynced();
    server.down = true;
    const row = rowOf("edit");
    row.querySelector<HTMLElement>(".share-copy")?.click();
    await waitUntil(() => writeText.mock.calls.length === 1, "the copy");
    expect(writeText).toHaveBeenCalledWith(row.querySelector<HTMLInputElement>(".share-link")?.value);
    expect(document.querySelector(".share-unchecked")?.textContent).toBe(LINKS_NOT_CHECKED);
    server.down = false;
    tell({ kind: "status", status: "online" });
    await waitUntil(() => document.querySelector(".share-check") === null, "the check after the connection is back");
  });

  it("a server that takes its time holds a copy up for three seconds at most", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { server } = await openSynced();
    const hold = gate();
    server.gate = hold.wait;
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    rowOf("edit").querySelector<HTMLElement>(".share-copy")?.click();
    await vi.advanceTimersByTimeAsync(2900);
    expect(writeText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(document.querySelector(".share-unchecked")).not.toBeNull();
    vi.useRealTimers();
    await waitUntil(() => writeText.mock.calls.length === 1, "the copy without an answer");
    server.stored = { view: 1, edit: 1 };
    hold.open(); // the late answer still counts
    await waitUntil(() => document.querySelector(".share-check") === null, "the answer");
  });
});
