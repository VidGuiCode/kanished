import { afterEach, describe, expect, it } from "vitest";
import { historyAddress, memoryAddress, pageOfPath, roomPath } from "./page-address";
import type { RoomPage } from "./page-address";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";
const FRAG = "#k=key-part&t=secret-part";

// popped resolves when the browser reported the next step in its history.
function popped(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
}

afterEach(() => {
  history.replaceState(null, "", "/");
});

describe("pageOfPath / roomPath", () => {
  it("only /r/<roomId>/tokens is the tokens page", () => {
    expect(pageOfPath(`/r/${ROOM}/tokens`)).toBe("tokens");
    expect(pageOfPath(`/r/${ROOM}/tokens/`)).toBe("tokens");
    expect(pageOfPath(`/r/${ROOM}`)).toBe("board");
    expect(pageOfPath(`/r/${ROOM}/`)).toBe("board");
    expect(pageOfPath("/")).toBe("board");
    expect(pageOfPath("/tokens")).toBe("board");
    expect(pageOfPath(`/r/${ROOM}/tokens/more`)).toBe("board");
    expect(pageOfPath(`/r/${ROOM}/token`)).toBe("board");
    expect(pageOfPath("/r/short/tokens")).toBe("board"); // a room id has 22 characters
    expect(pageOfPath(`/x/r/${ROOM}/tokens`)).toBe("board");
  });

  it("roomPath names the board and the tokens page of a room", () => {
    expect(roomPath(ROOM, "board")).toBe("/r/AAAAAAAAAAAAAAAAAAAAAA");
    expect(roomPath(ROOM, "tokens")).toBe("/r/AAAAAAAAAAAAAAAAAAAAAA/tokens");
    expect(pageOfPath(roomPath(ROOM, "tokens"))).toBe("tokens");
    expect(pageOfPath(roomPath(ROOM, "board"))).toBe("board");
  });
});

describe("memoryAddress", () => {
  it("starts on the board, or on the page it is given", () => {
    expect(memoryAddress().current()).toBe("board");
    expect(memoryAddress("tokens").current()).toBe("tokens");
  });

  it("show changes the page and tells every listener; a removed listener hears nothing more", () => {
    const address = memoryAddress();
    const a: RoomPage[] = [];
    const b: RoomPage[] = [];
    const stopA = address.onChange((p) => a.push(p));
    address.onChange((p) => b.push(p));
    address.show("tokens");
    expect(address.current()).toBe("tokens");
    stopA();
    address.show("board");
    expect(address.current()).toBe("board");
    expect(a).toEqual(["tokens"]);
    expect(b).toEqual(["tokens", "board"]);
  });

  it("a listener that changes the page again is followed", () => {
    const address = memoryAddress();
    const seen: RoomPage[] = [];
    address.onChange((p) => {
      seen.push(p);
      if (p === "tokens") address.show("board"); // a view link has no tokens page
    });
    address.show("tokens");
    expect(address.current()).toBe("board");
    expect(seen).toEqual(["tokens", "board"]);
  });
});

describe("historyAddress", () => {
  it("reads the page from the address bar", () => {
    history.replaceState(null, "", `/r/${ROOM}`);
    const address = historyAddress(ROOM);
    expect(address.current()).toBe("board");
    history.replaceState(null, "", `/r/${ROOM}/tokens`);
    expect(address.current()).toBe("tokens");
  });

  it("show(tokens) adds one history entry, marks it and keeps the part after # where it is", () => {
    history.replaceState(null, "", `/r/${ROOM}${FRAG}`);
    const address = historyAddress(ROOM);
    const seen: RoomPage[] = [];
    address.onChange((p) => seen.push(p));
    const before = history.length;
    address.show("tokens");
    expect(location.pathname).toBe(`/r/${ROOM}/tokens`);
    expect(location.hash).toBe(FRAG);
    expect(location.search).toBe(""); // the key never moves into the part a server sees
    expect(history.length).toBe(before + 1);
    expect(history.state).toEqual({ kanishedPage: "tokens" });
    expect(seen).toEqual(["tokens"]);
  });

  it("show(board) from an entry it added goes one step back and waits for the browser", async () => {
    history.replaceState({ own: 1 }, "", `/r/${ROOM}${FRAG}`);
    const address = historyAddress(ROOM);
    const seen: RoomPage[] = [];
    address.onChange((p) => seen.push(p));
    address.show("tokens");
    const before = history.length;
    const step = popped();
    address.show("board");
    await step;
    expect(location.pathname).toBe(`/r/${ROOM}`);
    expect(location.hash).toBe(FRAG);
    expect(history.state).toEqual({ own: 1 }); // the board's own entry, not a new one
    expect(history.length).toBe(before);
    // The address tells nobody by itself: the room view calls changed() when the router rendered.
    expect(seen).toEqual(["tokens"]);
    address.changed();
    expect(seen).toEqual(["tokens", "board"]);
  });

  it("show(board) on a tokens page opened by its address replaces the entry: no step back out of the room", () => {
    history.pushState(null, "", "/"); // the entry before: the start page
    history.pushState(null, "", `/r/${ROOM}/tokens${FRAG}`);
    const address = historyAddress(ROOM);
    const seen: RoomPage[] = [];
    address.onChange((p) => seen.push(p));
    const before = history.length;
    address.show("board");
    expect(location.pathname).toBe(`/r/${ROOM}`);
    expect(location.hash).toBe(FRAG);
    expect(history.length).toBe(before);
    expect(history.state).toBeNull();
    expect(seen).toEqual(["board"]);
  });

  it("a state of another kind is not the mark", () => {
    for (const state of [{ kanishedPage: "board" }, "tokens", 7, { other: "tokens" }]) {
      history.replaceState(state, "", `/r/${ROOM}/tokens`);
      const address = historyAddress(ROOM);
      const before = history.length;
      address.show("board");
      expect(location.pathname).toBe(`/r/${ROOM}`); // replaced at once, no step back
      expect(history.length).toBe(before);
    }
  });

  it("show of the page that is shown already changes no address and tells the listeners", () => {
    history.replaceState(null, "", `/r/${ROOM}/tokens`);
    const address = historyAddress(ROOM);
    const seen: RoomPage[] = [];
    address.onChange((p) => seen.push(p));
    const before = history.length;
    address.show("tokens");
    expect(history.length).toBe(before);
    expect(location.pathname).toBe(`/r/${ROOM}/tokens`);
    expect(seen).toEqual(["tokens"]);
  });

  it("changed tells the page of the address; a removed listener hears nothing more", () => {
    history.replaceState(null, "", `/r/${ROOM}`);
    const address = historyAddress(ROOM);
    const seen: RoomPage[] = [];
    const stop = address.onChange((p) => seen.push(p));
    history.replaceState(null, "", `/r/${ROOM}/tokens`); // the browser moved
    address.changed();
    expect(seen).toEqual(["tokens"]);
    stop();
    address.changed();
    expect(seen).toEqual(["tokens"]);
  });
});
