import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(page?.querySelector("p")?.textContent).toBe("Open this room with its whole link, including the part after #.");
    expect(page?.querySelector("button")?.textContent).toBe("Back to start");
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
