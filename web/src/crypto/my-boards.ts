// A person's own list of boards (PROTOCOL.md §9.3), sealed with a key that comes from the personal
// code. Only browsers read it. Two lists are merged in device/merge.ts.
import { isObject } from "../model/json";
import { MAX_MEMBER_NAME, MAX_ROOM_NAME } from "../model/types";
import { codePoints } from "../model/validate";
import { validConnectionId } from "./ai";
import { CryptoError } from "./errors";
import {
  isName,
  isSecret32,
  ListFullError,
  noneTwice,
  openRecord,
  padRecord,
  parseList,
  sealRecord,
} from "./record";
import { validRoomId, validShortId } from "./secrets";

const MAX_BOARDS = 200;
const MAX_GONE = 200;
export const MAX_AI = 20; // connected AI apps
const MAX_AI_NAME = 100;
export const MAX_ADDRESS = 2000; // code points of an AI app's return address

// A value with the time it was set (integer milliseconds). A tuple holds nothing else.
export type StampedSecret = [at: number, secret: string]; // b64u of 32 bytes, "" for a refused link
export type StampedMember = [at: number, memberId: string, name: string];
export type StampedName = [at: number, name: string];

export interface BoardLinks {
  view?: StampedSecret;
  edit?: StampedSecret;
  owner?: StampedSecret;
}

// The entries are in the form they are written. A field this app does not know stays in them, so
// that a rewritten list keeps what a newer app put there: change an entry with a spread.
export interface MyBoard {
  r: string; // room id
  k: string; // room key, b64u
  l: BoardLinks; // empty only when m or n is there
  m?: StampedMember; // missing until the person joined
  n?: StampedName; // name of the board
  [unknown: string]: unknown;
}

// GoneBoard is a room the person removed.
export interface GoneBoard {
  r: string;
  at: number;
  [unknown: string]: unknown;
}

// MyAi is one AI connection of the person.
export interface MyAi {
  c: string; // connection id
  x: StampedSecret; // manage secret, never ""
  n: string; // name of the AI app, may be ""
  u: string; // exact return address of the AI app, or ""
  at: number;
  off?: true; // it was disconnected
  [unknown: string]: unknown;
}

export interface MyBoards {
  v: 1;
  boards: MyBoard[];
  gone: GoneBoard[];
  ai: MyAi[];
  [unknown: string]: unknown;
}

// parseMyBoards reads the text of a list, with or without its spaces. Another version, another
// shape, an invalid entry or an id twice refuse the whole list: CryptoError("bad_blob") with a fixed
// reason that holds nothing of the text. The number limits are not checked here.
export function parseMyBoards(text: Uint8Array): MyBoards {
  const list = parseList(text);
  const { boards, gone, ai } = list;
  if (!Array.isArray(boards) || !boards.every(isMyBoard)) throw new CryptoError("bad_blob", "invalid boards");
  if (!Array.isArray(gone) || !gone.every(isGoneBoard)) throw new CryptoError("bad_blob", "invalid removed boards");
  if (!Array.isArray(ai) || !ai.every(isMyAi)) throw new CryptoError("bad_blob", "invalid connections");
  if (!noneTwice(boards.map((b) => b.r)) || !noneTwice(gone.map((g) => g.r)) || !noneTwice(ai.map((a) => a.c))) {
    throw new CryptoError("bad_blob", "an id is in it twice");
  }
  return list as MyBoards;
}

function isMyBoard(x: unknown): x is MyBoard {
  if (!isObject(x) || typeof x.r !== "string" || !validRoomId(x.r) || !isSecret32(x.k)) return false;
  if (!isLinks(x.l)) return false;
  if (x.m !== undefined && !isMember(x.m)) return false;
  if (x.n !== undefined && !(isStamped(x.n, 2) && isName(x.n[1], 0, MAX_ROOM_NAME))) return false;
  return Object.keys(x.l).length > 0 || x.m !== undefined || x.n !== undefined;
}

function isLinks(x: unknown): x is BoardLinks {
  return (
    isObject(x) &&
    Object.entries(x).every(
      ([role, link]) =>
        (role === "view" || role === "edit" || role === "owner") &&
        isStamped(link, 2) &&
        (link[1] === "" || isSecret32(link[1])),
    )
  );
}

// isMember: only a person's own member id, never the one of an API token.
function isMember(x: unknown): x is StampedMember {
  return isStamped(x, 3) && typeof x[1] === "string" && validShortId(x[1]) && isName(x[2], 1, MAX_MEMBER_NAME);
}

function isGoneBoard(x: unknown): x is GoneBoard {
  return isObject(x) && typeof x.r === "string" && validRoomId(x.r) && isTime(x.at);
}

function isMyAi(x: unknown): x is MyAi {
  return (
    isObject(x) &&
    typeof x.c === "string" &&
    validConnectionId(x.c) &&
    isStamped(x.x, 2) &&
    isSecret32(x.x[1]) &&
    isName(x.n, 0, MAX_AI_NAME) &&
    typeof x.u === "string" &&
    codePoints(x.u) <= MAX_ADDRESS &&
    isTime(x.at) &&
    (x.off === undefined || x.off === true)
  );
}

// isStamped reports whether x is a list of exactly length parts that starts with a time.
function isStamped(x: unknown, length: number): x is [number, ...unknown[]] {
  return Array.isArray(x) && x.length === length && isTime(x[0]);
}

// isTime reports whether x is an integer from 0 to 2^53 - 1.
function isTime(x: unknown): x is number {
  return Number.isSafeInteger(x) && (x as number) >= 0;
}

// fitMyBoards makes a list ready to be written: the oldest removed boards above 200, the oldest
// boards without a link above 200 boards and the oldest disconnected AI apps above 20 entries are left
// out. When it still has more than 200 boards or 20 AI apps it throws ListFullError; a board with a
// link is never dropped. The browser compares and keeps this list, not the one before it, or it would
// write the same change again and again.
export function fitMyBoards(list: MyBoards): MyBoards {
  const gone = withoutOldest(list.gone, list.gone.length - MAX_GONE, (g) => g.r, (g) => g.at);
  // A board without any link was removed (PROTOCOL.md §9.4 rule 3): no browser shows it, so the person
  // could not make room by removing it.
  const boards = withoutOldest(
    list.boards,
    list.boards.length - MAX_BOARDS,
    (b) => b.r,
    (b) => Math.max(b.m?.[0] ?? 0, b.n?.[0] ?? 0),
    (b) => Object.keys(b.l).length === 0,
  );
  const ai = withoutOldest(list.ai, list.ai.length - MAX_AI, (a) => a.c, (a) => a.at, (a) => a.off === true);
  if (boards.length > MAX_BOARDS || ai.length > MAX_AI) throw new ListFullError();
  return { ...list, boards, gone, ai };
}

// withoutOldest leaves out up to count of the entries that may go, the smallest time first (same time:
// the smaller id first), and keeps the order of the others.
function withoutOldest<T>(
  entries: readonly T[],
  count: number,
  id: (e: T) => string,
  time: (e: T) => number,
  mayGo: (e: T) => boolean = () => true,
): T[] {
  if (count <= 0) return [...entries];
  const oldest = entries.filter(mayGo).sort((a, b) => time(a) - time(b) || (id(a) < id(b) ? -1 : 1));
  const out = new Set(oldest.slice(0, count));
  return entries.filter((e) => !out.has(e));
}

// formatMyBoards writes the JSON text of fitMyBoards(list). A list that is over a limit throws
// ListFullError, one that parseMyBoards would refuse bad_blob.
export function formatMyBoards(list: MyBoards): string {
  // Read back what is written: this checks every entry and repairs text no reader may see (§4.2).
  const text = JSON.stringify(parseMyBoards(new TextEncoder().encode(JSON.stringify(fitMyBoards(list)))));
  padRecord("my-boards", text); // only to check the length
  return text;
}

// sealMyBoards writes and encrypts a list with the key of the personal code; id is the record id. It
// throws what formatMyBoards throws.
export async function sealMyBoards(key: CryptoKey, id: string, list: MyBoards): Promise<string> {
  return sealRecord(key, id, "my-boards", formatMyBoards(list));
}

// openMyBoards decrypts and reads a list with the key of the personal code.
export async function openMyBoards(key: CryptoKey, id: string, blob: string): Promise<MyBoards> {
  return parseMyBoards(await openRecord(key, id, "my-boards", blob));
}
