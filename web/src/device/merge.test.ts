// @vitest-environment node
// The merge of two lists (PROTOCOL.md §9.4): every rule by example from testdata/vectors/ai.json, in
// every order and grouping, and random lists that prove the three laws the rules must keep.
import { describe, expect, it } from "vitest";
import vectors from "../../../testdata/vectors/ai.json";
import { b64u } from "../crypto/b64u";
import {
  fitMyBoards,
  formatMyBoards,
  parseMyBoards,
  type MyAi,
  type MyBoard,
  type MyBoards,
} from "../crypto/my-boards";
import { mergeMyBoards as merge } from "./merge";

const text = (list: MyBoards): string => JSON.stringify(list);

// allResults merges the lists in every order and grouping.
function allResults(lists: MyBoards[]): MyBoards[] {
  if (lists.length === 1) return lists;
  const out: MyBoards[] = [];
  // Every split into two groups that are not empty, in both directions.
  for (let mask = 1; mask < (1 << lists.length) - 1; mask++) {
    const left = allResults(lists.filter((_, i) => (mask >> i) & 1));
    const right = allResults(lists.filter((_, i) => !((mask >> i) & 1)));
    for (const l of left) for (const r of right) out.push(merge(l, r));
  }
  return out;
}

describe("merge vectors (testdata/vectors/ai.json)", () => {
  const cases = vectors.merges as unknown as { name: string; lists: MyBoards[]; merged: MyBoards }[];

  it("has every case", () => {
    expect(cases.length).toBeGreaterThanOrEqual(39);
  });

  it.each(cases)("$name", ({ lists, merged }) => {
    for (const list of [...lists, merged]) {
      expect(parseMyBoards(new TextEncoder().encode(text(list)))).toStrictEqual(list);
      deepFreeze(list); // a merge that changes its input throws
    }
    const results = allResults(lists);
    expect(results).toHaveLength(lists.length === 3 ? 12 : 2);
    for (const got of results) {
      expect(got).toStrictEqual(merged);
      expect(text(got)).toBe(text(results[0] ?? got));
      // Merging again changes nothing.
      for (const list of [...lists, merged]) expect(text(merge(got, list))).toBe(text(got));
    }
  });
});

describe("merge of field names", () => {
  it("a field called __proto__ or constructor is an ordinary unknown field", () => {
    const parse = (extra: string): MyBoards =>
      parseMyBoards(new TextEncoder().encode(`{"v":1,"boards":[],"gone":[],"ai":[],${extra}}`));
    const got = merge(parse('"__proto__":{"gone":1}'), parse('"constructor":2'));
    expect(text(got)).toBe('{"v":1,"boards":[],"gone":[],"ai":[],"__proto__":{"gone":1},"constructor":2}');
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
  });

  it("the order of the fields in the input makes no difference", () => {
    const a = JSON.parse('{"z":1,"ai":[],"gone":[],"b":2,"boards":[],"v":1}') as MyBoards;
    const b = JSON.parse('{"v":1,"boards":[],"b":2,"gone":[],"ai":[],"z":1}') as MyBoards;
    expect(text(merge(a, a))).toBe(text(merge(b, b)));
  });
});

describe("merge and the limits before a write (PROTOCOL.md §9.5)", () => {
  const id = (i: number): string => b64u(new Uint8Array(16).fill(i));

  it("a list over the limits is written once, not at every sync", () => {
    const secret = b64u(new Uint8Array(32));
    const linked = Array.from({ length: 200 }, (_, i): MyBoard => ({ r: id(i), k: secret, l: { edit: [300, secret] } }));
    let own: MyBoards = {
      v: 1,
      // Removed on one device while another one gave it a name.
      boards: [...linked, { r: id(200), k: secret, l: { edit: [5, secret] }, n: [8, "Board"] }],
      gone: Array.from({ length: 201 }, (_, i) => ({ r: id(i), at: i === 200 ? 7 : i + 8 })),
      ai: [],
    };
    let server: MyBoards = { v: 1, boards: [], gone: [], ai: [] };
    let writes = 0;
    for (let sync = 0; sync < 5; sync++) {
      const reduced = fitMyBoards(merge(own, server));
      if (text(reduced) !== text(server)) {
        server = parseMyBoards(new TextEncoder().encode(formatMyBoards(reduced)));
        writes++;
      }
      own = reduced;
    }
    expect(writes).toBe(1);
    expect(server.boards).toStrictEqual(linked.sort((a, b) => (a.r < b.r ? -1 : 1)));
    expect(server.gone).toHaveLength(200);
  });
});

describe("merge of random lists (seeded, deterministic)", () => {
  const TRIPLES = 20_000;

  it(`${TRIPLES} triples: any order, any grouping and any repetition give the same list`, () => {
    const rand = mulberry32(0x3a9e2026);
    const seen = { changed: 0, removed: 0, linkless: 0, otherKey: 0 };
    for (let i = 0; i < TRIPLES; i++) {
      const [a, b, c] = [randomList(rand), randomList(rand), randomList(rand)];
      const ab = merge(a, b);
      const abText = text(ab);
      const abc = merge(ab, c);
      const abcText = text(abc);
      // Commutative, associative, and idempotent: a list that is merged a second time changes nothing.
      const same =
        text(merge(b, a)) === abText &&
        text(merge(a, merge(b, c))) === abcText &&
        text(merge(ab, a)) === abText;
      if (!same) expect.unreachable(`triple ${i}: ${text(a)}\n${text(b)}\n${text(c)}`);
      // What comes out can be written and read again. Slower than a merge, so not for every triple.
      if (i % 20 === 0) {
        expect(parseMyBoards(new TextEncoder().encode(formatMyBoards(abc)))).toStrictEqual(abc);
        expect(text(merge(abc, abc))).toBe(abcText);
      }
      count(seen, a, b, ab, abText);
    }
    // The lists must be such that every rule has something to do, or the test proves little.
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(TRIPLES / 50);
  }, 30_000);
});

// count notes which rules a merge needed.
function count(
  seen: { changed: number; removed: number; linkless: number; otherKey: number },
  a: MyBoards,
  b: MyBoards,
  ab: MyBoards,
  abText: string,
): void {
  if (abText !== text(a) && abText !== text(b)) seen.changed++;
  const rooms = new Set([...a.boards, ...b.boards].map((x) => x.r));
  if (ab.boards.length < rooms.size) seen.removed++;
  if (ab.boards.some((x) => Object.keys(x.l).length === 0)) seen.linkless++;
  if (a.boards.some((x) => b.boards.some((y) => x.r === y.r && x.k !== y.k))) seen.otherKey++;
}

// The values come from small sets, so that equal times, equal ids and removals meet all the time.
const ROOMS = [b64u(new Uint8Array(16)), b64u(new Uint8Array(16).fill(105))];
const SECRETS = [b64u(new Uint8Array(32)), b64u(new Uint8Array(32).fill(105))];
const NAMES = ["", "A", "A 2", 'A"', "\uffee", "\u{1f600}"];
const UNKNOWN: unknown[] = [1, 10, "x", null, [2], { y: 1, z: [] }];

function randomList(rand: () => number): MyBoards {
  const below = (n: number): number => Math.floor(rand() * n);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)] as T;
  const time = (): number => below(5);
  const maybe = <T extends object>(share: number, value: () => T): T | object => (rand() < share ? value() : {});
  const unknown = (): object => ({
    ...maybe(0.15, () => ({ y: pick(UNKNOWN) })),
    ...maybe(0.15, () => ({ e: pick(UNKNOWN) })),
  });
  const some = <T>(ids: readonly string[], share: number, value: (id: string) => T): T[] => {
    const out = ids.filter(() => rand() < share).map(value);
    return rand() < 0.5 ? out.reverse() : out;
  };
  const link = (): [number, string] => [time(), pick(["", ...SECRETS])];
  const board = (r: string): MyBoard => {
    const x = {
      r,
      k: pick(SECRETS),
      l: {
        ...maybe(0.3, () => ({ view: link() })),
        ...maybe(0.4, () => ({ edit: link() })),
        ...maybe(0.3, () => ({ owner: link() })),
      },
      ...maybe(0.4, () => ({ m: [time(), pick(["memberAna01", "memberBen01"]), pick(["Ana", "Ben"])] })),
      ...maybe(0.4, () => ({ n: [time(), pick(NAMES)] })),
      ...unknown(),
    } as MyBoard;
    // The reader refuses an entry with nothing in it.
    return Object.keys(x.l).length > 0 || x.m || x.n ? x : { ...x, l: { edit: link() } };
  };
  const connection = (c: string): MyAi => ({
    c,
    x: [time(), pick(SECRETS)],
    n: pick(NAMES),
    u: pick(["", "https://a.example/cb", "https://b.example/cb"]),
    at: time(),
    ...maybe(0.3, () => ({ off: true as const })),
    ...unknown(),
  });
  return {
    v: 1,
    boards: some(ROOMS, 0.7, board),
    gone: some(ROOMS, 0.35, (r) => ({ r, at: time(), ...unknown() })),
    ai: some(ROOMS, 0.35, connection),
    ...unknown(),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// mulberry32: small deterministic PRNG.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
