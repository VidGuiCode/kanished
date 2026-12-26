// The rules between the rooms of a device and the person's list (PROTOCOL.md §9.5): each one by example,
// and three devices that change their boards at random, with wrong clocks and lost answers.
import { describe, expect, it } from "vitest";
import { b64u } from "../crypto/b64u";
import { formatLink } from "../crypto/link";
import { formatMyBoards, parseMyBoards } from "../crypto/my-boards";
import type { MyAi, MyBoard, MyBoards } from "../crypto/my-boards";
import type { CodeStore } from "./code";
import {
  afterLost,
  applyTodo,
  compareForCode,
  doubts,
  EMPTY,
  joinAi,
  joinCopy,
  knownAt,
  linkInUse,
  missing,
  noteInto,
  ownDoubts,
  ROLES,
  sendingOf,
  settleRooms,
  stamp,
} from "./code-rules";
import type { Works } from "./code-rules";
import { mergeMyBoards } from "./merge";
import type { DeviceRole, DeviceRoom } from "./rooms";

const MAX = Number.MAX_SAFE_INTEGER;
const NOW = 1000;
const bytes = (i: number, length = 32): Uint8Array => {
  const out = new Uint8Array(length).fill(1);
  out[0] = i & 255;
  out[1] = i >> 8;
  return out;
};
const id = (i: number): string => b64u(bytes(i, 16));
const secret = (i: number): string => b64u(bytes(i));
const [R, S, T] = [id(1), id(2), id(3)] as [string, string, string];
const K = secret(100);
const [OLD, NEW, MINE] = [secret(1), secret(2), secret(3)] as [string, string, string];
const ME = "MMMMMMMMMMM";
const OTHER = "OOOOOOOOOOO";

const list = (over: Partial<MyBoards> = {}): MyBoards => ({ ...EMPTY, ...over });
const board = (l: MyBoard["l"], over: Partial<MyBoard> = {}): MyBoard => ({ r: R, k: K, l, ...over });
const store = (over: Partial<CodeStore> = {}): CodeStore => ({ v: 1, id: "l", saved: true, code: "x", list: EMPTY, todo: EMPTY, only: [], ...over });

function room(over: Partial<DeviceRoom> & { secret?: string; key?: number } = {}): DeviceRoom {
  const { secret: s = MINE, key = 100, ...rest } = over;
  const { roomId = R, host = location.origin } = rest;
  const n = [OLD, NEW, MINE].indexOf(s) + 1;
  return {
    roomId, host, link: formatLink({ host, roomId, key: bytes(key), secret: bytes(n) }), role: "edit", name: "Alpha",
    memberId: ME, memberName: "Ana", joined: true, ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
    ...rest,
  };
}

const FILL = { m: [0, ME, "Ana"], n: [0, "Alpha"] } satisfies Partial<MyBoard>; // what comes with a link
const never = (): undefined => undefined;
const change = (b: MyBoard): MyBoards => list({ boards: [b] });

describe("reading a list", () => {
  it("the link in use is the one of the highest role that is not empty", () => {
    expect(linkInUse(undefined)).toBeNull();
    expect(linkInUse(board({}, { n: [5, "x"] }))).toBeNull();
    expect(linkInUse(board({ view: [9, OLD], edit: [1, NEW] }))).toEqual({ role: "edit", at: 1, secret: NEW });
    expect(linkInUse(board({ view: [1, OLD], edit: [9, ""], owner: [9, ""] }))).toEqual({ role: "view", at: 1, secret: OLD });
    expect(linkInUse(board({ edit: [9, ""] }))).toBeNull();
  });

  it("a new time is later than every known one, and never above 2^53 - 1", () => {
    const l = list({ boards: [board({ edit: [5, OLD] }, { m: [8, ME, "Ana"], n: [7, "x"] })], gone: [{ r: R, at: 4 }, { r: S, at: 2000 }] });
    expect([knownAt(l, R), knownAt(l, S), knownAt(l, T)]).toEqual([8, 2000, 0]);
    expect([stamp(l, R, NOW), stamp(l, S, NOW), stamp(l, T, NOW)]).toEqual([1000, 2001, 1000]);
    expect(stamp(list({ gone: [{ r: R, at: MAX }] }), R, NOW)).toBe(MAX);
  });
});

describe("applyTodo", () => {
  const cases: [string, MyBoards, MyBoards, MyBoards][] = [
    ["a new board", EMPTY, change(board({ owner: [0, MINE] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] })),
      list({ boards: [board({ owner: [NOW, MINE] }, { m: [NOW, ME, "Ana"], n: [NOW, "Alpha"] })] })],
    ["a board that was removed before is opened again", list({ gone: [{ r: R, at: 2000 }] }), change(board({ edit: [2000, MINE] })),
      list({ boards: [board({ edit: [2001, MINE] })], gone: [{ r: R, at: 2000 }] })],
    ["another link that this device knew", list({ boards: [board({ edit: [50, OLD] })] }), change(board({ edit: [50, MINE] })),
      list({ boards: [board({ edit: [NOW, MINE] })] })],
    ["a refused link this device knew", list({ boards: [board({ edit: [50, OLD], view: [40, NEW] })] }), change(board({ edit: [50, ""] })),
      list({ boards: [board({ view: [40, NEW], edit: [NOW, ""] })] })],
    ["a refused link gives way to a newer one", list({ boards: [board({ edit: [51, NEW] })] }), change(board({ edit: [50, ""] })),
      list({ boards: [board({ edit: [51, NEW] })] })],
    ["a refused link that is empty already", list({ boards: [board({ edit: [40, ""], view: [40, NEW] })] }), change(board({ edit: [50, ""] })),
      list({ boards: [board({ view: [40, NEW], edit: [40, ""] })] })],
    ["the same link gets a new time", list({ boards: [board({ edit: [50, MINE] })] }), change(board({ edit: [50, MINE] })),
      list({ boards: [board({ edit: [NOW, MINE] })] })],
    ["a board with another room key is not touched", list({ boards: [board({ edit: [50, OLD] }, { k: secret(9) })] }), change(board({ edit: [50, MINE] })),
      list({ boards: [board({ edit: [50, OLD] }, { k: secret(9) })] })],
    ["a new name", list({ boards: [board({ edit: [50, OLD] }, { n: [60, "Alpha"] })] }), change(board({}, { n: [60, "Beta"] })),
      list({ boards: [board({ edit: [50, OLD] }, { n: [NOW, "Beta"] })] })],
    ["a new name gives way to a newer one", list({ boards: [board({ edit: [50, OLD] }, { n: [61, "Gamma"] })] }), change(board({}, { n: [60, "Beta"] })),
      list({ boards: [board({ edit: [50, OLD] }, { n: [61, "Gamma"] })] })],
    ["a name never brings back a removed board", list({ gone: [{ r: R, at: 60 }] }), change(board({}, { n: [60, "Beta"] })),
      list({ gone: [{ r: R, at: 60 }] })],
    ["the first member", list({ boards: [board({ edit: [50, OLD] })] }), change(board({}, { m: [0, ME, "Ana"] })),
      list({ boards: [board({ edit: [50, OLD] }, { m: [NOW, ME, "Ana"] })] })],
    ["another name of the same member", list({ boards: [board({ edit: [50, OLD] }, { m: [60, ME, "Ana"] })] }), change(board({}, { m: [60, ME, "Eva"] })),
      list({ boards: [board({ edit: [50, OLD] }, { m: [NOW, ME, "Eva"] })] })],
    ["another member never replaces the one of the list", list({ boards: [board({ edit: [50, OLD] }, { m: [60, OTHER, "Ana"] })] }), change(board({}, { m: [60, ME, "Eva"] })),
      list({ boards: [board({ edit: [50, OLD] }, { m: [60, OTHER, "Ana"] })] })],
    ["a removal", list({ boards: [board({ edit: [50, OLD] }, { n: [70, "x"] })] }), list({ gone: [{ r: R, at: 70 }] }),
      list({ gone: [{ r: R, at: NOW }] })],
    ["a removal of a board that is not there", list({ boards: [board({ edit: [80, ""] })] }), list({ gone: [{ r: R, at: 70 }, { r: S, at: 0 }] }),
      list({ boards: [board({ edit: [80, ""] })] })],
    ["a removal gives way to a link this device did not know", list({ boards: [board({ view: [50, OLD], edit: [71, NEW] })] }), list({ gone: [{ r: R, at: 70 }] }),
      list({ boards: [board({ view: [50, OLD], edit: [71, NEW] })] })],
    ["times at the limit: the removal stays, and nothing is written twice", list({ gone: [{ r: R, at: MAX }] }), change(board({ edit: [MAX, MINE] })),
      list({ gone: [{ r: R, at: MAX }] })],
    ["times at the limit: a removal", list({ boards: [board({ edit: [MAX, OLD] })] }), list({ gone: [{ r: R, at: MAX }] }),
      list({ gone: [{ r: R, at: MAX }] })],
  ];

  it.each(cases)("%s", (_, before, todo, after) => {
    const old = JSON.stringify([before, todo]);
    expect(applyTodo(before, todo, never, NOW)).toEqual({ list: after, left: [] });
    expect(JSON.stringify([before, todo])).toBe(old);
    // The same order of fields and entries as in a merged list, so that equal lists have equal texts.
    const got = applyTodo(before, todo, never, NOW).list;
    expect(JSON.stringify(got)).toBe(JSON.stringify(mergeMyBoards(got, got)));
  });

  it("asks which link works when the list has a newer one", () => {
    const before = list({ boards: [board({ edit: [60, NEW] }), board({ edit: [5, OLD] }, { r: S })] });
    const todo = list({ boards: [board({ edit: [50, MINE] }, { n: [0, "Alpha"] }), board({}, { r: S, n: [0, "Beta"] })] });
    expect(doubts(before, todo)).toEqual([{ roomId: R, secret: MINE }]);
    const beta = board({ edit: [5, OLD] }, { r: S, n: [NOW, "Beta"] });
    const answer = (works: boolean | undefined) => applyTodo(before, todo, (r, s) => (r === R && s === MINE ? works : undefined), NOW);
    expect(answer(true)).toEqual({ list: list({ boards: [board({ edit: [NOW, MINE] }, { n: [NOW, "Alpha"] }), beta] }), left: [] });
    expect(answer(false)).toEqual({ list: list({ boards: [board({ edit: [60, NEW] }, { n: [NOW, "Alpha"] }), beta] }), left: [] });
    // Nobody knows: this board waits as it is, the others do not.
    expect(answer(undefined)).toEqual({ list: list({ boards: [board({ edit: [60, NEW] }), beta] }), left: [R] });
  });

  it("has no doubt about the same link, a known one, a refused one or another room key", () => {
    const at = (now: MyBoard["l"], mine: MyBoard["l"], k = K) => doubts(change(board(now)), change(board(mine, { k })));
    expect(at({ edit: [60, MINE] }, { edit: [50, MINE] })).toEqual([]);
    expect(at({ edit: [50, NEW] }, { edit: [50, MINE] })).toEqual([]);
    expect(at({ edit: [60, NEW] }, { edit: [50, ""] })).toEqual([]);
    expect(at({ view: [60, NEW] }, { edit: [50, MINE] })).toEqual([]);
    expect(at({ edit: [60, NEW] }, { edit: [50, MINE] }, secret(9))).toEqual([]);
    expect(at({ edit: [60, ""] }, { edit: [50, MINE] })).toEqual([{ roomId: R, secret: MINE }]);
    expect(doubts(EMPTY, change(board({ edit: [50, MINE] })))).toEqual([]);
  });

  it("keeps fields that this app does not know", () => {
    const before = list({ boards: [board({ edit: [50, OLD] }, { colour: "red" })], gone: [{ r: S, at: 5, why: "x" }], extra: 1 });
    expect(applyTodo(before, change(board({ edit: [50, MINE] })), never, NOW).list).toEqual({
      ...before, boards: [board({ edit: [NOW, MINE] }, { colour: "red" })],
    });
    expect(applyTodo(list({ boards: [board({ edit: [5, OLD] }, { r: S })], gone: before.gone }), list({ gone: [{ r: S, at: 5 }] }), never, NOW).list)
      .toEqual(list({ gone: [{ r: S, at: NOW, why: "x" }] }));
  });

  it("a board that was opened later elsewhere survives a removal with a fast clock", () => {
    const start = list({ boards: [board({ edit: [50, OLD] })] });
    const year = 365 * 86_400_000;
    // Another device opened it again and wrote first, with a slow clock.
    const opened = applyTodo(start, change(board({ edit: [50, OLD] })), never, 10).list;
    expect(opened.boards).toEqual([board({ edit: [51, OLD] })]);
    expect(applyTodo(opened, list({ gone: [{ r: R, at: 50 }] }), never, year).list).toEqual(opened);
    // The other order: the removal comes first.
    const removed = applyTodo(start, list({ gone: [{ r: R, at: 50 }] }), never, year).list;
    expect(removed).toEqual(list({ gone: [{ r: R, at: year }] }));
    expect(applyTodo(removed, change(board({ edit: [50, OLD] })), never, 10).list.boards).toEqual([board({ edit: [year + 1, OLD] })]);
  });

  it("a new name on a device with a dead link leaves the link of the list", () => {
    const s = noteInto(store({ list: list({ boards: [board({ edit: [50, NEW] }, { n: [50, "Alpha"] })] }) }), room({ secret: OLD }), room({ secret: OLD, name: "Beta" }), false);
    expect(applyTodo(s.list, s.todo, never, NOW).list.boards).toEqual([board({ edit: [50, NEW] }, { n: [NOW, "Beta"] })]);
  });
});

describe("missing", () => {
  const all = (l: MyBoards, r: DeviceRoom, s: Partial<CodeStore> = {}): MyBoard[] => missing(l, [r], store(s));

  it("finds a board that no list has", () => {
    expect(all(EMPTY, room())).toEqual([board({ edit: [0, MINE] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] })]);
    expect(all(EMPTY, room({ joined: false, name: "" }))).toEqual([board({ edit: [0, MINE] })]);
  });

  it("finds a link of a higher role", () => {
    const owner = room({ role: "owner" });
    expect(all(change(board({ edit: [5, OLD] })), owner)).toHaveLength(1);
    expect(all(list({ boards: [board({ edit: [5, ""] })] }), owner)).toHaveLength(1);
    expect(all(change(board({ edit: [5, OLD], owner: [5, NEW] })), owner)).toEqual([]);
    expect(all(change(board({ edit: [5, OLD] })), room({ role: "view" }))).toEqual([]);
    expect(all(change(board({ edit: [5, OLD] })), room({ role: "owner", key: 9 }))).toEqual([]);
    expect(all(change(board({ edit: [5, ""] })), room())).toEqual([]);
  });

  it("leaves out what was removed, stays on this device, is noted already or is on another server", () => {
    expect(all(list({ gone: [{ r: R, at: 5 }] }), room())).toEqual([]);
    expect(all(list({ boards: [board({}, { n: [6, "x"] })], gone: [{ r: R, at: 5 }] }), room({ role: "owner" }))).toEqual([]);
    expect(all(EMPTY, room(), { only: [R] })).toEqual([]);
    expect(all(EMPTY, room(), { todo: change(board({ edit: [0, MINE] })) })).toEqual([]);
    expect(all(EMPTY, room(), { todo: list({ gone: [{ r: R, at: 0 }] }) })).toEqual([]);
    expect(all(EMPTY, room({ host: "https://other.example" }))).toEqual([]);
  });
});

describe("noteInto", () => {
  it("notes only what changed, with the time the list had for it", () => {
    const l = list({ boards: [board({ edit: [50, OLD] }, { m: [51, ME, "Ana"], n: [52, "Alpha"] })] });
    const s = store({ list: l });
    const old = room({ secret: OLD });
    expect(noteInto(s, old, room({ secret: OLD, name: "Beta" }), false).todo.boards).toEqual([board({}, { n: [52, "Beta"] })]);
    expect(noteInto(s, old, room({ secret: OLD, memberName: "Eva" }), false).todo.boards).toEqual([board({}, { m: [51, ME, "Eva"] })]);
    expect(noteInto(s, old, room(), false).todo.boards).toEqual([board({ edit: [50, MINE] }, FILL)]);
    expect(noteInto(s, old, old, true).todo.boards).toEqual([board({ edit: [50, OLD] }, FILL)]);
    expect(noteInto(s, old, room({ role: "owner" }), false).todo.boards).toEqual([board({ owner: [0, MINE] }, FILL)]);
    expect(noteInto(s, old, old, false)).toBe(s);
    expect(noteInto(s, null, null, false)).toBe(s);
  });

  it("never puts the link of this device over another one of the list because the room was opened", () => {
    // It was perhaps opened by a view link, and the link of this device was replaced long ago.
    const s = noteInto(store({ list: change(board({ edit: [50, NEW] })) }), room({ secret: OLD }), room({ secret: OLD }), true);
    expect(s.todo.boards).toEqual([board({ edit: [0, OLD] }, FILL)]);
    expect(doubts(s.list, s.todo)).toEqual([{ roomId: R, secret: OLD }]);
  });

  it("a link brings the name and the member for a list that has none, and changes no others", () => {
    const l = list({ boards: [board({ edit: [50, MINE] }, { m: [51, OTHER, "Ben"], n: [52, "Garden"] })] });
    const s = noteInto(store({ list: l }), room(), room(), true);
    expect(applyTodo(l, s.todo, never, NOW).list.boards).toEqual([{ ...l.boards[0], l: { edit: [NOW, MINE] } }]);
    expect(applyTodo(list({ gone: [{ r: R, at: 60 }] }), s.todo, never, NOW).list.boards)
      .toEqual([board({ edit: [NOW, MINE] }, { m: [NOW, ME, "Ana"], n: [NOW, "Alpha"] })]);
    // An earlier change that waits keeps its time.
    const renamed = noteInto(store({ list: l }), room(), room({ name: "Beta" }), false);
    expect(noteInto(renamed, room({ name: "Beta" }), room({ name: "Beta" }), true).todo.boards[0]?.n).toEqual([52, "Beta"]);
  });

  it("adds a change to an earlier one of the same board", () => {
    let s = noteInto(store(), null, room({ name: "", joined: false }), false);
    s = noteInto(s, room({ name: "", joined: false }), room({ joined: false }), false);
    s = noteInto(s, room({ joined: false }), room(), false);
    expect(s.todo).toEqual(change(board({ edit: [0, MINE] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] })));
    s = noteInto(s, room(), null, false);
    expect(s.todo).toEqual(list({ gone: [{ r: R, at: 0 }] }));
    s = noteInto(s, null, room({ secret: NEW }), false);
    expect(s.todo).toEqual(change(board({ edit: [0, NEW] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] })));
  });

  it("a lower role says that the old link was refused, and never does so for the owner", () => {
    const view = room({ role: "view", joined: false });
    const known = store({ list: change(board({ edit: [50, OLD], owner: [40, NEW] })) });
    expect(noteInto(known, room({ secret: OLD }), view, false).todo.boards).toEqual([board({ edit: [50, ""], view: [0, MINE] }, { n: FILL.n })]);
    // The list has a newer link by now, or never had this one.
    expect(noteInto(known, room({ secret: NEW }), view, false).todo.boards).toEqual([board({ view: [0, MINE] }, { n: FILL.n })]);
    const unsent = noteInto(store(), null, room({ secret: OLD, joined: false, name: "" }), false);
    expect(noteInto(unsent, room({ secret: OLD, joined: false, name: "" }), { ...view, name: "" }, false).todo.boards).toEqual([board({ view: [0, MINE] })]);
    expect(noteInto(known, room({ secret: NEW, role: "owner" }), view, false).todo.boards).toEqual([board({ view: [0, MINE] }, { n: FILL.n })]);
  });

  it("notes nothing for a room that stays here, until it is opened anew", () => {
    const s = store({ only: [R, S] });
    expect(noteInto(s, room(), room({ name: "Beta" }), false)).toBe(s);
    expect(noteInto(s, room(), room(), true)).toBe(s);
    expect(noteInto(s, room(), null, false)).toBe(s);
    expect(noteInto(s, null, room(), false)).toMatchObject({ only: [S], todo: { boards: [{ r: R }] } });
  });

  it("makes names that a list may hold", () => {
    const after = room({ name: ` ${"ü".repeat(120)}`, memberName: "Zoë \ud83d ".repeat(20) });
    const noted = noteInto(store(), null, after, false).todo.boards[0] as MyBoard;
    expect(noted.n?.[1]).toBe("ü".repeat(100));
    expect([...(noted.m?.[2] ?? "")].length).toBeLessThanOrEqual(40);
    expect(() => parseMyBoards(new TextEncoder().encode(JSON.stringify(change(noted))))).not.toThrow();
    expect(noteInto(store(), null, room({ memberName: "  " }), false).todo.boards[0]?.m).toBeUndefined();
  });
});

describe("settleRooms", () => {
  // settle runs it for one room (or none) with the list from before the sync and the one after it.
  function settle(rooms: DeviceRoom[], before: MyBoards, after: MyBoards, s: Partial<CodeStore> = {}, sent = EMPTY, left: string[] = []) {
    const got = settleRooms(store({ list: before, ...s }), rooms, after, sent, left, []);
    expect(got.store.list).toBe(after);
    return got;
  }
  const gone = list({ gone: [{ r: R, at: 99 }] });

  it("a removal takes the room away when the list had its link or a better one", () => {
    expect(settle([room()], change(board({ edit: [5, MINE] })), gone)).toMatchObject({ rooms: [], store: { only: [] } });
    expect(settle([room()], change(board({ owner: [5, NEW] })), gone)).toMatchObject({ rooms: [], store: { only: [] } });
  });

  it("a removal leaves a room whose link the list never had on this device", () => {
    const owner = room({ role: "owner" });
    for (const before of [EMPTY, change(board({ edit: [5, OLD] })), change(board({ owner: [5, MINE] }, { k: secret(9) }))]) {
      expect(settle([owner], before, gone)).toMatchObject({ rooms: [owner], store: { only: [R] } });
    }
    expect(settle([room()], change(board({ edit: [5, OLD] })), gone)).toMatchObject({ rooms: [room()], store: { only: [R] } });
  });

  it("no entry at all is no removal", () => {
    expect(settle([room()], change(board({ edit: [5, MINE] })), EMPTY)).toMatchObject({ rooms: [room()], store: { only: [] } });
  });

  it("a listed board becomes a room of this device", () => {
    const b = board({ view: [3, OLD], edit: [7, NEW] }, { m: [4, OTHER, "Eva"], n: [5, "Beta"] });
    expect(settle([], EMPTY, change(b)).rooms).toEqual([{
      ...room({ secret: NEW }), name: "Beta", memberId: OTHER, memberName: "Eva", joined: true,
      ownerKeySaved: false, ownerKeyReminderOff: true, addedAt: 7, lastOpenedAt: 0, // nobody opened it here
    }]);
    const [viewer] = settle([], EMPTY, change({ ...b, l: { view: [3, OLD] } })).rooms;
    expect(viewer).toMatchObject({ role: "view", memberId: OTHER, memberName: "", joined: false });
    const [plain] = settle([], EMPTY, change(board({ owner: [3, OLD] }))).rooms;
    expect(plain).toMatchObject({ role: "owner", name: "", memberName: "", joined: false });
    expect(plain?.memberId).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(settle([], EMPTY, change(board({ edit: [3, ""] }))).rooms).toEqual([]);
    expect(settle([], EMPTY, change(b), { only: [R] })).toMatchObject({ rooms: [], store: { only: [R] } });
    expect(settle([], EMPTY, change(b), { todo: gone }).rooms).toEqual([]);
  });

  it("a known room follows the name, and the member while nobody joined here", () => {
    const after = change(board({ edit: [7, NEW] }, { m: [4, OTHER, "Eva"], n: [5, "Beta"] }));
    expect(settle([room()], EMPTY, after).rooms).toEqual([{ ...room(), name: "Beta" }]);
    const fresh = room({ joined: false, memberName: "" });
    expect(settle([fresh], EMPTY, after).rooms).toEqual([{ ...fresh, name: "Beta", memberId: OTHER, memberName: "Eva", joined: true }]);
    const viewer = { ...fresh, role: "view" as const };
    expect(settle([viewer], EMPTY, after).rooms).toEqual([{ ...viewer, name: "Beta", memberId: OTHER }]);
    expect(settle([room()], EMPTY, change(board({ edit: [7, NEW] }, { n: [5, ""] }))).rooms).toEqual([room()]);
  });

  it("does not touch a room with another key, of another server, that stays here or has a change waiting", () => {
    const after = change(board({ edit: [7, NEW] }, { n: [5, "Beta"] }));
    for (const r of [room({ key: 9 }), room({ host: "https://other.example" })]) expect(settle([r], EMPTY, after).rooms).toEqual([r]);
    const known = change(board({ edit: [5, MINE] }));
    expect(settle([room()], known, after, { only: [R] })).toMatchObject({ rooms: [room()], store: { only: [R] } });
    for (const l of [after, gone]) expect(settle([room()], known, l, { todo: change(board({ edit: [5, MINE] })) }).rooms).toEqual([room()]);
    const elsewhere = room({ host: "https://other.example" });
    expect(settle([elsewhere], known, gone).rooms).toEqual([elsewhere]);
  });

  it("a room that stays here does so until another device adds it with a link that is as good", () => {
    const known = { n: [5, "Beta"] } satisfies Partial<MyBoard>;
    for (const l of [{ edit: [7, MINE] }, { owner: [7, NEW] }] as MyBoard["l"][]) {
      expect(settle([room()], EMPTY, change(board(l, known)), { only: [R, S] })).toMatchObject({ rooms: [{ ...room(), name: "Beta" }], store: { only: [] } });
    }
    const elsewhere = room({ host: "https://other.example" });
    const cases: [DeviceRoom[], MyBoard][] = [
      [[room()], board({ view: [7, OLD] }, known)], [[room()], board({ edit: [7, ""] }, known)], [[room()], board({ edit: [7, NEW] }, known)],
      [[room({ key: 9 })], board({ edit: [7, MINE] }, known)], [[elsewhere], board({ edit: [7, MINE] }, known)], [[], board({ edit: [7, MINE] }, known)],
    ];
    for (const [rooms, b] of cases) expect(settle(rooms, EMPTY, change(b), { only: [R] }).rooms).toEqual(rooms);
    for (const [rooms, b] of cases.slice(0, 5)) expect(settle(rooms, EMPTY, change(b), { only: [R] }).store.only).toEqual([R]);
  });

  it("a room whose own link is refused gets the one of the list, but not one that stays here or has an owner link", () => {
    const l = change(board({ view: [7, NEW] }));
    const refused: Works = () => false;
    const got = (r: DeviceRoom, s: Partial<CodeStore> = {}, works = refused) => settleRooms(store(s), [r], l, EMPTY, [], [], works);
    const viewer = room({ secret: NEW, role: "view" });
    expect(got(room(), { only: [R] })).toMatchObject({ rooms: [viewer], store: { only: [] } });
    // Also while a change of it waits.
    expect(got(room(), { todo: change(board({}, { n: [0, "Beta"] })) }).rooms).toEqual([viewer]);
    expect(got(room(), { only: [R], todo: list({ gone: [{ r: R, at: 5 }] }) })).toMatchObject({ rooms: [room()], store: { only: [R] } });
    expect(got(room({ role: "owner" }), { only: [R] })).toMatchObject({ rooms: [room({ role: "owner" })], store: { only: [R] } });
    for (const works of [() => true, never] as Works[]) expect(got(room(), { only: [R] }, works)).toMatchObject({ rooms: [room()], store: { only: [R] } });
  });

  it("takes only the changes off that were sent", () => {
    const [a, b, c] = [R, S, T].map((r) => board({ edit: [0, MINE] }, { r })) as [MyBoard, MyBoard, MyBoard];
    const again = { ...b, n: [0, "Beta"] } as MyBoard; // changed once more while the list was on its way
    const todo = list({ boards: [a, again, c], gone: [{ r: id(4), at: 1 }, { r: id(5), at: 2 }] });
    const sent = list({ boards: [a, b, c], gone: [{ r: id(4), at: 1 }] });
    expect(settle([], EMPTY, EMPTY, { todo }, sent, [T]).store.todo).toEqual(list({ boards: [again, c], gone: [{ r: id(5), at: 2 }] }));
  });

  it("a change made after the one that was sent does not give way to it", () => {
    const sent = change(board({ edit: [0, MINE] }, { m: [0, ME, "Ana"], n: [0, "Alpha"] }));
    const inList = change(board({ edit: [NOW, MINE] }, { m: [NOW, ME, "Ana"], n: [NOW, "Alpha"] }));
    const again = change(board({ edit: [0, NEW] }, { m: [0, ME, "Eva"], n: [0, "Beta"] }));
    const todo = settle([], EMPTY, inList, { todo: again }, sent).store.todo;
    expect(todo).toEqual(change(board({ edit: [NOW, NEW] }, { m: [NOW, ME, "Eva"], n: [NOW, "Beta"] })));
    expect(applyTodo(inList, todo, never, NOW + 5).list).toEqual(change(board({ edit: [NOW + 5, NEW] }, { m: [NOW + 5, ME, "Eva"], n: [NOW + 5, "Beta"] })));
    // What the list has from another device, or what was not sent, says nothing about this one.
    const other = change(board({ edit: [NOW, OLD] }, { m: [NOW, OTHER, "Bo"], n: [NOW, "Gamma"] }));
    expect(settle([], EMPTY, other, { todo: again }, sent).store.todo).toEqual(again);
    expect(settle([], EMPTY, inList, { todo: again }, EMPTY).store.todo).toEqual(again);
    expect(settle([], EMPTY, inList, { todo: again }, sent, [R]).store.todo).toEqual(again);
  });

  it("a removal made after the opening that was sent holds, but not against a link of another device", () => {
    const sent = change(board({ edit: [0, MINE] }));
    const todo = list({ gone: [{ r: R, at: 0 }] });
    const inList = change(board({ edit: [NOW, MINE] }));
    const after = settle([], EMPTY, inList, { todo }, sent).store.todo;
    expect(after.gone).toEqual([{ r: R, at: NOW }]);
    expect(applyTodo(inList, after, never, NOW + 5).list).toEqual(list({ gone: [{ r: R, at: NOW + 5 }] }));
    const others = change(board({ edit: [NOW, MINE], owner: [5, OLD] }));
    expect(settle([], EMPTY, others, { todo }, sent).store.todo).toEqual(todo);
    expect(settle([], EMPTY, inList, { todo }, EMPTY).store.todo).toEqual(todo);
  });

  it("a change without a link gives way to a removal, and one with a link does not", () => {
    const known = change(board({ edit: [5, MINE] }));
    const name: MyBoard = board({}, { n: [5, "Beta"] });
    expect(settle([room()], known, gone, { todo: change(name) })).toMatchObject({ rooms: [], store: { only: [], todo: EMPTY } });
    expect(settle([room()], known, gone, { todo: change(board({ edit: [5, ""] })) }).store.todo).toEqual(EMPTY);
    // The copy from before says that the list never had this link.
    expect(settle([room()], change(board({ edit: [5, OLD] })), gone, { todo: change(name) })).toMatchObject({ rooms: [room()], store: { only: [R], todo: EMPTY } });
    for (const [l, b] of [[gone, board({ edit: [5, MINE] })], [EMPTY, name], [change(board({ owner: [100, NEW] })), name]] as const) {
      expect(settle([room()], known, l, { todo: change(b) }).store.todo).toEqual(change(b));
    }
  });

  it("a board that was copied while its removal waits stays here", () => {
    const known = change(board({ edit: [5, MINE] }));
    const todo = list({ gone: [{ r: R, at: 5 }] });
    expect(settle([room()], known, known, { only: [R], todo })).toMatchObject({ rooms: [room()], store: { only: [R], todo } });
    expect(settle([room()], known, gone, { only: [R], todo }, todo)).toMatchObject({ rooms: [room()], store: { only: [R], todo: EMPTY } });
    expect(settle([room()], known, known, { only: [R], todo }, todo)).toMatchObject({ rooms: [room()], store: { only: [], todo: EMPTY } });
  });

  it("forgets what stays here only when nothing needs it", () => {
    const s = store({ only: [R, S, T, id(9)] });
    const l = change(board({ edit: [1, OLD] }, { r: S }));
    expect(settleRooms(s, [room()], l, EMPTY, [], [id(9)]).store.only).toEqual([R, S, id(9)]);
    expect(settleRooms(s, [], EMPTY, EMPTY, [], []).store.only).toEqual([]);
    // The AI apps cannot be read: T could be one of them.
    expect(settleRooms(s, [], EMPTY, EMPTY, [], null).store.only).toEqual([R, S, T, id(9)]);
  });
});

describe("joinAi", () => {
  const app = (i: number, over: Partial<MyAi> = {}): MyAi => ({ c: id(i), x: [i, OLD], n: "Claude", u: "", at: i, ...over });
  const apps = (from: number, to: number): MyAi[] => Array.from({ length: to - from + 1 }, (_, i) => app(from + i));

  it("adds the oldest new apps while there are fewer than 20", () => {
    const got = joinAi(apps(1, 19), [app(41), app(40)]);
    expect(got.full).toBe(true);
    expect(got.ai).toHaveLength(20);
    expect(got.ai).toContainEqual(app(40));
    expect(got.ai).not.toContainEqual(app(41));
    expect(joinAi(apps(1, 18), [app(41), app(40)])).toMatchObject({ full: false, ai: { length: 20 } });
    // One that ends makes room.
    expect(joinAi(apps(1, 20), [app(1, { off: true }), app(40)])).toMatchObject({ full: false, ai: { length: 21 } });
  });

  it("merges a known app and leaves a new disconnected one out", () => {
    const got = joinAi([app(1)], [app(1, { x: [9, NEW] }), app(2, { off: true })]);
    expect(got).toEqual({ ai: [app(1, { x: [9, NEW] })], full: false });
    expect(joinAi([app(1, { off: true })], [app(1)]).ai).toEqual([app(1, { off: true })]);
    expect(joinAi([], [])).toEqual({ ai: [], full: false });
  });
});

describe("joinCopy", () => {
  const app = (i: number, over: Partial<MyAi> = {}): MyAi => ({ c: id(i), x: [i, OLD], n: "Claude", u: "", at: i, ...over });
  const apps = (from: number, to: number): MyAi[] => Array.from({ length: to - from + 1 }, (_, i) => app(from + i));
  const join = (copy: MyAi[], server: MyAi[]) => {
    const got = joinCopy(list({ ai: copy, boards: [board({ edit: [1, OLD] })] }), list({ ai: server, boards: [board({ view: [1, NEW] })] }));
    expect(got.list.boards).toEqual([board({ view: [1, NEW], edit: [1, OLD] })]); // the boards are merged as always
    return { ai: got.list.ai.map((a) => [a.at, a.off === true]), ended: got.ended };
  };
  const on = (from: number, to: number): [number, boolean][] => apps(from, to).map((a) => [a.at, false]);

  it("an app that a list with 20 entries does not have was disconnected", () => {
    expect(join(apps(1, 20), apps(2, 21))).toEqual({ ai: on(2, 21), ended: [app(1, { off: true })] });
    const withOff = [...apps(3, 21), app(2, { off: true })];
    expect(join(apps(1, 5), withOff)).toEqual({ ai: [[2, true], ...on(3, 21)], ended: [app(1, { off: true })] });
    expect(join(apps(2, 21), apps(2, 21))).toEqual({ ai: on(2, 21), ended: [] });
  });

  it("with fewer entries it joins, while there is place", () => {
    expect(join(apps(1, 2), apps(2, 20))).toEqual({ ai: on(1, 20), ended: [] });
    expect(join([...apps(11, 30), app(31, { off: true })], apps(1, 10))).toEqual({ ai: [...on(1, 20), [31, true]], ended: [] });
    expect(join([app(1, { off: true })], apps(1, 1))).toEqual({ ai: [[1, true]], ended: [] });
  });
});

describe("ownDoubts", () => {
  const ask = (l: MyBoards, r: DeviceRoom, s: Partial<CodeStore> = {}) => ownDoubts(store(s), [r], l);
  const doubt = [{ roomId: R, secret: MINE, inList: NEW }];

  it("asks for a room that stays here, and one that was removed elsewhere, when the list has or had another link", () => {
    for (const l of [change(board({ edit: [5, NEW] })), change(board({ view: [5, NEW] })), change(board({ view: [5, NEW], edit: [6, ""] }))]) {
      expect(ask(l, room(), { only: [R] })).toEqual(doubt);
      expect(ask(list({ gone: [{ r: R, at: 9 }] }), room(), { list: l })).toEqual(doubt);
      expect(ask(l, room({ host: "https://other.example" }), { only: [R] })).toEqual([]);
    }
    expect(ask(change(board({ view: [5, NEW] })), room({ role: "owner" }), { only: [R] })).toEqual([]);
  });

  it("asks for a link that would be sent as the one of a higher role, but not for one that was noted", () => {
    const lower = change(board({ view: [5, NEW] }));
    expect(ask(lower, room())).toEqual(doubt);
    expect(ask(lower, room(), { todo: change(board({ view: [5, NEW] })) })).toEqual(doubt);
    expect(ask(lower, room(), { todo: change(board({ edit: [0, MINE] })) })).toEqual([]);
    for (const l of [change(board({ edit: [5, NEW] })), change(board({ view: [5, NEW], edit: [6, ""] })), change(board({ owner: [5, NEW] })), EMPTY]) {
      expect(ask(l, room())).toEqual([]);
    }
    expect(ask(lower, room({ role: "owner" }))).toEqual([]);
  });
});

describe("sendingOf", () => {
  it("has what is in the list, but not a board that waits", () => {
    const sent = list({ boards: [board({ edit: [0, MINE] }), board({ edit: [0, MINE] }, { r: S })] });
    const now = list({ boards: [board({ edit: [NOW, MINE] }), board({ edit: [NOW, MINE] }, { r: S })] });
    expect(sendingOf(sent, [S], now)).toEqual(change(board({ edit: [NOW, MINE] })));
  });
});

describe("compareForCode", () => {
  it.each<[string, MyBoards, Partial<DeviceRoom>, string]>([
    ["no entry", EMPTY, {}, "only"],
    ["no link in use", change(board({ edit: [1, ""] })), {}, "only"],
    ["another room key", change(board({ edit: [1, MINE] }, { k: secret(9) })), {}, "only"],
    ["the same link", change(board({ edit: [1, MINE] })), {}, "shared"],
    ["the same link under a higher one", change(board({ edit: [1, MINE], owner: [1, NEW] })), {}, "shared"],
    ["a higher link", change(board({ owner: [1, NEW] })), {}, "shared"],
    ["another link of this role", change(board({ edit: [1, NEW] })), {}, "ask"],
    ["a refused link of this role", change(board({ edit: [1, ""], view: [1, NEW] })), {}, "ask"],
    ["only a lower link", change(board({ view: [1, NEW] })), {}, "ask"],
    ["only a lower link than the owner's", change(board({ edit: [1, NEW] })), { role: "owner" }, "only"],
  ])("%s", (_, l, over, want) => {
    expect(compareForCode(l, room(over))).toBe(want);
  });
});

// ---- Three devices at random -------------------------------------------------------------------

// A model of three browsers with one code. Only the rules, the merge and the list format are real; the
// server is a list with a version, and a room is the secret of each of its links.
describe("three devices that change their boards at random", () => {
  // 500 runs in blocks, so that each block has its own time on a busy computer.
  const SEEDS = 100;
  const BLOCKS = [1, 101, 201, 301, 401];
  const STEPS = 30;
  const YEAR = 365 * 86_400_000;
  const HOLDS: Record<DeviceRole, number> = { view: 0, edit: 1, owner: 2 };

  interface Device { s: CodeStore; rooms: DeviceRoom[]; clock: number }

  class World {
    server = { version: 1, list: EMPTY as MyBoards };
    writes = 0;
    time = 1_000_000_000_000;
    private secrets = 1000;
    readonly links = new Map<string, Record<DeviceRole, string>>();
    // What the last event of a board was: it was opened by a link, removed, or neither.
    readonly last = new Map<string, "opened" | "removed" | "removed in quiet">();
    // Which links were opened with success since they were reset last: the list must end with them.
    readonly fresh = new Set<string>();
    readonly devices: Device[];

    constructor(readonly rand: () => number) {
      this.devices = [0, 1, 2].map(() => ({ s: store(), rooms: [], clock: Math.floor((rand() * 2 - 1) * YEAR) }));
    }

    pick<X>(from: readonly X[]): X {
      return from[Math.floor(this.rand() * from.length)] as X;
    }

    newSecret(): string {
      return secret(this.secrets++);
    }

    works = (roomId: string, s: string): boolean => Object.values(this.links.get(roomId) ?? {}).includes(s);

    // note is what device/rooms.ts does with a change.
    note(d: Device, before: DeviceRoom | null, after: DeviceRoom | null, byLink = false): void {
      const roomId = (after ?? before)?.roomId;
      d.s = noteInto(d.s, before, after, byLink);
      d.rooms = [...d.rooms.filter((r) => r.roomId !== roomId), ...(after === null ? [] : [after])];
    }

    // open opens a board by a link that works now, as views/room.ts does. inSync: while a sync of this device
    // runs, so that no other one can start.
    open(d: Device, roomId: string, role: DeviceRole, inSync = false): void {
      const s = this.links.get(roomId)?.[role] ?? "";
      const link = `${location.origin}/r/${roomId}#k=${K}&t=${s}`;
      const before = d.rooms.find((r) => r.roomId === roomId) ?? null;
      if (before === null) {
        this.note(d, null, { ...room({ roomId, name: "A", joined: role !== "view" }), link, role }, true);
      } else if (HOLDS[role] >= HOLDS[before.role]) {
        this.note(d, before, { ...before, link, role }, true);
      } else {
        this.note(d, before, before, true);
        if (!inSync && this.rand() < 0.3) this.sync(d); // before the answer whether the link of this device works
        const dead = before.role !== "owner" && !this.works(roomId, before.link.slice(-43));
        const now = d.rooms.find((r) => r.roomId === roomId);
        if (dead && now?.link === before.link) this.note(d, now, { ...now, link, role });
      }
      if (d.s.only.includes(roomId)) { // it stays on this device only
        this.last.delete(roomId);
      } else {
        this.last.set(roomId, "opened");
        if (before === null || HOLDS[role] >= HOLDS[before.role]) this.fresh.add(`${roomId} ${role}`);
      }
    }

    remove(d: Device, r: DeviceRoom, quiet: boolean): void {
      this.note(d, r, null);
      this.last.set(r.roomId, quiet ? "removed in quiet" : "removed");
      for (const role of ROLES) this.fresh.delete(`${r.roomId} ${role}`);
    }

    reset(roomId: string): void {
      const links = this.links.get(roomId);
      const role = this.pick(["view", "edit"] as const);
      if (links !== undefined) links[role] = this.newSecret();
      this.fresh.delete(`${roomId} ${role}`);
    }

    // sync is one sync of a device. between runs while its list is on the way; unsure: some links cannot
    // be checked; lost: the answer to the write does not arrive.
    sync(d: Device, between: () => void = () => {}, unsure = false, lost = false): void {
      for (let round = 0; round < 6; round++) {
        const read = { ...this.server };
        const { sending, ...rest } = d.s;
        if (sending !== undefined) d.s = { ...rest, ...afterLost(rest, sending, read.list) };
        const works: Works = (r, s) => (unsure ? undefined : this.works(r, s));
        const base = mergeMyBoards(d.s.list, read.list);
        const todo = d.s.todo;
        const waits = new Set(ownDoubts(d.s, d.rooms, base).filter((o) => works(o.roomId, o.secret) !== true).map((o) => o.roomId));
        const all = { ...todo, boards: [...todo.boards, ...missing(base, d.rooms, d.s).filter((b) => !waits.has(b.r))] };
        const made = applyTodo(base, all, works, this.time + d.clock);
        const text = formatMyBoards(made.list);
        const target = parseMyBoards(new TextEncoder().encode(text));
        between();
        if (text !== JSON.stringify(mergeMyBoards(read.list, read.list))) {
          if (this.server.version !== read.version) continue; // 409
          this.server = { version: read.version + 1, list: target };
          this.writes++;
          if (lost) {
            d.s = { ...d.s, sending: sendingOf(all, made.left, target) };
            return;
          }
        }
        const settled = settleRooms(d.s, d.rooms, target, all, made.left, [], works);
        d.s = settled.store;
        d.rooms = settled.rooms.map((r) => (unsure ? r : this.better(d, r)));
        return;
      }
    }

    // better takes the link of the list when it is another one that works and is not lower.
    better(d: Device, r: DeviceRoom): DeviceRoom {
      if (d.s.only.includes(r.roomId) || d.s.todo.boards.some((b) => b.r === r.roomId)) return r;
      const use = linkInUse(d.s.list.boards.find((b) => b.r === r.roomId));
      if (use === null || HOLDS[use.role] < HOLDS[r.role]) return r;
      const other = { ...r, role: use.role, link: `${location.origin}/r/${r.roomId}#k=${K}&t=${use.secret}` };
      if (this.works(r.roomId, use.secret)) return other;
      // The list has a dead link and this device one of a lower role that works: the list gets it.
      if (use.role === "edit" && r.role === "view" && this.works(r.roomId, r.link.slice(-43))) d.s = noteInto(d.s, other, r, false);
      return r;
    }

    // calm syncs until nothing changes any more.
    calm(): void {
      for (let i = 0; i < 4; i++) for (const d of this.devices) this.sync(d);
    }

    step(): void {
      this.time += Math.floor(this.rand() * 100_000);
      const d = this.pick(this.devices);
      const what = this.rand();
      if (what < 0.12 || this.links.size === 0) {
        const roomId = id(200 + this.links.size);
        this.links.set(roomId, { owner: this.newSecret(), edit: this.newSecret(), view: this.newSecret() });
        this.open(d, roomId, "owner");
      } else if (what < 0.3) {
        this.open(d, this.pick([...this.links.keys()]), this.pick(ROLES));
      } else if (what < 0.42 && d.rooms.length > 0) {
        this.remove(d, this.pick(d.rooms), false);
      } else if (what < 0.5 && d.rooms.length > 0) {
        const r = this.pick(d.rooms);
        this.note(d, r, { ...r, name: this.pick(["A", "B", "C"]) });
      } else if (what < 0.53) {
        // A change that was never noted, because the store of the code could not be read.
        const roomId = this.pick([...this.links.keys()]);
        const link = `${location.origin}/r/${roomId}#k=${K}&t=${this.links.get(roomId)?.edit}`;
        if (d.rooms.some((r) => r.roomId === roomId)) return;
        d.rooms.push({ ...room({ roomId }), link });
        this.last.delete(roomId);
      } else if (what < 0.61) {
        this.reset(this.pick([...this.links.keys()]));
      } else if (what < 0.65) {
        this.calm();
        const r = d.rooms.length > 0 ? this.pick(d.rooms) : null;
        if (r !== null && !d.s.only.includes(r.roomId)) this.remove(d, r, true);
      } else {
        const between = this.rand() < 0.3 ? () => this.whileSending(d) : undefined;
        this.sync(d, between, this.rand() < 0.2, this.rand() < 0.2);
      }
    }

    // whileSending: another device is faster, or the person goes on working on this one.
    whileSending(d: Device): void {
      if (this.rand() < 0.5) this.sync(this.pick(this.devices.filter((x) => x !== d)));
      else this.open(d, this.pick([...this.links.keys()]), "edit");
    }
  }

  it.each(BLOCKS)(`${SEEDS} runs from seed %i: no opened board and no working link is lost, a removal holds, and all lists end equal`, (first) => {
    const seen = { opened: 0, links: 0, removed: 0, only: 0 };
    for (let seed = first; seed < first + SEEDS; seed++) {
      const w = new World(mulberry32(seed));
      for (let i = 0; i < STEPS; i++) w.step();
      w.calm();
      const why = `seed ${seed}`;

      const text = JSON.stringify(w.server.list);
      const listed = w.server.list.boards.filter((b) => linkInUse(b) !== null).map((b) => b.r);
      for (const d of w.devices) {
        expect(JSON.stringify(d.s.list), why).toBe(text);
        expect([d.s.todo.boards, d.s.todo.gone], why).toEqual([[], []]);
        for (const r of d.rooms.filter((x) => !d.s.only.includes(x.roomId) && w.works(x.roomId, x.link.slice(-43)))) {
          const use = linkInUse(w.server.list.boards.find((b) => b.r === r.roomId));
          if (use !== null && HOLDS[use.role] > HOLDS[r.role]) expect(w.works(r.roomId, use.secret), why).toBe(true);
        }
        const shared = d.rooms.map((r) => r.roomId).filter((r) => !d.s.only.includes(r)).sort();
        // So every board of the list opens on every device that did not keep or remove it only there.
        expect(shared, why).toEqual(listed.filter((r) => !d.s.only.includes(r)).sort());
        seen.only += d.s.only.length;
      }
      for (const [r, last] of w.last) {
        if (last === "opened") {
          seen.opened++;
          expect(listed, why).toContain(r);
          for (const role of ROLES.filter((x) => w.fresh.has(`${r} ${x}`))) {
            seen.links++;
            expect(w.server.list.boards.find((b) => b.r === r)?.l[role]?.[1], why).toBe(w.links.get(r)?.[role]);
          }
        } else if (last === "removed in quiet") {
          seen.removed++;
          expect(listed, why).not.toContain(r);
        }
      }

      const { writes } = w;
      w.calm();
      expect(w.writes, why).toBe(writes);
    }
    expect(seen.opened).toBeGreaterThan(100);
    expect(seen.links).toBeGreaterThan(100);
    expect(seen.removed).toBeGreaterThan(10);
    expect(seen.only).toBeGreaterThan(1);
  }, 30_000);

  it.each(BLOCKS)(`${SEEDS} runs of one device alone from seed %i: what the person did last holds, also when answers get lost`, (first) => {
    let lost = 0;
    for (let seed = first; seed < first + SEEDS; seed++) {
      const w = new World(mulberry32(seed));
      const d = w.devices[0] as Device;
      const names = new Map<string, string | null>(); // by board that is here: the name that the person gave it
      const act = (inSync: boolean): void => {
        w.time += Math.floor(w.rand() * 100_000);
        const what = w.rand();
        const r = d.rooms.length > 0 ? w.pick(d.rooms) : undefined;
        if (r === undefined || what < 0.3) {
          const roomId = w.links.size === 0 || (w.links.size < 5 && what < 0.15) ? id(200 + w.links.size) : w.pick([...w.links.keys()]);
          if (!w.links.has(roomId)) w.links.set(roomId, { owner: w.newSecret(), edit: w.newSecret(), view: w.newSecret() });
          w.open(d, roomId, w.pick(ROLES), inSync);
          names.set(roomId, names.get(roomId) ?? null);
        } else if (what < 0.6) {
          w.remove(d, r, false);
          names.delete(r.roomId);
        } else {
          const name = `Name ${what}`;
          w.note(d, r, { ...r, name });
          names.set(r.roomId, name);
        }
      };
      for (let i = 0; i < 25; i++) {
        act(false);
        if (w.rand() < 0.5) continue;
        const isLost = w.rand() < 0.5;
        if (isLost) lost++;
        w.sync(d, w.rand() < 0.3 ? () => act(true) : undefined, false, isLost);
      }
      w.calm();
      const why = `seed ${seed}`;
      expect(d.rooms.map((r) => r.roomId).sort(), why).toEqual([...names.keys()].sort());
      for (const [r, name] of names) if (name !== null) expect(d.rooms.find((x) => x.roomId === r)?.name, why).toBe(name);
      expect(w.server.list.boards.filter((b) => linkInUse(b) !== null).map((b) => b.r), why).toEqual([...names.keys()].sort());
    }
    expect(lost).toBeGreaterThan(200);
  }, 30_000);
});

// mulberry32 is a small seeded generator of numbers from 0 to 1.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
