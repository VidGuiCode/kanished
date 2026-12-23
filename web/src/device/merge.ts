// Merging two lists of a person's boards (PROTOCOL.md §9.4). mergeMyBoards is pure, has no clock and
// does not depend on order: browsers that merge the same lists in any order and grouping, also more
// than once, end with the same list. device/merge.test.ts proves it with random lists.
import type {
  BoardLinks,
  GoneBoard,
  MyAi,
  MyBoard,
  MyBoards,
  StampedMember,
  StampedName,
  StampedSecret,
} from "../crypto/my-boards";

type Fields = Record<string, unknown>;
type Stamped = [at: number, ...rest: unknown[]];

const LIST_FIELDS = ["v", "boards", "gone", "ai"];
const BOARD_FIELDS = ["r", "k", "l", "m", "n"];
const GONE_FIELDS = ["r", "at"];
const AI_FIELDS = ["c", "x", "n", "u", "at", "off"];

// mergeMyBoards merges two valid lists into a new one, sorted by id, with the fields of every entry
// in a fixed order: the same content always gives the same JSON text. The inputs are not changed;
// the result shares values with them. Limits are not checked here (crypto/my-boards.ts does it
// before a write).
export function mergeMyBoards(a: MyBoards, b: MyBoards): MyBoards {
  const gone = mergeById(a.gone, b.gone, (g) => g.r, mergeGone);
  const goneAt = new Map(gone.map((g) => [g.r, g.at]));
  return {
    v: 1,
    boards: mergeById(a.boards, b.boards, (x) => x.r, mergeBoard)
      .map((x) => withoutRemoved(x, goneAt.get(x.r)))
      .filter((x) => latest(x) >= 0),
    gone,
    ai: mergeById(a.ai, b.ai, (x) => x.c, mergeAi),
    ...mergeUnknown(a, b, LIST_FIELDS),
  };
}

// mergeById merges the entries with the same id and returns all of them sorted by id. An entry that
// only one side has is merged with itself, which only puts its fields in order.
function mergeById<T>(a: readonly T[], b: readonly T[], id: (e: T) => string, merge: (x: T, y: T) => T): T[] {
  const others = new Map(b.map((e) => [id(e), e]));
  const out = a.map((x): [string, T] => {
    const y = others.get(id(x)) ?? x;
    others.delete(id(x));
    return [id(x), merge(x, y)];
  });
  for (const [key, y] of others) out.push([key, merge(y, y)]);
  return out.sort(([x], [y]) => (x < y ? -1 : 1)).map(([, e]) => e);
}

function mergeGone(a: GoneBoard, b: GoneBoard): GoneBoard {
  return { r: a.r, at: Math.max(a.at, b.at), ...mergeUnknown(a, b, GONE_FIELDS) };
}

// mergeBoard merges each link, the member and the name alone. The key and the unknown fields have no
// time of their own: they come from the side that was changed last, so that those of a board that was
// removed meanwhile do not come back.
function mergeBoard(a: MyBoard, b: MyBoard): MyBoard {
  const newer = latest(a) - latest(b);
  const x = newer < 0 ? b : a;
  const y = newer > 0 ? a : b;
  return board(
    a.r,
    larger(x.k, y.k),
    [later(a.l.view, b.l.view), later(a.l.edit, b.l.edit), later(a.l.owner, b.l.owner)],
    later(a.m, b.m),
    later(a.n, b.n),
    mergeUnknown(x, y, BOARD_FIELDS),
  );
}

// withoutRemoved removes every value that is not later than the removal of the board.
function withoutRemoved(x: MyBoard, goneAt: number | undefined): MyBoard {
  if (goneAt === undefined) return x;
  const keep = <T extends Stamped>(v: T | undefined): T | undefined => (v !== undefined && v[0] > goneAt ? v : undefined);
  const { r, k, l, m, n, ...unknown } = x;
  return board(r, k, [keep(l.view), keep(l.edit), keep(l.owner)], keep(m), keep(n), unknown);
}

// board builds an entry with its fields in the fixed order and without those that have no value.
function board(
  r: string,
  k: string,
  [view, edit, owner]: (StampedSecret | undefined)[],
  m: StampedMember | undefined,
  n: StampedName | undefined,
  unknown: Fields,
): MyBoard {
  const l: BoardLinks = {};
  if (view) l.view = view;
  if (edit) l.edit = edit;
  if (owner) l.owner = owner;
  const out: MyBoard = { r, k, l };
  if (m) out.m = m;
  if (n) out.n = n;
  return { ...out, ...unknown };
}

// latest returns the largest time in the links, the member and the name of a board, or -1 when
// nothing is left in it.
export function latest(x: MyBoard): number {
  return Math.max(-1, ...[x.l.view, x.l.edit, x.l.owner, x.m, x.n].map((v) => v?.[0] ?? -1));
}

function mergeAi(a: MyAi, b: MyAi): MyAi {
  return {
    c: a.c,
    x: later(a.x, b.x),
    n: larger(a.n, b.n),
    u: larger(a.u, b.u),
    at: Math.max(a.at, b.at),
    ...(a.off === true || b.off === true ? { off: true as const } : {}),
    ...mergeUnknown(a, b, AI_FIELDS),
  };
}

// later returns the value with the larger time; at the same time the larger text.
function later<T extends Stamped>(a: T, b: T): T;
function later<T extends Stamped>(a: T | undefined, b: T | undefined): T | undefined;
function later<T extends Stamped>(a: T | undefined, b: T | undefined): T | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a[0] !== b[0]) return a[0] > b[0] ? a : b;
  return larger(a, b);
}

// larger returns the value whose JSON text is larger, by UTF-16 code units.
function larger<T>(a: T, b: T): T {
  return a === b || JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}

// mergeUnknown merges every field that is not in known alone: the larger text, or the only one there
// is. The names are sorted. fromEntries and the spreads above define own fields, so a field called
// "__proto__" is an ordinary one.
function mergeUnknown(a: Fields, b: Fields, known: readonly string[]): Fields {
  const names = Object.keys(a).filter((name) => !known.includes(name));
  for (const name of Object.keys(b)) if (!known.includes(name) && !names.includes(name)) names.push(name);
  if (names.length === 0) return {};
  return Object.fromEntries(
    names.sort().map((name) => {
      if (!Object.hasOwn(a, name)) return [name, b[name]];
      if (!Object.hasOwn(b, name)) return [name, a[name]];
      return [name, larger(a[name], b[name])];
    }),
  );
}
