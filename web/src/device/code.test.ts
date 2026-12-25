// What this browser keeps of the personal code, and how device/rooms.ts notes a change of a room in it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64u } from "../crypto/b64u";
import { formatLink } from "../crypto/link";
import { formatMyBoards } from "../crypto/my-boards";
import type { MyBoard, MyBoards } from "../crypto/my-boards";
import { CHANGED, changeCode, forgetCode, readCode, staysHere, useOf } from "./code";
import type { CodeStore } from "./code";
import { applyTodo, EMPTY, missing, settleRooms } from "./code-rules";
import { changeRooms, getRoom, listRooms, removeRoom, saveRoom, updateRoom } from "./rooms";
import type { DeviceRole, DeviceRoom } from "./rooms";

const KEY = "kanished.code.v1";
const ROOMS = "kanished.rooms.v1";
const A = "AAAAAAAAAAAAAAAAAAAAAA";
const B = "AQIDBAUGBwgJCgsMDQ4PEA";
const ME = "BBBBBBBBBBB";
const fill = (i: number): Uint8Array => new Uint8Array(32).fill(i);
const secret = (i: number): string => b64u(fill(i));
const K = secret(7);
const link = (roomId: string, i: number, host = location.origin): string => formatLink({ host, roomId, key: fill(7), secret: fill(i) });

function room(over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId: A, host: location.origin, link: link(A, 1), role: "edit", name: "Alpha", memberId: ME, memberName: "Ana", joined: true,
    ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1, ...over,
  };
}
const board = (l: MyBoard["l"], over: Partial<MyBoard> = {}): MyBoard => ({ r: A, k: K, l, ...over });
const boards = (...all: MyBoard[]): MyBoards => ({ ...EMPTY, boards: all });

// use stores a code in this browser with a copy of the list.
function use(list: MyBoards = EMPTY, more: Partial<CodeStore> = {}): void {
  localStorage.removeItem(KEY);
  changeCode((s) => Object.assign(s, { code: "x", saved: true, list }, more));
}
const todo = (): MyBoards => readCode()?.todo ?? EMPTY;

// failWrites makes this browser refuse to write one key, as a full storage does.
function failWrites(key: string): void {
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, value: string) {
    if (k === key) throw new DOMException("full", "QuotaExceededError");
    set.call(this, k, value);
  });
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the store of the code", () => {
  it("is empty until something is stored, and empty again after forgetCode", () => {
    expect([readCode(), useOf(readCode()), staysHere(A)]).toEqual([null, "off", false]);
    changeCode((s) => (s.next = "y"));
    expect(readCode()).toEqual({ v: 1, id: expect.stringMatching(/^[\w-]{11}$/), saved: false, next: "y", list: EMPTY, todo: EMPTY, only: [] });
    const list = readCode()?.id;
    changeCode((s) => (s.only = [A]));
    expect(readCode()?.id).toBe(list);
    expect([staysHere(A), staysHere(B)]).toEqual([true, false]);
    forgetCode();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("says how the code is used", () => {
    const base = { v: 1, id: "l", saved: false, list: EMPTY, todo: EMPTY, only: [] } satisfies CodeStore;
    expect(useOf(base)).toBe("off");
    expect(useOf({ ...base, refused: "forbidden" })).toBe("off");
    expect(useOf({ ...base, next: "y" })).toBe("pending");
    expect(useOf({ ...base, code: "x", next: "y" })).toBe("on");
    expect(useOf({ ...base, ended: true })).toBe("ended");
    expect(useOf({ ...base, ended: true, next: "y" })).toBe("pending");
  });

  it("keeps the fields it does not know and reads what is damaged as nothing", () => {
    use();
    localStorage.setItem(KEY, JSON.stringify({ ...readCode(), extra: 1 }));
    changeCode((s) => (s.saved = false));
    expect(readCode()).toMatchObject({ extra: 1, saved: false });
    for (const text of ["{", "[]", "5", "null", ""]) {
      localStorage.setItem(KEY, text);
      expect(readCode()).toBeNull();
    }
  });

  it("never writes over what a newer version stored, and the boards go on", async () => {
    use();
    const good = readCode() as CodeStore;
    const bad: object[] = [
      { v: 2 }, { id: undefined }, { id: 5 }, { list: {} }, { list: { v: 2, boards: [], gone: [], ai: [] } }, { todo: undefined }, { only: [5] }, { only: undefined },
      { saved: undefined }, { code: 5 }, { next: 5 }, { nextAt: "5" }, { ended: false }, { refused: 5 },
    ];
    for (const change of bad) {
      const text = JSON.stringify({ ...good, ...change });
      localStorage.setItem(KEY, text);
      expect(readCode, text).toThrow("list_newer");
      expect(() => changeCode(() => {})).toThrow("list_newer");
      expect(() => staysHere(A)).toThrow("list_newer");
      expect([await saveRoom(room()), await updateRoom(A, { name: "Beta" }), getRoom(A)?.name, await removeRoom(A), listRooms()]).toEqual([true, true, "Beta", true, []]);
      expect(localStorage.getItem(KEY)).toBe(text);
    }
  });

  it("says when storage is blocked or full", () => {
    use();
    failWrites(KEY);
    expect(() => changeCode(() => {})).toThrow("code_storage");
    vi.stubGlobal("localStorage", undefined);
    expect(readCode).toThrow("code_storage");
    expect(forgetCode).toThrow("code_storage");
    expect(() => changeCode(() => {})).toThrow("code_storage");
  });
});

describe("a change of a room", () => {
  const listed = boards(board({ edit: [50, secret(1)] }, { m: [51, ME, "Ana"], n: [52, "Alpha"] }));

  it("a new board is noted with its link, member and name", async () => {
    use();
    await saveRoom(room({ role: "owner", joined: false, memberName: "", name: "" }));
    expect(todo()).toEqual(boards(board({ owner: [0, secret(1)] })));
    await updateRoom(A, { joined: true, memberName: "Ana" });
    await updateRoom(A, { name: " Alpha " });
    expect(todo()).toEqual(boards(board({ owner: [0, secret(1)] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] })));
  });

  it("only what the person changed is noted", async () => {
    use(listed);
    await saveRoom(room({ name: "Beta" }));
    localStorage.setItem(KEY, JSON.stringify({ ...readCode(), todo: EMPTY }));
    const before = localStorage.getItem(KEY);
    expect(await updateRoom(A, { lastOpenedAt: 9, ownerKeySaved: true, name: "Beta", joined: true })).toBe(true);
    expect(await saveRoom(room({ name: "Beta" }))).toBe(true);
    expect(localStorage.getItem(KEY)).toBe(before);
    await updateRoom(A, { lastOpenedAt: 10 }, true); // opened by a link; the rest is for a list that has none
    expect(todo()).toEqual(boards(board({ edit: [50, secret(1)] }, { m: [0, ME, "Ana"], n: [0, "Beta"] })));
    await updateRoom(A, { name: "Gamma" });
    expect(todo()).toEqual(boards(board({ edit: [50, secret(1)] }, { m: [0, ME, "Ana"], n: [52, "Gamma"] })));
  });

  it("a better link is noted, a lower one empties the refused one, an owner link never", async () => {
    use(listed);
    await saveRoom(room());
    await updateRoom(A, { link: link(A, 2), role: "owner" });
    expect(todo().boards[0]?.l).toEqual({ edit: [50, secret(1)], owner: [0, secret(2)] });
    use(listed);
    await updateRoom(A, { link: link(A, 1), role: "edit" }); // from the owner link: nothing says it was refused
    expect(todo().boards[0]?.l).toEqual({ edit: [50, secret(1)] });
    use(listed);
    await updateRoom(A, { link: link(A, 3), role: "view" });
    expect(todo().boards[0]?.l).toEqual({ edit: [50, ""], view: [0, secret(3)] });
  });

  it("removing a board notes the time that was known, and opening it again takes that back", async () => {
    use(listed);
    await saveRoom(room());
    await removeRoom(A);
    expect(todo()).toEqual({ ...EMPTY, gone: [{ r: A, at: 52 }] });
    expect(await removeRoom(A)).toBe(true);
    expect(todo().gone).toHaveLength(1);
    await saveRoom(room());
    expect(todo()).toEqual(boards(board({ edit: [50, secret(1)] }, { m: [51, ME, "Ana"], n: [52, "Alpha"] })));
  });

  it("is noted with every kind of code, but not without one or for another server", async () => {
    await saveRoom(room());
    expect(localStorage.getItem(KEY)).toBeNull();
    for (const s of [{ code: undefined }, { code: undefined, refused: "forbidden" }]) {
      use(listed, s);
      await updateRoom(A, { name: "Beta" });
      await updateRoom(A, { name: "Alpha" });
      expect(todo()).toEqual(EMPTY);
    }
    for (const s of [{ code: undefined, next: "y" }, { code: undefined, ended: true as const }]) {
      use(listed, s);
      await updateRoom(A, { name: "Beta" });
      expect(todo().boards).toHaveLength(1);
      await updateRoom(A, { name: "Alpha" });
    }
    use();
    const host = "https://other.example";
    await saveRoom(room({ roomId: B, host, link: link(B, 1, host) }));
    await removeRoom(B);
    expect(todo()).toEqual(EMPTY);
  });

  it("long, untrimmed and broken names are noted in a form the list may hold", async () => {
    use();
    await saveRoom(room({ name: ` ${"Ü".repeat(130)} `, memberName: `Zoë ${"\u{1f600}".repeat(60)}\ud83d` }));
    const [noted] = todo().boards;
    expect(noted?.n).toEqual([0, "Ü".repeat(100)]);
    expect(noted?.m).toEqual([0, ME, `Zoë ${"\u{1f600}".repeat(36)}`]);
    expect(() => formatMyBoards(todo())).not.toThrow();
  });

  it("tells the page after the room is written, and only when something was noted", async () => {
    use();
    const seen: number[] = [];
    const listen = (): void => void seen.push(listRooms().length);
    window.addEventListener(CHANGED, listen);
    await saveRoom(room());
    await updateRoom(A, { lastOpenedAt: 5 });
    await Promise.resolve();
    expect(seen).toEqual([1]);
    window.removeEventListener(CHANGED, listen);
  });

  it("does not happen when it cannot be noted and the list would never get it", async () => {
    use(listed);
    await saveRoom(room());
    const before = localStorage.getItem(ROOMS);
    failWrites(KEY);
    const lower = await updateRoom(A, { link: link(A, 3), role: "view" });
    expect([await updateRoom(A, { name: "Beta" }), await updateRoom(A, { link: link(A, 2) }), lower, await removeRoom(A)]).toEqual([false, false, false, false]);
    expect(localStorage.getItem(ROOMS)).toBe(before);
    expect(await updateRoom(A, { lastOpenedAt: 7 })).toBe(true); // nothing to note
  });

  it("a new board and a better link are saved also when they cannot be noted: the next sync finds them", async () => {
    use(listed);
    await saveRoom(room());
    changeCode((s) => (s.todo = EMPTY));
    failWrites(KEY);
    expect([await saveRoom(room({ roomId: B, link: link(B, 1) })), await updateRoom(A, { link: link(A, 2), role: "owner" }, true)]).toEqual([true, true]);
    expect([getRoom(B)?.link, getRoom(A)?.role]).toEqual([link(B, 1), "owner"]);
    expect(missing(listed, listRooms(), readCode() as CodeStore).map((b) => [b.r, b.l]).sort()).toEqual([
      [A, { owner: [0, secret(2)] }],
      [B, { edit: [0, secret(1)] }],
    ]);
  });

  it("a board whose removal still waits is not saved without its note, or the removal would take it away", async () => {
    use(listed);
    await saveRoom(room());
    await removeRoom(A);
    failWrites(KEY);
    expect([await saveRoom(room()), getRoom(A)]).toEqual([false, null]);
  });

  it("a board or a better link that the next sync would not send is not saved without its note", async () => {
    const view = { link: link(A, 3), role: "view" as const };
    const change = async (s: Partial<CodeStore>, before: DeviceRoom[]): Promise<boolean> => {
      vi.restoreAllMocks();
      use(listed, s);
      changeRooms(() => before);
      failWrites(KEY);
      return before.length === 0 ? await saveRoom(room()) : await updateRoom(A, { link: link(A, 1), role: "edit" }, true);
    };
    const lower = board({ view: [5, secret(3)] });
    expect(await change({ list: boards(lower) }, [room(view)])).toBe(true);
    // The join link of the list was emptied, a new name waits, or the board was removed or stays here.
    expect(await change({ list: boards({ ...lower, l: { ...lower.l, edit: [6, ""] } }) }, [room(view)])).toBe(false);
    expect(await change({ list: boards(lower), todo: boards(board({}, { n: [0, "Beta"] })) }, [room(view)])).toBe(false);
    expect(await change({ list: { ...EMPTY, gone: [{ r: A, at: 9 }] } }, [])).toBe(false);
    expect(await change({ list: EMPTY, only: [A] }, [])).toBe(false);
  });

  it("is not noted when the room cannot be written", async () => {
    use(listed);
    await saveRoom(room());
    const before = localStorage.getItem(KEY);
    failWrites(ROOMS);
    expect([await saveRoom(room({ roomId: B, link: link(B, 1) })), await updateRoom(A, { name: "Beta" }), await removeRoom(A)]).toEqual([false, false, false]);
    expect(localStorage.getItem(KEY)).toBe(before);
  });
});

describe("a board that stays on this device", () => {
  it("is never noted, and does not come back from the list when it is removed", async () => {
    const listed = boards(board({ edit: [50, secret(1)] }));
    use(listed, { only: [A] });
    changeRooms(() => [room()]);
    for (const patch of [{ name: "Beta" }, { link: link(A, 2), role: "owner" as DeviceRole }]) await updateRoom(A, patch, true);
    await removeRoom(A);
    expect(readCode()).toMatchObject({ todo: EMPTY, only: [A] });
    const s = readCode() as CodeStore;
    expect(applyTodo(listed, s.todo, () => undefined, 99).list).toEqual(listed);
    expect(settleRooms(s, listRooms(), listed, s.todo, [], [])).toMatchObject({ rooms: [], store: { only: [A] } });
    // Opened by a link again, it is a board of the list like any other.
    await saveRoom(room());
    expect(readCode()).toMatchObject({ only: [], todo: { boards: [{ r: A, l: { edit: [50, secret(1)] } }] } });
  });
});
