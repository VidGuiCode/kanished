import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Loaded once while the file is collected, outside any test's 5 s: the first boot() otherwise
// transforms the whole app on a cold cache inside its test, which a busy machine pushed past the
// timeout (P2-FIX-26). vi.resetModules() in a test re-runs the modules, not the transform.
import "./router";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";

async function boot(path: string): Promise<HTMLElement> {
  vi.resetModules();
  history.pushState(null, "", path);
  const root = document.createElement("div");
  document.body.append(root);
  const { startRouter } = await import("./router");
  startRouter(root);
  return root;
}

// Every test starts a router of its own: the one of the test before must not hear the events any more.
const heard: [string, EventListenerOrEventListenerObject][] = [];
beforeEach(() => {
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === "popstate" || type === "hashchange") heard.push([type, listener]);
    add(type, listener, options);
  });
});
afterEach(() => {
  vi.mocked(window.addEventListener).mockRestore();
  for (const [type, listener] of heard.splice(0)) window.removeEventListener(type, listener);
});

describe("router", () => {
  afterEach(() => {
    document.body.replaceChildren();
    history.pushState(null, "", "/");
  });

  it("renders the start view on /", async () => {
    const root = await boot("/");
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
  });

  it.each(["/", `/r/${ROOM}`])("without WebCrypto (plain http) %s says that HTTPS is needed, and shows no form", async (path) => {
    vi.stubGlobal("crypto", { getRandomValues: () => new Uint8Array() });
    try {
      const root = await boot(path);
      expect(root.querySelector(".problem-page h2")?.textContent).toBe("Kanished needs HTTPS");
      expect(root.querySelector(".problem-page p")?.textContent).toContain("http://localhost");
      expect(root.querySelector("form, button, input")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders not-found on an unknown path", async () => {
    const root = await boot("/whatever");
    // The error page (P2-FIX-37): the Kanished name, the heading and the way back.
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
    expect(root.querySelector(".problem-back")?.textContent).toBe("Back to start");
  });

  it("renders the page of a link without its key for /r/<id> without a fragment and no record (P2-03)", async () => {
    localStorage.clear();
    const root = await boot(`/r/${ROOM}`);
    // No fragment and no record on this device → the error page with a way back, no open attempt.
    const page = root.querySelector(".problem-page");
    expect(page?.querySelector("h2")?.textContent).toBe("This link has no key");
    expect(page?.querySelector("p")?.textContent).toBe("Open this room with its whole link, including the part after #. Or enter your personal code, if this room is in your list. If it was burned or moved, no link opens it any more.");
    expect([...(page?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(["Enter my code", "Back to start"]);
  });

  it("renders the incomplete-link error for /r/<id> with a malformed fragment", async () => {
    localStorage.clear();
    const root = await boot(`/r/${ROOM}#k=x`);
    const err = root.querySelector(".problem-page");
    expect(err?.querySelector("h2")?.textContent).toBe("This link is incomplete");
    expect(err?.querySelector("p")?.textContent).toBe("Copy the whole link, including the part after #, and open it again.");
    expect(err?.querySelector("button")?.textContent).toBe("Back to start");
  });

  it("navigate pushes state and re-renders", async () => {
    vi.resetModules();
    history.pushState(null, "", "/");
    const root = document.createElement("div");
    document.body.append(root);
    const { startRouter, navigate } = await import("./router");
    startRouter(root);
    navigate("/nope");
    expect(location.pathname).toBe("/nope");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
    navigate("/");
    expect(root.querySelector(".problem-page")).toBeNull();
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
  });

  it("leaving a room for the start page stops its session (P2-FIX-05)", async () => {
    const { makeFakeSession, makeState } = await import("./testutil/fakes");
    const { saveRoom } = await import("./device/rooms");
    const { formatLink } = await import("./crypto/link");
    vi.resetModules();
    const session = makeFakeSession(makeState(), "view");
    const openMock = vi.fn(async () => session);
    vi.doMock("./room/session", () => ({
      RoomSession: { open: openMock },
      canEdit: (s: { role: string }) => s.role !== "view",
      SessionError: class extends Error {},
    }));
    saveRoom({
      roomId: ROOM,
      host: location.origin,
      link: formatLink({
        host: location.origin,
        roomId: ROOM,
        key: new Uint8Array(32).fill(1),
        secret: new Uint8Array(32).fill(2),
      }),
      role: "view",
      name: "Room",
      memberId: "BBBBBBBBBBB",
      memberName: "",
      joined: true,
      ownerKeySaved: true,
      ownerKeyReminderOff: true,
      addedAt: 1,
      lastOpenedAt: 2,
    });
    history.pushState(null, "", `/r/${ROOM}`);
    const root = document.createElement("div");
    document.body.append(root);
    const { startRouter } = await import("./router");
    startRouter(root);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(root.querySelector(".board")).not.toBeNull();
    expect(session.stop).not.toHaveBeenCalled();

    history.pushState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
    vi.doUnmock("./room/session");
  });

  it("/r/<id>/tokens is a page of the room; any other word after the room is not found (P3-FIX-03)", async () => {
    localStorage.clear();
    // No record and no fragment: the room view answers, not "Page not found".
    const root = await boot(`/r/${ROOM}/tokens`);
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link has no key");
    document.body.replaceChildren();
    const slash = await boot(`/r/${ROOM}/tokens/`);
    expect(slash.querySelector(".problem-page h2")?.textContent).toBe("This link has no key");
    document.body.replaceChildren();
    for (const path of [`/r/${ROOM}/other`, `/r/${ROOM}/tokens/more`, `/r/${ROOM}/token`]) {
      const other = await boot(path);
      expect(other.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
      document.body.replaceChildren();
    }
  });

  it("the browser's Back button returns from the API tokens page to the board and the room stays open (P3-FIX-03)", async () => {
    const { makeFakeSession, makeState } = await import("./testutil/fakes");
    const { saveRoom } = await import("./device/rooms");
    const { formatLink } = await import("./crypto/link");
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("no network in this test"))));
    const link = { host: location.origin, roomId: ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
    const session = makeFakeSession(makeState(), "edit");
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    (session as unknown as { link: unknown }).link = link;
    const openMock = vi.fn(async () => session);
    vi.doMock("./room/session", () => ({
      RoomSession: { open: openMock },
      canEdit: (s: { role: string }) => s.role !== "view",
      SessionError: class extends Error {},
    }));
    saveRoom({
      roomId: ROOM,
      host: location.origin,
      link: formatLink(link),
      role: "edit",
      name: "Room",
      memberId: "BBBBBBBBBBB",
      memberName: "Ana",
      joined: true,
      ownerKeySaved: true,
      ownerKeyReminderOff: true,
      addedAt: 1,
      lastOpenedAt: 2,
    });
    history.pushState(null, "", `/r/${ROOM}`);
    const root = document.createElement("div");
    document.body.append(root);
    const { startRouter } = await import("./router");
    startRouter(root);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(root.querySelector(".board")).not.toBeNull();

    // "API tokens" in the Room menu (P2-FIX-39).
    (root.querySelector(".room-menu-button") as HTMLElement).click();
    (document.querySelector(".menu .menu-tokens") as HTMLElement).click();
    expect(location.pathname).toBe(`/r/${ROOM}/tokens`);
    expect(root.querySelector(".tokens-page")).not.toBeNull();

    const back = new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
    history.back();
    await back;
    expect(location.pathname).toBe(`/r/${ROOM}`);
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(false);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(session.stop).not.toHaveBeenCalled();
    vi.doUnmock("./room/session");
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("re-renders on popstate and hashchange", async () => {
    vi.resetModules();
    history.pushState(null, "", "/");
    const root = document.createElement("div");
    document.body.append(root);
    const { startRouter } = await import("./router");
    startRouter(root);
    history.pushState(null, "", "/xyz");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
    history.pushState(null, "", `/r/${ROOM}#k=x`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link is incomplete");
  });
});

describe("the sign-in page of an AI app (P3-08c)", () => {
  const consent = vi.fn((root: HTMLElement, o: { query: string; navigate(path: string): void; leave(url: string): void }) => root.replaceChildren(o.query));
  beforeEach(() => {
    vi.doMock("./views/consent", () => ({ renderConsent: consent }));
    consent.mockClear();
  });
  afterEach(() => {
    vi.doUnmock("./views/consent");
    document.body.replaceChildren();
    history.pushState(null, "", "/");
  });

  it("gets the query as the app wrote it, and leads to the boards of the person", async () => {
    const root = await boot("/oauth/authorize?client_id=kc1_x&state=a%20b+c&state=");
    expect(root.textContent).toBe("client_id=kc1_x&state=a%20b+c&state=");
    consent.mock.calls[0]?.[1].navigate("/my-boards");
    expect(location.pathname).toBe("/my-boards");
  });

  it("without a query it is the same page, and another address below /oauth/ is not", async () => {
    await boot("/oauth/authorize");
    expect(consent.mock.calls.map((c) => c[1].query)).toEqual([""]);
    await boot("/oauth/other");
    expect(consent).toHaveBeenCalledTimes(1);
  });
});

describe("a link with a personal code (P3-21)", () => {
  const CODE = "7K3M9QTXABCD00115678WXYZ12FG";
  // start boots the app with the page /my-boards replaced by one that notes what it gets.
  async function start(path: string): Promise<{ root: HTMLElement; calls: { link: string | null; href: string; requests: number }[]; fetches: ReturnType<typeof vi.fn> }> {
    const calls: { link: string | null; href: string; requests: number }[] = [];
    const fetches = vi.fn(async () => Promise.reject(new TypeError("no network in this test")));
    vi.stubGlobal("fetch", fetches);
    vi.doMock("./views/my-boards", () => ({
      LINK_SEEN: "#",
      renderMyBoards: (root: HTMLElement, o: { link: string | null }) => {
        calls.push({ link: o.link, href: location.href, requests: fetches.mock.calls.length });
        root.replaceChildren(document.createElement("article"));
      },
    }));
    return { root: await boot(path), calls, fetches };
  }
  // go changes the address as a link in the same tab does: Chromium says it twice.
  function go(path: string): void {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }
  const clean = `${location.origin}/my-boards`;

  afterEach(() => {
    vi.doUnmock("./views/my-boards");
    vi.doUnmock("./room/session");
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    localStorage.clear();
    history.pushState(null, "", "/");
  });

  it.each([
    ["/my-boards", null],
    [`/my-boards#c=${CODE}`, CODE],
    [`/my-boards/#c=${CODE}`, CODE],
    [`/my-boards?fbclid=x#c=${CODE}`, CODE],
    ["/my-boards?fbclid=x", null],
    ["/my-boards#c=", ""],
    [`/my-boards#x=${CODE}`, ""],
    [`/my-boards%23c=${CODE}`, "#"], // this code went to the server
    [`/my-boards/%2523c%253D${CODE}`, "#"],
    [`/my-boards?fbclid=x%23c=${CODE}`, "#"],
    ["/my-boards%23", ""],
    [`/MY-BOARDS#c=${CODE}`, ""],
  ])("%s: the address is clean before the page is built and before any request", async (path, link) => {
    const length = history.length;
    const { calls } = await start(path);
    expect(calls).toEqual([{ link, href: clean, requests: 0 }]);
    expect(location.href).toBe(clean);
    expect(history.length).toBe(length + 1); // the entry of boot, and none of the router
  });

  it("other addresses keep their part after #", async () => {
    const { calls } = await start("/#c=x");
    expect([location.hash, calls]).toEqual(["#c=x", []]);
  });

  it("without HTTPS the code leaves the address too, also a second one", async () => {
    vi.stubGlobal("crypto", { getRandomValues: () => new Uint8Array() });
    const { root, calls } = await start(`/my-boards#c=${CODE}`);
    expect([location.href, root.querySelector(".problem-page h2")?.textContent]).toEqual([clean, "Kanished needs HTTPS"]);
    go(`/my-boards#c=${CODE}`);
    expect([location.href, calls]).toEqual([clean, []]);
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Kanished needs HTTPS");
  });

  it("a link opened while the page is open is taken once, and its question stays", async () => {
    const { root, calls } = await start("/my-boards");
    go(`/my-boards#c=${CODE}`);
    expect(calls.map((c) => c.link)).toEqual([null, CODE]);
    expect(location.href).toBe(clean);
    const question = root.firstElementChild;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(root.firstElementChild).toBe(question);
    // Only the second event: some browser may leave the first one out.
    history.pushState(null, "", `/my-boards#c=${CODE}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(calls.map((c) => c.link)).toEqual([null, CODE, CODE]);
  });

  it("a link whose code went to the server says that a new code is needed", async () => {
    const root = await boot(`/my-boards%23c=${CODE}`);
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link was changed on its way");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("The server may have seen your code. On your other device open “Your code”, then “Make a new code”. Enter the new code here.");
    expect([location.href, root.textContent?.includes(CODE)]).toEqual([clean, false]);
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Enter my code", "Back to start"]);
  });

  it("a broken link says so, and offers to enter the code", async () => {
    const root = await boot(`/my-boards#x=${CODE}`);
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link is incomplete");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Scan it again, or enter the code.");
    expect(root.textContent).not.toContain(CODE);
    const buttons = [...root.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Enter my code", "Back to start"]);
    buttons[0]?.click();
    const input = root.querySelector<HTMLInputElement>(".code-input");
    expect([input?.value, document.activeElement === input]).toEqual(["", true]);
  });

  it("a dialog closes with its page, and stays from the board to the API tokens and back", async () => {
    const { makeFakeSession, makeState } = await import("./testutil/fakes");
    const { formatLink } = await import("./crypto/link");
    const link = { host: location.origin, roomId: ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
    const session = makeFakeSession(makeState(), "edit");
    session.state.members["BBBBBBBBBBB"] = { name: "Ana", kind: "human" };
    (session as unknown as { link: unknown }).link = link;
    vi.doMock("./room/session", () => ({
      RoomSession: { open: async () => session },
      canEdit: (s: { role: string }) => s.role !== "view",
      SessionError: class extends Error {},
    }));
    const { saveRoom } = await import("./device/rooms");
    saveRoom({
      roomId: ROOM, host: location.origin, link: formatLink(link), role: "edit", name: "Room", memberId: "BBBBBBBBBBB", memberName: "Ana",
      joined: true, ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 2,
    });
    const { root } = await start("/my-boards");
    const { confirmDialog } = await import("./ui/dialog");
    const ask = (): Promise<boolean> => confirmDialog({ title: "Sure?", message: "m", confirmLabel: "Yes" });
    const open = (): number => document.querySelectorAll("[role=dialog]").length;

    const first = ask();
    go("/");
    await expect(first).resolves.toBe(false);
    const second = ask();
    go(`/r/${ROOM}`);
    await expect(second).resolves.toBe(false);
    await vi.waitFor(() => expect(root.querySelector(".board")).not.toBeNull());

    const third = ask();
    go(`/r/${ROOM}/tokens`);
    expect([root.querySelector(".tokens-page") !== null, open()]).toEqual([true, 1]);
    go(`/r/${ROOM}`);
    expect([root.querySelector(".tokens-page"), open()]).toEqual([null, 1]);
    go("/my-boards");
    await expect(third).resolves.toBe(false);
    expect(open()).toBe(0);
  });
});
