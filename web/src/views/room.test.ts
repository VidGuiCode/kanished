import { afterEach, describe, expect, it, vi } from "vitest";
import { b64u } from "../crypto/b64u";
import { formatLink } from "../crypto/link";
import type { Link } from "../crypto/link";

// Mock the session module: openRoom must not do real crypto/network.
const { openMock, MockSessionError } = vi.hoisted(() => {
  class MockSessionError extends Error {
    readonly code: string;
    constructor(code: string, reason?: string) {
      super(reason ?? code);
      this.code = code;
    }
  }
  return { openMock: vi.fn(), MockSessionError };
});
vi.mock("../room/session", () => ({
  RoomSession: { open: openMock },
  canEdit: (s: { role: string }) => s.role !== "view",
  SessionError: MockSessionError,
}));

// The move of a board gives this room at once.
const { movedTo } = vi.hoisted(() => ({ movedTo: { created: null as unknown, held: null as Promise<void> | null } }));
vi.mock("../import/move", () => ({
  RoomMove: class {
    run = async (): Promise<unknown> => (await movedTo.held, movedTo.created);
    cancel = (): Promise<void> => new Promise(() => {});
  },
}));

import { holdRoom, leaveRoom, openRoom, renderRoomView, showCreatedRoom } from "./room";
import { SessionError } from "../room/session";
import { ApiError } from "../api/client";
import { formatCode, newCode } from "../crypto/code";
import { changeCode, readCode } from "../device/code";
import { EMPTY } from "../device/code-rules";
import { changeRooms, getRoom, saveRoom, updateRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { FakeLocks } from "../testutil/ai-server";
import { makeFakeSession, makeState, TEST_ROOM } from "../testutil/fakes";
import type { CreatedRoom } from "../room/create";
import { waitUntil } from "../testutil/wait";

const KEY = b64u(new Uint8Array(32).fill(1));
const SECRET = b64u(new Uint8Array(32).fill(2));
const VIEW_SECRET = b64u(new Uint8Array(32).fill(3));
const HOST = location.origin;
const FRAG = `k=${KEY}&t=${SECRET}`;
const VIEW_FRAG = `k=${KEY}&t=${VIEW_SECRET}`;
const HREF = `${HOST}/r/${TEST_ROOM}#${FRAG}`;

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function record(over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId: TEST_ROOM,
    host: HOST,
    link: formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) }),
    role: "owner",
    name: "Uni project",
    memberId: "BBBBBBBBBBB",
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1000,
    lastOpenedAt: 2000,
    ...over,
  };
}

describe("openRoom / renderRoomView", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  it("malformed fragment → 'This link is incomplete…' with Back to start, no open", () => {
    const root = document.createElement("div");
    openRoom(root, TEST_ROOM, "k=too-short");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link is incomplete");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Copy the whole link, including the part after #, and open it again.");
    expect(root.querySelector(".problem-actions button")?.textContent).toBe("Back to start");
    expect(root.querySelector(".problem-actions button")?.className).toBe("problem-back secondary-button"); // P2-FIX-28
    expect(root.querySelector(".problem-retry")).toBeNull(); // the same link stays incomplete
    expect(openMock).not.toHaveBeenCalled();
  });

  it("no fragment and no record → 'This link has no key' with Enter my code (P3-21) and Back to start", () => {
    const root = document.createElement("div");
    openRoom(root, TEST_ROOM, "");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link has no key");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Open this room with its whole link, including the part after #. Or enter your personal code, if this room is in your list. If it was burned or moved, no link opens it any more.");
    const buttons = [...root.querySelectorAll<HTMLButtonElement>(".problem-actions button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Enter my code", "Back to start"]);
    expect(buttons[1]?.className).toBe("problem-back secondary-button"); // P2-FIX-28
    expect(root.querySelector(".problem-retry")).toBeNull();
    expect(openMock).not.toHaveBeenCalled();
    buttons[0]?.click();
    expect(location.pathname).toBe("/my-boards");
  });

  it("with a code in use the page of a room without its key offers no code (P3-21)", () => {
    const empty = { v: 1, boards: [], gone: [], ai: [] };
    const store = { v: 1, id: "a", code: "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG", saved: true, list: empty, todo: empty, only: [] };
    localStorage.setItem("kanished.code.v1", JSON.stringify(store));
    const root = document.createElement("div");
    openRoom(root, TEST_ROOM, "");
    expect([...root.querySelectorAll(".problem-actions button")].map((b) => b.textContent)).toEqual(["Back to start"]);
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Open this room with its whole link, including the part after #. If it was burned or moved, no link opens it any more.");
  });

  it("no fragment but a record → opens with the stored link", async () => {
    saveRoom(record());
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" }; // joined member
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, "");
    await flush();
    expect(openMock).toHaveBeenCalledTimes(1);
    const link = openMock.mock.calls[0]?.[0] as { roomId: string; host: string };
    expect(link.roomId).toBe(TEST_ROOM);
    expect(link.host).toBe(HOST);
    expect(root.querySelector(".board")).not.toBeNull();
  });

  it("fragment opens the room (view role: no join prompt, FR-LINK-01), saves the record and strips the fragment from the address bar", async () => {
    const replaceSpy = vi.spyOn(history, "replaceState");
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector("#join-name")).toBeNull(); // a view link asks no name (OQ-02)
    expect(root.querySelector(".board")).not.toBeNull();
    const rec = getRoom(TEST_ROOM);
    expect(rec?.role).toBe("view");
    expect(rec?.link).toBe(formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) }));
    expect(rec?.name).toBe("Uni project");
    expect(rec?.memberId).toHaveLength(11);
    expect(replaceSpy).toHaveBeenCalledWith(null, "", `/r/${TEST_ROOM}`);
  });

  it("P2-05: an edit link in a fresh browser shows the join screen; joining stores the record and shows the board", async () => {
    const replaceSpy = vi.spyOn(history, "replaceState");
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "edit");
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector(".board")).toBeNull(); // not yet: the join screen is up
    expect(root.querySelector("h1")?.textContent).toBe(`Join “Uni project”`);
    const input = root.querySelector<HTMLInputElement>("#join-name");
    expect(input).not.toBeNull();

    input!.value = "Bo";
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("member.joined", { memberId: getRoom(TEST_ROOM)?.memberId, name: "Bo", kind: "human" });
    expect(root.querySelector(".board")).not.toBeNull(); // the board appears without waiting for the echo
    const rec = getRoom(TEST_ROOM);
    expect(rec?.joined).toBe(true);
    expect(rec?.memberName).toBe("Bo");
    expect(rec?.role).toBe("edit");
    expect(replaceSpy).toHaveBeenCalledWith(null, "", `/r/${TEST_ROOM}`);
  });

  it("P2-05: a joined record whose member is missing from the state → join screen with the stored name as initial value", async () => {
    saveRoom(record({ role: "edit", memberName: "Ana", joined: true }));
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "edit"));
    openRoom(root, TEST_ROOM, "");
    await flush();
    expect(root.querySelector(".board")).toBeNull();
    const input = root.querySelector<HTMLInputElement>("#join-name");
    expect(input?.value).toBe("Ana");
  });

  it("the join screen has the name of the last room of this browser filled in, and sends it only with the form (P3-FIX-11)", async () => {
    const other = "Q".repeat(22);
    saveRoom(record({ roomId: other, link: formatLink({ host: HOST, roomId: other, key: new Uint8Array(32).fill(4), secret: new Uint8Array(32).fill(5) }) }));
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "edit");
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector<HTMLInputElement>("#join-name")?.value).toBe("Ana");
    expect(session.send).not.toHaveBeenCalled();
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("member.joined", { memberId: getRoom(TEST_ROOM)?.memberId, name: "Ana", kind: "human" });
  });

  it("P2-05: storage blocked → the join screen works, joining succeeds, nothing throws", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
      clear: () => {},
    });
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "edit"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    const input = root.querySelector<HTMLInputElement>("#join-name");
    expect(input).not.toBeNull();
    input!.value = "Bo";
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(root.querySelector(".board")).not.toBeNull(); // in-memory record carried the join
    vi.unstubAllGlobals();
  });

  it("a lower-role link never replaces the stored owner record, but the fragment is still stripped", async () => {
    saveRoom(record({ role: "owner" }));
    const replaceSpy = vi.spyOn(history, "replaceState");
    const root = document.createElement("div");
    const ownerLinkBefore = getRoom(TEST_ROOM)?.link;
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    openRoom(root, TEST_ROOM, VIEW_FRAG);
    await flush();
    const rec = getRoom(TEST_ROOM);
    expect(rec?.role).toBe("owner"); // kept
    expect(rec?.link).toBe(ownerLinkBefore); // kept
    expect(replaceSpy).toHaveBeenCalledWith(null, "", `/r/${TEST_ROOM}`); // record holds owner ≥ view
  });

  it("an edit link upgrades a stored view record", async () => {
    saveRoom(record({ role: "view", link: formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(3) }) }));
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "edit"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    const rec = getRoom(TEST_ROOM);
    expect(rec?.role).toBe("edit");
    expect(rec?.link).toContain(`t=${SECRET}`);
  });

  it("storage blocked → the room (view role) still opens, no record is saved, the fragment is kept", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
      clear: () => {},
    });
    const replaceSpy = vi.spyOn(history, "replaceState");
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector(".board")).not.toBeNull(); // works without storage
    expect(getRoom(TEST_ROOM)).toBeNull();
    expect(replaceSpy).not.toHaveBeenCalledWith(null, "", `/r/${TEST_ROOM}`); // fragment kept
    vi.unstubAllGlobals();
  });

  it("a Phase 1 legacy member id is adopted once into the new record and its key deleted", async () => {
    localStorage.setItem(`kanished.member.${TEST_ROOM}`, "DDDDDDDDDDD");
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(getRoom(TEST_ROOM)?.memberId).toBe("DDDDDDDDDDD");
    expect(localStorage.getItem(`kanished.member.${TEST_ROOM}`)).toBeNull();
    expect(session.setMemberId).toHaveBeenCalledWith("DDDDDDDDDDD");
  });

  it("a failure that can pass → the error page with Try again that re-opens", async () => {
    const root = document.createElement("div");
    openMock.mockRejectedValueOnce(new (class extends Error {})()); // generic error first
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("The room could not be opened");
    expect(root.querySelector(".problem-actions button")?.textContent).toBe("Try again");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    (root.querySelector(".problem-retry") as HTMLElement).click();
    await flush();
    expect(root.querySelector(".board")).not.toBeNull();
    expect(root.querySelector(".problem-page")).toBeNull();
    expect(openMock).toHaveBeenCalledTimes(2);
  });

  it("room_not_found → the error page without Try again; Back to start leaves the room (P2-FIX-37)", async () => {
    const root = document.createElement("div");
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    openMock.mockRejectedValueOnce(new ApiError(404, "room_not_found", "room not found"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This room no longer exists");
    expect(root.querySelector(".problem-page p")?.textContent).toBe(
      "It was burned by its owner, it expired after a time without activity, or the link has a mistake. Check that you have the whole link.",
    );
    // Opening the same link again cannot bring the room back: one way on.
    const buttons = Array.from(root.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
    (buttons[0] as HTMLElement).click();
    expect(location.pathname).toBe("/");
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("a failing start() shows an error with Try again instead of 'Opening the room…' (P2-REVIEW)", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "view");
    // The fake session's start is a vi.fn; the fake's type only narrows send, join and the rest.
    (session.start as unknown as { mockRejectedValueOnce: (e: unknown) => void }).mockRejectedValueOnce(
      new ApiError(0, "network", "network request failed"),
    );
    openMock.mockResolvedValue(session); // the retry opens the same room again
    openRoom(root, TEST_ROOM, VIEW_FRAG);
    await flush();

    expect(root.querySelector(".state-loading")).toBeNull(); // not stuck on "Opening the room…"
    const box = root.querySelector(".problem-page");
    expect(box?.querySelector("h2")?.textContent).toBe("The room could not be opened");
    expect(box?.querySelector("p")?.textContent).toBe("Cannot reach the server. Check your connection.");
    expect(box?.querySelector("button")?.textContent).toBe("Try again");
    expect(session.stop).toHaveBeenCalled(); // no half-open session is left behind

    (box?.querySelector("button") as HTMLElement).click();
    await flush();
    expect(openMock).toHaveBeenCalledTimes(2);
    expect(root.querySelector(".problem-page")).toBeNull();
    expect(root.querySelector(".board")).not.toBeNull(); // this time start() resolved
  });

  it("401 with a member record shows the replaced-link page; without one the invalid-link text", async () => {
    // A member's record still names the room, so a 401 means the owner reset that link (P2-18).
    saveRoom(record({ role: "edit" }));
    const root = document.createElement("div");
    openMock.mockRejectedValueOnce(new ApiError(401, "unauthorized", "missing or invalid credential"));
    openRoom(root, TEST_ROOM, "");
    await flush();
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
    expect(root.querySelector(".link-replaced p")?.textContent).toContain("“Uni project”");

    // No record and an owner record: the plain invalid-link error stays.
    localStorage.clear();
    const noRecord = document.createElement("div");
    openMock.mockRejectedValueOnce(new ApiError(401, "unauthorized", "missing or invalid credential"));
    openRoom(noRecord, TEST_ROOM, FRAG);
    await flush();
    expect(noRecord.querySelector(".link-replaced")).toBeNull();
    expect(noRecord.querySelector(".problem-page h2")?.textContent).toBe("This link is not valid");
    expect(noRecord.querySelector(".problem-page p")?.textContent).toBe("It does not open this room — ask the owner for a new link.");
    expect(noRecord.querySelector(".problem-retry")).toBeNull();

    const ownerRoot = document.createElement("div");
    saveRoom(record({ role: "owner" }));
    openMock.mockRejectedValueOnce(new ApiError(401, "unauthorized", "missing or invalid credential"));
    openRoom(ownerRoot, TEST_ROOM, "");
    await flush();
    expect(ownerRoot.querySelector(".link-replaced")).toBeNull();
    expect(ownerRoot.querySelector(".problem-page h2")?.textContent).toBe("This link is not valid");
  });

  it("key_mismatch → error without retry", async () => {
    const root = document.createElement("div");
    openMock.mockRejectedValueOnce(new SessionError("key_mismatch"));
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link's key does not match this room");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Ask for the link again and open all of it, including the part after #.");
    // No retry, but never a dead end (P2-FIX-37).
    const buttons = Array.from(root.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
  });

  it("a query that a messenger added to the link is ignored, and leaves the address", async () => {
    const root = document.createElement("div");
    history.replaceState(null, "", `/r/${TEST_ROOM}?fbclid=abc#${VIEW_FRAG}`);
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    renderRoomView(root, location.href);
    await flush();
    expect(root.querySelector(".board")).not.toBeNull();
    expect((openMock.mock.calls[0]?.[0] as { secret: Uint8Array }).secret[0]).toBe(3);
    expect(location.pathname + location.search + location.hash).toBe(`/r/${TEST_ROOM}`);
  });

  it("renderRoomView splits href into room id and fragment; a non-room href renders not-found", async () => {
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState()));
    renderRoomView(root, HREF);
    await flush();
    expect(openMock).toHaveBeenCalledTimes(1);
    const nf = document.createElement("div");
    renderRoomView(nf, `${HOST}/other`);
    expect(nf.textContent).toContain("Page not found");
  });
});

// The device remembers one link per room. When the owner resets the join link and sends the view
// link, the remembered link is dead and the opened one works.
describe("a remembered link that no longer works", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  const VIEW_LINK = formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(3) });
  const address = (): string => location.pathname + location.hash;

  // answer stubs the server's answer to the one check of the remembered link.
  function answer(res: () => Promise<Response>) {
    const fetchMock = vi.fn<typeof fetch>(() => res());
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const refused = async (): Promise<Response> =>
    new Response(JSON.stringify({ error: { code: "unauthorized", message: "x" } }), { status: 401 });

  async function openViewLink(): Promise<HTMLElement> {
    saveRoom(record({ role: "edit" }));
    history.replaceState(null, "", `/r/${TEST_ROOM}#${VIEW_FRAG}`);
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    openRoom(root, TEST_ROOM, VIEW_FRAG);
    await waitUntil(() => root.querySelector(".board") !== null, "the board");
    return root;
  }

  it("is replaced by the view link that was opened, so a reload opens the room", async () => {
    const fetchMock = answer(refused);
    const root = await openViewLink();
    await waitUntil(() => getRoom(TEST_ROOM)?.role === "view", "the new record");
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getRoom(TEST_ROOM)?.link).toBe(VIEW_LINK);
    expect(getRoom(TEST_ROOM)?.memberId).toBe("BBBBBBBBBBB");
    expect(address()).toBe(`/r/${TEST_ROOM}`);
    // The address lost its fragment while the room is shown: a step in the history stays in it.
    renderRoomView(root, location.href);
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("a remembered join link that still works is kept", async () => {
    const info = {
      roomId: TEST_ROOM, role: "edit", createdAt: 1, lastActivityAt: 1, expiresAt: 2, inactivityDays: 30,
      webConnectorActive: false, sizeBytes: 0,
    };
    answer(async () => new Response(JSON.stringify(info), { status: 200 }));
    await openViewLink();
    await waitUntil(() => location.hash === "", "the stripped address");
    expect(getRoom(TEST_ROOM)?.role).toBe("edit");
    expect(getRoom(TEST_ROOM)?.link).toContain(`t=${SECRET}`);
  });

  it("a late answer about the old link never replaces a join link that was opened meanwhile", async () => {
    const newJoin = formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(4) });
    const frag = newJoin.slice(newJoin.indexOf("#") + 1);
    let release = (): void => {};
    const fetchMock = answer(() => new Promise((resolve) => (release = () => void refused().then(resolve))));
    const root = await openViewLink();
    await waitUntil(() => fetchMock.mock.calls.length === 1, "the check of the old link");
    history.replaceState(null, "", `/r/${TEST_ROOM}#${frag}`);
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "edit"));
    openRoom(root, TEST_ROOM, frag);
    await waitUntil(() => getRoom(TEST_ROOM)?.link === newJoin, "the new join link in the record");
    expect(address()).toBe(`/r/${TEST_ROOM}`);
    release();
    await flush();
    await flush();
    expect(getRoom(TEST_ROOM)?.link).toBe(newJoin);
    expect(getRoom(TEST_ROOM)?.role).toBe("edit");
  });

  it("the address keeps the view link when the record went away before the answer", async () => {
    const info = {
      roomId: TEST_ROOM, role: "edit", createdAt: 1, lastActivityAt: 1, expiresAt: 2, inactivityDays: 30,
      webConnectorActive: false, sizeBytes: 0,
    };
    let release = (): void => {};
    const fetchMock = answer(
      () => new Promise((resolve) => (release = () => resolve(new Response(JSON.stringify(info), { status: 200 })))),
    );
    await openViewLink();
    await waitUntil(() => fetchMock.mock.calls.length === 1, "the check of the old link");
    localStorage.clear(); // "Remove from this device" in another tab
    release();
    await flush();
    await flush();
    expect(address()).toBe(`/r/${TEST_ROOM}#${VIEW_FRAG}`);
  });

  it("without an answer the record and the link in the address both stay", async () => {
    const fetchMock = answer(async () => new Response("404 page not found", { status: 404 }));
    await openViewLink();
    await waitUntil(() => fetchMock.mock.calls.length === 1, "the check");
    await flush();
    expect(getRoom(TEST_ROOM)?.role).toBe("edit");
    expect(address()).toBe(`/r/${TEST_ROOM}#${VIEW_FRAG}`);
  });

  it("a different link that fails never offers to remove the remembered one, and the saved room opens", async () => {
    for (const role of ["edit", "owner"] as const) {
      saveRoom(record({ role }));
      history.replaceState(null, "", `/r/${TEST_ROOM}#${VIEW_FRAG}`);
      const root = document.createElement("div");
      openMock.mockRejectedValueOnce(new ApiError(401, "unauthorized", "x"));
      openRoom(root, TEST_ROOM, VIEW_FRAG);
      await flush();
      expect(root.querySelector(".link-replaced")).toBeNull();
      expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link is not valid");
      expect(root.querySelector(".problem-page p")?.textContent).toContain("another link");
      (root.querySelector(".problem-open-saved") as HTMLElement).click();
      expect(address()).toBe(`/r/${TEST_ROOM}`);
      expect(getRoom(TEST_ROOM)?.role).toBe(role);
      openMock.mockReset();
    }
  });
});

describe("the link stops working on the join screen", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  async function joinScreen() {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "edit");
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.querySelector("#join-name")).not.toBeNull();
    return { root, session };
  }

  it("a reset link shows the replaced page in place of the name prompt", async () => {
    const { root, session } = await joinScreen();
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector("#join-name")).toBeNull();
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
  });

  it("a room that is gone shows its page", async () => {
    const { root, session } = await joinScreen();
    session.notify({ kind: "fatal", code: "room_not_found" });
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This room no longer exists");
  });

  it("a link that dies while the name is sent opens no board", async () => {
    const { root, session } = await joinScreen();
    session.send.mockImplementationOnce(async () => {
      Object.assign(session, { fatalCode: "unauthorized" });
      session.notify({ kind: "fatal", code: "unauthorized" });
      return { ok: true, id: "AAAAAAAAAAAAAAAAAAAAAA" };
    });
    (root.querySelector("#join-name") as HTMLInputElement).value = "Bo";
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(root.querySelector(".board")).toBeNull();
    expect(root.querySelector(".link-replaced")).not.toBeNull();
  });

  it("a link that dies while another tab keeps the joined name from being stored opens no board (P3-REVIEW)", async () => {
    const { root, session } = await joinScreen();
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    void locks.request("kanished.storage", { signal: new AbortController().signal }, () => new Promise(() => {}));
    (root.querySelector("#join-name") as HTMLInputElement).value = "Bo";
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#join-name")).not.toBeNull(); // the name waits for the lock
    Object.assign(session, { fatalCode: "unauthorized" });
    session.notify({ kind: "fatal", code: "unauthorized" });
    locks.closeTab();
    await waitUntil(() => getRoom(TEST_ROOM)?.joined === true, "the stored name");
    await flush();
    expect(root.querySelector(".board")).toBeNull();
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
  });
});

describe("another tab writes while a link opens (P3-REVIEW)", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  // waiting opens a link while another tab has the lock of the storage; go gives the lock back.
  async function waiting(role: "edit" | "view") {
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    void locks.request("kanished.storage", { signal: new AbortController().signal }, () => new Promise(() => {}));
    history.replaceState(null, "", `/r/${TEST_ROOM}#${FRAG}`);
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), role);
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, FRAG);
    await waitUntil(() => vi.mocked(session.start).mock.calls.length === 1, "the session");
    await flush();
    expect([getRoom(TEST_ROOM), location.hash]).toEqual([null, `#${FRAG}`]); // nothing is stored, so the key stays
    const go = async (): Promise<void> => {
      locks.closeTab();
      await new Promise((r) => setTimeout(r, 0));
    };
    return { root, session, go };
  }

  it("the key leaves the address only when the board is stored", async () => {
    const { root, go } = await waiting("view");
    await go();
    expect([getRoom(TEST_ROOM)?.role, location.hash]).toEqual(["view", ""]);
    expect(root.querySelector(".board")).not.toBeNull();
  });

  it("a person who left meanwhile stores nothing and changes no address", async () => {
    const { root, session, go } = await waiting("view");
    leaveRoom(root);
    root.replaceChildren();
    await go();
    expect([getRoom(TEST_ROOM), location.hash, root.childElementCount]).toEqual([null, `#${FRAG}`, 0]);
    expect(session.stop).toHaveBeenCalled();
  });

  it.each(["edit", "view"] as const)("a link that is reset meanwhile shows its page, not the board or the name prompt (%s)", async (role) => {
    const { root, session, go } = await waiting(role);
    Object.assign(session, { fatalCode: "unauthorized" });
    await go();
    expect(root.querySelector(".board, #join-name")).toBeNull();
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
  });
});

describe("showCreatedRoom", () => {
  afterEach(() => {
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  it("saved → address bar /r/<roomId> with no fragment, in an entry after the start page (P3-FIX-12), board rendered, no warning", () => {
    const { length } = history;
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    const created = {
      roomId: TEST_ROOM,
      links: { owner: HREF, edit: "e", view: "v" },
      ownerLink: { host: HOST, roomId: TEST_ROOM },
      session,
      saved: true,
    } as unknown as CreatedRoom;
    showCreatedRoom(root, created);
    expect([location.href, history.length]).toEqual([`${location.origin}/r/${TEST_ROOM}`, length + 1]);
    expect(root.querySelector(".warning-line")).toBeNull();
    expect(root.querySelector(".board")).not.toBeNull();
    expect(session.start).toHaveBeenCalledTimes(1);
  });

  it("not saved → full owner link in the address bar; the owner-key reminder replaces the warning (P2-04)", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    const created = {
      roomId: TEST_ROOM,
      links: { owner: HREF, edit: "e", view: "v" },
      ownerLink: { host: HOST, roomId: TEST_ROOM },
      session,
      saved: false,
    } as unknown as CreatedRoom;
    showCreatedRoom(root, created);
    expect(location.href).toBe(HREF);
    expect(root.querySelector(".warning-line")).toBeNull();
    // Storage is available here but no record exists yet (saved=false simulates blocked storage):
    // the owner-key reminder shows instead of the old warning line. It is the header's
    // "Key not saved" chip (P2-FIX-39).
    const chip = root.querySelector(".key-chip") as HTMLElement;
    expect(chip.hidden).toBe(false);
    expect(chip.querySelector(".key-chip-open")?.textContent).toContain("This browser does not keep this room. Save the owner key now");
    expect(root.querySelector(".board")).not.toBeNull();
  });
});

it("a reload after the own burn says again that this person burned the room, and only there (P4-04)", () => {
  const root = document.createElement("div");
  document.body.append(root);
  const session = makeFakeSession(makeState(), "owner");
  (session as unknown as { link: unknown }).link = { host: HOST, roomId: TEST_ROOM };
  showCreatedRoom(root, { roomId: TEST_ROOM, links: { owner: HREF, edit: "e", view: "v" }, session, saved: true } as unknown as CreatedRoom);
  session.end("burned-by-you");
  leaveRoom(root);
  openRoom(root, TEST_ROOM, ""); // the entry in the history is the same after a reload
  expect(root.querySelector(".problem-page")?.textContent).toContain("You burned this room.");
  root.querySelector<HTMLElement>(".problem-back")!.click();
  expect(location.pathname).toBe("/");
  history.replaceState(null, "", `/r/${TEST_ROOM}`);
  openRoom(root, TEST_ROOM, "");
  expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link has no key");
  root.remove();
  history.replaceState(null, "", "/");
});

// The way into the move and out of it, through the Room menu (P4-09c). The move has its own tests.
describe("a board that moved to a fresh room", () => {
  const NEW = "CCCCCCCCCCCCCCCCCCCCCC";
  const root = document.createElement("div");
  const madeRoom = (roomId: string, session: ReturnType<typeof makeFakeSession>): CreatedRoom => {
    const link = `${HOST}/r/${roomId}#${FRAG}`;
    return { roomId, links: { owner: link, edit: link, view: link }, session, saved: true } as unknown as CreatedRoom;
  };
  const press = (sel: string): void => document.querySelector<HTMLElement>(sel)!.click();
  function move(): { old: ReturnType<typeof makeFakeSession>; next: ReturnType<typeof makeFakeSession> } {
    document.body.append(root);
    const old = makeFakeSession(makeState(), "owner");
    const next = makeFakeSession(makeState(), "owner");
    (next as unknown as { roomId: string }).roomId = NEW;
    showCreatedRoom(root, madeRoom(TEST_ROOM, old));
    movedTo.created = madeRoom(NEW, next);
    press(".room-menu-button");
    press(".menu-move");
    press(".dialog .dialog-confirm");
    return { old, next };
  }
  afterEach(() => {
    leaveRoom(root);
    movedTo.held = null;
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  it("the page with the new links takes the place and the address of the old board, and opens the new one", async () => {
    const { old, next } = move();
    const { length } = history;
    await waitUntil(() => root.querySelector(".moved-page") !== null, "the page");
    expect(root.querySelector(".board")).toBeNull();
    expect(old.stop).toHaveBeenCalled();
    expect(location.href).toBe(`${HOST}/r/${NEW}`); // without a key, and Back does not open the old room
    await waitUntil(() => document.activeElement?.textContent === "Open the new board", "the focus");
    press(".problem-actions button");
    await waitUntil(() => root.querySelector(".board") !== null, "the new board");
    expect(next.start).toHaveBeenCalledTimes(1);
    expect([location.href, history.length]).toEqual([`${HOST}/r/${NEW}`, length]);
  });

  it("a person who left meanwhile keeps the page they are on", async () => {
    let go!: () => void;
    movedTo.held = new Promise((resolve) => (go = resolve));
    move();
    leaveRoom(root);
    root.textContent = "Another page";
    go();
    await flush();
    await flush();
    expect(root.textContent).toBe("Another page");
    expect(document.querySelector(".dialog")).toBeNull();
    // The old links are dead by now, and nobody has the new ones.
    expect(document.querySelector(".toast")!.textContent).toBe("The board moved to a fresh room. Open it to send the new links.");
  });
});

// P2-FIX-05: leaving a room tears it down, and an open that finishes late gives up instead of
// taking over the view, the device record or the address bar.
describe("leaveRoom and a cancelled open (P2-FIX-05)", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  it("leaveRoom stops the session and is harmless a second time", async () => {
    saveRoom(record());
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "owner");
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, "");
    await flush();
    expect(root.querySelector(".board")).not.toBeNull();

    leaveRoom(root);
    expect(session.stop).toHaveBeenCalledTimes(1);
    leaveRoom(root); // nothing is left to tear down
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("a room that finishes opening after the user left renders nothing and stops itself", async () => {
    let resolveOpen: (s: unknown) => void = () => {};
    openMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const root = document.createElement("div");
    document.body.append(root);
    const pathBefore = location.pathname;
    const replaceSpy = vi.spyOn(history, "replaceState");

    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(root.textContent).toContain("Opening the room…");

    leaveRoom(root); // the user pressed Back or "Rooms"
    root.replaceChildren(); // the start page rendered into the same root
    const session = makeFakeSession(makeState(), "view");
    resolveOpen(session);
    await flush();

    expect(session.stop).toHaveBeenCalled();
    expect(session.start).not.toHaveBeenCalled(); // no stream request outlives the view
    expect(root.textContent).toBe(""); // the late open drew nothing over the start page
    expect(location.pathname).toBe(pathBefore);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(getRoom(TEST_ROOM)).toBeNull(); // the device record was not written either
  });

  it("a slow first open does not replace the second room's cleanup", async () => {
    saveRoom(record());
    let resolveFirst: (s: unknown) => void = () => {};
    openMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const root = document.createElement("div");
    document.body.append(root);
    openRoom(root, TEST_ROOM, ""); // still loading
    await flush();

    const second = makeFakeSession(makeState(), "view");
    openMock.mockResolvedValueOnce(second);
    openRoom(root, TEST_ROOM, VIEW_FRAG);
    await flush();
    expect(root.querySelector(".board")).not.toBeNull();

    const first = makeFakeSession(makeState(), "view");
    resolveFirst(first);
    await flush();
    expect(first.stop).toHaveBeenCalled(); // the first open gives up
    expect(root.querySelector(".board")).not.toBeNull(); // the second view stays

    leaveRoom(root);
    expect(second.stop).toHaveBeenCalled(); // its cleanup was not replaced
  });
});

// P3-FIX-03: the API tokens page has its own address inside the room. A step in the browser's
// history that stays in the room changes the page; the room is not opened a second time.
// openTokensFromMenu presses "AI connections" in the header's Room menu (P2-FIX-39).
function openTokensFromMenu(root: HTMLElement): void {
  (root.querySelector(".room-menu-button") as HTMLElement).click();
  (document.querySelector(".menu .menu-tokens") as HTMLElement).click();
}

describe("renderRoomView: the page inside the room (P3-FIX-03)", () => {
  afterEach(() => {
    openMock.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  function popped(): Promise<void> {
    return new Promise((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
  }

  // open renders the room of this device's record at path, as the router does.
  async function open(path: string, role: "owner" | "edit" | "view" = "owner") {
    // The tokens page asks the server for its list: no network in a unit test.
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("no network in this test"))));
    saveRoom(record({ role }));
    history.replaceState(null, "", path);
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), role);
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    (session as unknown as { link: unknown }).link = {
      host: HOST,
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    openMock.mockResolvedValueOnce(session);
    renderRoomView(root, location.href);
    await flush();
    return { root, session };
  }

  it("/r/<id>/tokens opens the room with the API tokens page", async () => {
    const { root } = await open(`/r/${TEST_ROOM}/tokens`);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect((openMock.mock.calls[0]?.[0] as { roomId: string }).roomId).toBe(TEST_ROOM);
    expect(root.querySelector(".tokens-page .tokens-title")?.textContent).toBe("Connect an AI app");
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(true);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}/tokens`);
  });

  it("Back out of a room with something unsaved: the room stays, asks, and goes only after Leave", async () => {
    history.replaceState(null, "", "/before");
    history.pushState(null, "", "/room");
    const { root, session } = await open(`/r/${TEST_ROOM}`);
    // The address is somewhere else by the time the router hears of the step.
    const goBack = async (): Promise<boolean> => {
      const back = popped();
      history.back();
      await back;
      return holdRoom(root);
    };
    const count = session as unknown as { unsentCount: number; rateLimitMessage: string };
    count.unsentCount = 1;
    count.rateLimitMessage = "Saving again in 30 s.";
    expect(await goBack()).toBe(true);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(root.querySelector(".board")).not.toBeNull();
    await flush();
    document.querySelector<HTMLButtonElement>(".dialog .dialog-cancel")?.click();
    await flush();
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(session.stop).not.toHaveBeenCalled();

    expect(await goBack()).toBe(true);
    await flush();
    const left = popped();
    document.querySelector<HTMLButtonElement>(".dialog .dialog-confirm")?.click();
    await left;
    expect(location.pathname).toBe("/before");
    expect(holdRoom(root)).toBe(false); // agreed: the router renders the page
  });

  it("nothing unsaved, or a step inside the room: nothing is held", async () => {
    const { root, session } = await open(`/r/${TEST_ROOM}`);
    (session as unknown as { unsentCount: number }).unsentCount = 1;
    history.pushState(null, "", `/r/${TEST_ROOM}/tokens`);
    expect(holdRoom(root)).toBe(false);
    (session as unknown as { unsentCount: number }).unsentCount = 0;
    history.pushState(null, "", "/");
    expect(holdRoom(root)).toBe(false);
    expect(location.pathname).toBe("/");
  });

  it("the trailing slash is the same page, and another word after the room is no page", async () => {
    const { root } = await open(`/r/${TEST_ROOM}/tokens/`);
    expect(root.querySelector(".tokens-page")).not.toBeNull();
    openMock.mockClear();
    renderRoomView(root, `${HOST}/r/${TEST_ROOM}/other`);
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
    expect(openMock).not.toHaveBeenCalled();
  });

  it("a step between the board and its tokens page keeps the room open: no second open, no stop", async () => {
    const { root, session } = await open(`/r/${TEST_ROOM}`);
    expect(root.querySelector(".tokens-page")).toBeNull();
    openTokensFromMenu(root);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}/tokens`);
    const page = root.querySelector(".tokens-page");
    expect(page).not.toBeNull();

    // The router renders the address again (a popstate without a change of page).
    renderRoomView(root, location.href);
    expect(root.querySelector(".tokens-page")).toBe(page);

    // The browser's Back button: the address is the board's, and the page follows it.
    const back = popped();
    history.back();
    await back;
    renderRoomView(root, location.href);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(false);

    // And Forward shows the page again.
    const forward = popped();
    history.forward();
    await forward;
    renderRoomView(root, location.href);
    expect(root.querySelector(".tokens-page")).not.toBeNull();

    expect(openMock).toHaveBeenCalledTimes(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.start).toHaveBeenCalledTimes(1);
  });

  it("Back to board goes one step back in the history, and the room view shows the board", async () => {
    const { root } = await open(`/r/${TEST_ROOM}`);
    openTokensFromMenu(root);
    const before = history.length;
    const back = popped();
    (root.querySelector(".tokens-back") as HTMLElement).click();
    await back;
    renderRoomView(root, location.href);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(history.length).toBe(before); // no entry was added on the way back
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("the same room with another part after # is opened again", async () => {
    const { root, session } = await open(`/r/${TEST_ROOM}`);
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    renderRoomView(root, `${HOST}/r/${TEST_ROOM}#${VIEW_FRAG}`);
    await flush();
    expect(openMock).toHaveBeenCalledTimes(2);
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("a room that was left is opened again", async () => {
    const { root, session } = await open(`/r/${TEST_ROOM}`);
    leaveRoom(root);
    expect(session.stop).toHaveBeenCalledTimes(1);
    const again = makeFakeSession(makeState(), "owner");
    again.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    openMock.mockResolvedValueOnce(again);
    renderRoomView(root, `${HOST}/r/${TEST_ROOM}`);
    await flush();
    expect(openMock).toHaveBeenCalledTimes(2);
    expect(root.querySelector(".board")).not.toBeNull();
  });

  it("a link opened at /tokens loses the part after # and keeps the page", async () => {
    const replaceSpy = vi.spyOn(history, "replaceState");
    const { root } = await open(`/r/${TEST_ROOM}/tokens#${FRAG}`);
    expect(replaceSpy).toHaveBeenCalledWith(null, "", `/r/${TEST_ROOM}/tokens`);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}/tokens`);
    expect(location.hash).toBe("");
    expect(location.search).toBe("");
    expect(root.querySelector(".tokens-page")).not.toBeNull();
    // The page was opened by its address: Back to board replaces it, inside the room.
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("a view link at /tokens gets the board and the board's address", async () => {
    const { root } = await open(`/r/${TEST_ROOM}/tokens`, "view");
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(false);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    // Its Room menu has no "AI connections" (P2-FIX-39).
    (root.querySelector(".room-menu-button") as HTMLElement).click();
    expect(document.querySelector(".menu .menu-people")).not.toBeNull();
    expect(document.querySelector(".menu .menu-tokens")).toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  it("a room that was just created follows the address too", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("no network in this test"))));
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "owner");
    (session as unknown as { link: unknown }).link = {
      host: HOST,
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    const created = {
      roomId: TEST_ROOM,
      links: { owner: HREF, edit: "e", view: "v" },
      ownerLink: { host: HOST, roomId: TEST_ROOM },
      session,
      saved: true,
    } as unknown as CreatedRoom;
    showCreatedRoom(root, created);
    openTokensFromMenu(root);
    expect(location.pathname).toBe(`/r/${TEST_ROOM}/tokens`);
    expect(root.querySelector(".tokens-page")).not.toBeNull();
    renderRoomView(root, location.href); // the router's render keeps the created room
    expect(openMock).not.toHaveBeenCalled();
    expect(session.stop).not.toHaveBeenCalled();
  });
});

describe("a room with a personal code in this browser", () => {
  const VIEW_LINK = formatLink({ host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(3) });
  const refusal = new ApiError(401, "unauthorized", "x");

  // useList stores a code whose list has the join link of the record and a view link.
  async function useList(): Promise<void> {
    const code = await formatCode(newCode());
    changeCode((s) => {
      s.code = code;
      s.list = { ...EMPTY, boards: [{ r: TEST_ROOM, k: KEY, l: { edit: [5, SECRET], view: [5, VIEW_SECRET] } }] };
    });
  }
  // answerRoom stubs the server: the list cannot be read, and the view link works.
  function answerRoom(): void {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
      const works = String(url).includes("/rooms/") && JSON.stringify(init?.headers).includes(VIEW_SECRET);
      const info = { roomId: TEST_ROOM, role: "view", createdAt: 1, lastActivityAt: 1, expiresAt: 2, inactivityDays: 30, webConnectorActive: false, sizeBytes: 1 };
      return new Response(JSON.stringify(works ? info : { error: { code: "storage_unavailable", message: "x" } }), { status: works ? 200 : 503 });
    }));
  }

  afterEach(() => {
    openMock.mockReset();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  it("a refused link: the room opens with the one of the list that works", async () => {
    saveRoom(record({ role: "edit" }));
    await useList();
    answerRoom();
    const root = document.createElement("div");
    openMock.mockRejectedValueOnce(refusal).mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    openRoom(root, TEST_ROOM, "");
    await waitUntil(() => root.querySelector(".board") !== null, "the board");
    expect(getRoom(TEST_ROOM)).toMatchObject({ role: "view", link: VIEW_LINK });
    expect(root.querySelector(".problem-page")).toBeNull();
  });

  it("a link of the list that is refused too shows the page, and is not looked for again", async () => {
    saveRoom(record({ role: "edit" }));
    await useList();
    answerRoom();
    const root = document.createElement("div");
    openMock.mockRejectedValue(refusal);
    openRoom(root, TEST_ROOM, "");
    await waitUntil(() => root.querySelector(".link-replaced") !== null, "the page");
    expect(openMock).toHaveBeenCalledTimes(2);
  });

  // closedPage opens the room in the page and lets its link be reset. text is not saved yet.
  async function closedPage(joined: boolean, text = ""): Promise<HTMLElement> {
    saveRoom(record({ role: "edit", joined }));
    await useList();
    answerRoom();
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    if (joined) session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    const link = { host: HOST, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
    Object.assign(session, { link, unsentChanges: text === "" ? [] : [{ type: "card.updated", data: { cardId: "card1", description: text } }] });
    openMock.mockResolvedValueOnce(session);
    openRoom(root, TEST_ROOM, "");
    await waitUntil(() => root.querySelector(joined ? ".board" : "#join-name") !== null, "the room");
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
    return root;
  }
  const offered = (root: HTMLElement): HTMLElement | null => root.querySelector(".problem-open-saved");

  it.each([["the board", true], ["the name prompt", false]])("a link that is reset over %s: the page offers the one of the list that works", async (_, joined) => {
    const root = await closedPage(joined, joined ? "typed" : "");
    await flush();
    // Not the button that removes; and with a text to copy that one (views/board.ts, P3-FIX-13).
    const back = root.querySelector<HTMLElement>(".problem-back");
    expect(document.activeElement).toBe(joined ? root.querySelector(".unsaved-text-value") : back);
    back?.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await waitUntil(() => offered(root) !== null, "the offer");
    expect(root.querySelector(".link-replaced")).toBeNull();
    expect(root.querySelectorAll('.problem-page[role="alert"]')).toHaveLength(1); // a new alert is read aloud
    expect(Array.from(root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")).map((t) => t.value)).toEqual(joined ? ["typed"] : []);
    await flush();
    expect(document.activeElement).toBe(offered(root));
    // The person can be reading the texts below.
    const calls = focus.mock.calls.filter((_, i) => focus.mock.contexts[i] === offered(root));
    expect(calls).toEqual([[{ preventScroll: true }]]);

    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    offered(root)?.click();
    if (joined) {
      expect(document.querySelector(".dialog p")?.textContent).toBe("You typed text that is not saved. It is lost when you leave.");
      document.querySelector<HTMLElement>(".dialog-confirm")?.click();
      await flush();
    }
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    openRoom(root, TEST_ROOM, ""); // what the router does then
    await waitUntil(() => root.querySelector(".board") !== null, "the board");
    expect(formatLink(openMock.mock.calls.at(-1)?.[0] as Link)).toBe(VIEW_LINK);
    leaveRoom(root);
  });

  it("the offer does not take the focus from a text that was not saved", async () => {
    const root = await closedPage(true, "typed");
    await flush();
    const text = root.querySelector<HTMLElement>(".unsaved-text-value");
    text?.focus();
    await waitUntil(() => offered(root) !== null, "the offer");
    await flush();
    expect([document.activeElement === text, text?.isConnected]).toEqual([true, true]);
  });

  it("no offer comes into a view that was opened since", async () => {
    const root = await closedPage(true);
    await flush();
    leaveRoom(root);
    const field = document.createElement("input");
    root.replaceChildren(field);
    field.focus();
    await waitUntil(() => getRoom(TEST_ROOM)?.role === "view", "the other link");
    await flush();
    expect([root.childElementCount, document.activeElement === field]).toEqual([1, true]);
  });

  it("leaving while the list is read shows nothing", async () => {
    saveRoom(record({ role: "edit" }));
    await useList();
    let release = (): void => {};
    const fetchMock = vi.fn<typeof fetch>(() => new Promise((_, reject) => (release = () => reject(new TypeError("x")))));
    vi.stubGlobal("fetch", fetchMock);
    const root = document.createElement("div");
    openMock.mockRejectedValue(refusal);
    openRoom(root, TEST_ROOM, "");
    await waitUntil(() => fetchMock.mock.calls.length === 1, "the first request");
    leaveRoom(root);
    root.replaceChildren();
    release();
    await waitUntil(() => fetchMock.mock.calls.length === 2, "the second request");
    release();
    await waitUntil(() => fetchMock.mock.calls.length === 3, "the check of the other link");
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect([root.childElementCount, openMock.mock.calls.length]).toEqual([0, 1]);
  });

  it("a room that another device removes while it opens here stays open, and does not come back", async () => {
    saveRoom(record());
    await useList();
    changeCode((s) => (s.todo = EMPTY));
    const session = makeFakeSession(makeState(), "owner");
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    let done = (): void => {};
    openMock.mockReturnValueOnce(new Promise((resolve) => (done = () => resolve(session))));
    const root = document.createElement("div");
    openRoom(root, TEST_ROOM, "");
    changeRooms(() => []); // what a sync does
    done();
    await flush();
    expect(session.setMemberId).toHaveBeenCalledWith("BBBBBBBBBBB");
    expect([root.querySelector(".board") !== null, root.querySelector("#join-name")]).toEqual([true, null]);
    expect([getRoom(TEST_ROOM), readCode()?.todo]).toEqual([null, EMPTY]);
    leaveRoom(root);
  });

  it("a sync that replaces a dead link while the room opens with it: the new one is used", async () => {
    saveRoom(record({ role: "edit" }));
    await useList();
    let fail = (): void => {};
    openMock.mockReturnValueOnce(new Promise((_, reject) => (fail = () => reject(refusal))));
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "view"));
    const root = document.createElement("div");
    openRoom(root, TEST_ROOM, "");
    changeRooms(() => [record({ role: "view", link: VIEW_LINK })]);
    fail();
    await waitUntil(() => root.querySelector(".board") !== null, "the board");
    expect(openMock.mock.calls.map(([link]) => formatLink(link as Link))).toEqual([record().link, VIEW_LINK]);
    leaveRoom(root);
  });

  it("a room opened by a link is noted for the list, and one opened from this device is not", async () => {
    saveRoom(record());
    await useList();
    changeCode((s) => (s.todo = EMPTY));
    const session = (): ReturnType<typeof makeFakeSession> => {
      const one = makeFakeSession(makeState(), "owner");
      one.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
      return one;
    };
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(session());
    openRoom(root, TEST_ROOM, "");
    await flush();
    expect(readCode()?.todo).toEqual(EMPTY);
    openMock.mockResolvedValueOnce(session());
    openRoom(root, TEST_ROOM, FRAG);
    await flush();
    expect(readCode()?.todo.boards).toEqual([{ r: TEST_ROOM, k: KEY, l: { owner: [0, SECRET] }, m: [0, "BBBBBBBBBBB", "Ana"], n: [0, "Uni project"] }]);
    leaveRoom(root);
  });

  it("joining stores the member that joined, also when a sync changed the stored one meanwhile", async () => {
    saveRoom(record({ role: "edit", joined: false, memberName: "" }));
    const root = document.createElement("div");
    openMock.mockResolvedValueOnce(makeFakeSession(makeState(), "edit"));
    openRoom(root, TEST_ROOM, "");
    await flush();
    updateRoom(TEST_ROOM, { memberId: "DDDDDDDDDDD", memberName: "Ana", joined: true });
    root.querySelector<HTMLInputElement>("#join-name")!.value = "Bo";
    root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(getRoom(TEST_ROOM)).toMatchObject({ memberId: "BBBBBBBBBBB", memberName: "Bo", joined: true });
    leaveRoom(root);
  });
});
