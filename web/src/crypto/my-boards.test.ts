// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importKey } from "./aead";
import { b64u } from "./b64u";
import { codeAuth, codeListKey, newCode } from "./code";
import {
  fitMyBoards,
  formatMyBoards,
  openMyBoards,
  parseMyBoards,
  sealMyBoards,
  type MyAi,
  type MyBoard,
  type MyBoards,
} from "./my-boards";
import { ListFullError, recordId } from "./record";
import { newId } from "./secrets";

const parse = (text: string): MyBoards => parseMyBoards(new TextEncoder().encode(text));
const secret = b64u(new Uint8Array(32).fill(7));
const empty: MyBoards = { v: 1, boards: [], gone: [], ai: [] };

// id returns an id of 16 bytes that sorts by i.
function id(i: number): string {
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint16(0, i);
  return b64u(bytes);
}

function board(i: number): MyBoard {
  return { r: id(i), k: secret, l: { edit: [5, secret] }, m: [6, "memberAna01", "Ana"], n: [7, "Board"] };
}

function ai(i: number, at: number, off?: true): MyAi {
  return { c: id(i), x: [at, secret], n: "Claude", u: "", at, ...(off ? { off } : {}) };
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

describe("a person's list of boards", () => {
  it("is sealed and opened with what comes from the code, with every field", async () => {
    const code = newCode();
    const key = await importKey(await codeListKey(code));
    const record = await recordId(await codeAuth(code));
    const list: MyBoards = {
      v: 1,
      boards: [{ ...board(1), later: "kept" }],
      gone: [{ r: id(2), at: 9, later: 1 }],
      ai: [{ ...ai(3, 8, true), later: [true] }],
      later: {},
    };
    const blob = await sealMyBoards(key, record, list);
    expect(await openMyBoards(key, record, blob)).toStrictEqual(list);
    await expect(openMyBoards(key, newId(16), blob)).rejects.toMatchObject({ code: "decrypt" });
  });

  it("an API token is no member of a person", () => {
    const list = { ...empty, boards: [{ ...board(1), m: [6, "tok_memberAna01", "Ana"] }] };
    expect(() => parse(JSON.stringify(list))).toThrow("invalid boards");
  });

  it("the number limits are not checked while reading", () => {
    const list = { ...empty, boards: range(201).map(board), gone: range(201).map((i) => ({ r: id(i), at: i })) };
    expect(parse(JSON.stringify(list))).toStrictEqual(list);
  });

  it("the oldest removed boards above 200 are left out, at the same time the smaller id first", () => {
    // Four entries too many: one with time 1 and three of the four with time 2.
    const old = [
      { r: id(9), at: 2 },
      { r: id(8), at: 1 },
      { r: id(3), at: 2 },
      { r: id(5), at: 2 },
      { r: id(4), at: 2 },
    ];
    const others = range(199).map((i) => ({ r: id(100 + i), at: 3 }));
    const list = { ...empty, gone: [...others, ...old] };
    expect(fitMyBoards(list).gone).toStrictEqual([...others, { r: id(9), at: 2 }]);
    expect(list.gone).toHaveLength(204);
    expect(fitMyBoards({ ...empty, gone: others }).gone).toStrictEqual(others);
  });

  it("the oldest disconnected AI apps above 20 are left out, never a connected one", () => {
    const on = range(18).map((i) => ai(i, 0));
    const off = [ai(40, 5, true), ai(30, 5, true), ai(20, 9, true), ai(50, 4, true)];
    expect(fitMyBoards({ ...empty, ai: [...off, ...on] }).ai).toStrictEqual([ai(40, 5, true), ai(20, 9, true), ...on]);
    const many = range(21).map((i) => ai(i, i, true));
    expect(fitMyBoards({ ...empty, ai: many }).ai).toStrictEqual(many.slice(1));
  });

  it("the oldest boards without a link above 200 are left out, never one with a link", () => {
    const linked = range(198).map(board);
    const linkless = (i: number, m?: number, n?: number): MyBoard => ({
      r: id(i),
      k: secret,
      l: {},
      ...(m === undefined ? {} : { m: [m, "memberAna01", "Ana"] }),
      ...(n === undefined ? {} : { n: [n, "Board"] }),
    });
    // The later of the two times counts; at the same time the smaller id goes first.
    const removed = [linkless(304, 1, 9), linkless(303, 8), linkless(302, undefined, 8), linkless(301, 2, 3)];
    expect(fitMyBoards({ ...empty, boards: [...removed, ...linked] }).boards).toStrictEqual([
      linkless(304, 1, 9),
      linkless(303, 8),
      ...linked,
    ]);
    const full = range(200).map(board);
    expect(parse(formatMyBoards({ ...empty, boards: [...full, ...removed] })).boards).toStrictEqual(full);
    // A link the server refused is still an entry of the person.
    const refused = { ...board(300), l: { edit: [5, ""] } } as MyBoard;
    expect(() => fitMyBoards({ ...empty, boards: [...full, refused] })).toThrow(ListFullError);
  });

  it("201 boards or 21 connected AI apps are refused and none is dropped", () => {
    expect(parse(formatMyBoards({ ...empty, boards: range(200).map(board) })).boards).toHaveLength(200);
    expect(() => formatMyBoards({ ...empty, boards: range(201).map(board) })).toThrow(ListFullError);
    expect(parse(formatMyBoards({ ...empty, ai: range(20).map((i) => ai(i, 1)) })).ai).toHaveLength(20);
    expect(() => formatMyBoards({ ...empty, ai: [...range(21).map((i) => ai(i, 1)), ai(99, 9, true)] })).toThrow(
      ListFullError,
    );
  });

  it("a text of 184 320 bytes can be written, one byte more cannot", async () => {
    const length = formatMyBoards({ ...empty, x: "" }).length;
    const fits = "x".repeat(184_320 - length);
    expect(formatMyBoards({ ...empty, x: fits })).toHaveLength(184_320);
    const key = await importKey(new Uint8Array(32));
    await expect(sealMyBoards(key, id(1), { ...empty, x: `${fits}x` })).rejects.toThrow(ListFullError);
    // The limit is in bytes, not in characters.
    expect(() => formatMyBoards({ ...empty, x: fits.replace("xx", "\u00e9\u00e9") })).toThrow(ListFullError);
  });

  it("a list that no reader accepts is not written, and the error holds nothing of it", () => {
    for (const bad of [{ ...board(1), n: [1, " x"] }, { ...board(1), k: "" }, { ...board(1), l: { admin: [1, ""] } }]) {
      expect(() => formatMyBoards({ ...empty, boards: [bad as unknown as MyBoard] })).toThrow(
        /^malformed blob: invalid boards$/,
      );
    }
    expect(() => formatMyBoards({ ...empty, boards: [board(1), board(1)] })).toThrow("an id is in it twice");
  });

  it("half an emoji in a name is written as U+FFFD", () => {
    const list = parse(formatMyBoards({ ...empty, boards: [{ ...board(1), n: [7, "a\ud83d"] }] }));
    expect(list.boards[0]?.n).toEqual([7, "a\ufffd"]);
  });
});
