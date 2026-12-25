// What this browser keeps of the personal code (PROTOCOL.md §9.5), in localStorage under
// "kanished.code.v1": the code, its own copy of the person's list, the changes that are not in the list
// yet, and what stays on this device. device/rooms.ts notes every change of a room here before it writes
// the room, so a closed tab or a lost connection leaves the change for the next sync. The functions here that
// change the store are called only inside inStorage (device/run.ts).
import { parseMyBoards } from "../crypto/my-boards";
import type { MyBoards } from "../crypto/my-boards";
import { newId } from "../crypto/secrets";
import { isObject } from "../model/json";
import { EMPTY, missing, noteInto, ROLES } from "./code-rules";
import { DeviceError } from "./errors";
import type { DeviceRoom } from "./rooms";

export const CODE_KEY = "kanished.code.v1";
export const CHANGED = "kanished.changed"; // the event of noteChange

export interface CodeStore {
  v: 1;
  // A random name for the list, only in this browser. It stays when the same list gets a new code. With it a
  // page that shows one list never changes another one that a second tab took into use.
  id: string;
  code?: string; // the code in use, as formatCode gives it
  saved: boolean; // the person has copied, downloaded or confirmed the code; else the app reminds them
  next?: string; // a new code that the server has not confirmed: the first one, or one in place of code
  nextAt?: number; // when the last request that makes the first list was sent
  ended?: true; // the server does not have the list any more: code and next are gone, nothing is sent
  // The code of a list that ended before the person had saved it. The server can be wrong (a clock that jumped, an
  // old backup), and nobody else has this code, so it stays readable until another code is in use (P3-REVIEW).
  unsaved?: string;
  refused?: string; // error code: the server refused the last new code, which does not work
  list: MyBoards; // the list as it was at the last sync
  // Changes that are not in the list yet, in the form of a list, but the times mean something else: each
  // is the largest time this browser knew for the value when it was changed (0: none), and it never goes
  // to the server. A room is in boards, with the changed values only, or in gone. A link [at, ""] says
  // that the link known at that time was refused.
  todo: MyBoards;
  // What of todo went to the server with the last write, with the times it got, until the answer is here. When
  // it gets lost, the next sync sees by it which values in the list are from this browser.
  sending?: MyBoards;
  only: string[]; // ids of the rooms and the AI connections that stay on this device
}

// readCode returns what is stored, or null when there is nothing or text that is no JSON object. What a
// newer version wrote throws list_newer, so that this version never writes over it.
export function readCode(): CodeStore | null {
  const raw = readRaw();
  let x: unknown = null;
  try {
    x = JSON.parse(raw ?? "null");
  } catch {
    // damaged beyond reading: nothing in it can be saved
  }
  if (!isObject(x)) return null;
  const isText = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
  if (
    x.v !== 1 || typeof x.id !== "string" || typeof x.saved !== "boolean" || !isText(x.code) || !isText(x.next) || !isText(x.refused) || !isText(x.unsaved) ||
    (x.nextAt !== undefined && !Number.isSafeInteger(x.nextAt)) || (x.ended !== undefined && x.ended !== true) ||
    !Array.isArray(x.only) || !x.only.every((id) => typeof id === "string")
  ) {
    throw new DeviceError("list_newer");
  }
  const { id, saved, only, sending } = x;
  return { ...x, v: 1, id, saved, only, list: parse(x.list), todo: parse(x.todo), ...(sending !== undefined && { sending: parse(sending) }) };
}

function parse(list: unknown): MyBoards {
  try {
    return parseMyBoards(new TextEncoder().encode(JSON.stringify(list)));
  } catch {
    throw new DeviceError("list_newer");
  }
}

function readRaw(): string | null {
  try {
    return localStorage.getItem(CODE_KEY);
  } catch {
    throw new DeviceError("code_storage");
  }
}

function write(store: CodeStore): void {
  try {
    localStorage.setItem(CODE_KEY, JSON.stringify(store));
  } catch {
    throw new DeviceError("code_storage");
  }
}

// changeCode reads what is stored now, applies change and writes it back. When nothing is stored, change gets a
// store without a code. Only inside inStorage no other tab writes in between.
export function changeCode(change: (store: CodeStore) => void): void {
  const store = readCode() ?? { v: 1, id: newId(8), saved: false, list: EMPTY, todo: EMPTY, only: [] };
  change(store);
  write(store);
}

// forgetCode removes the code and everything that belongs to it from this browser. The rooms stay.
export function forgetCode(): void {
  try {
    localStorage.removeItem(CODE_KEY);
  } catch {
    throw new DeviceError("code_storage");
  }
}

// CodeUse says how this browser uses a code. "pending": the first one is not confirmed by the server.
// "ended": the server does not have the list any more.
export type CodeUse = "off" | "on" | "pending" | "ended";

export function useOf(store: CodeStore | null): CodeUse {
  if (store?.code !== undefined) return "on";
  if (store?.next !== undefined) return "pending";
  return store?.ended === true ? "ended" : "off";
}

// staysHere reports whether a room or an AI connection stays on this device while a code is in use. It
// throws what readCode throws: who asks before sending something must not guess.
export function staysHere(id: string): boolean {
  return readCode()?.only.includes(id) === true;
}

// noteRoom notes a change of a room for the next sync, before the room itself is written. before is null
// for a new room, after for a removed one; byLink: the person opened it by a link. It returns a function
// that takes the note back when the room cannot be written, and null when the note could not be saved and
// the change would never reach the list without it: then the room must not be written either. Without a
// code there is nothing to note. A store that cannot be read never keeps a room from being saved.
export function noteRoom(before: DeviceRoom | null, after: DeviceRoom | null, byLink: boolean): (() => void) | null {
  const nothing = (): void => {};
  if (!byLink && isSame(before, after)) return nothing;
  let raw: string | null;
  let store: CodeStore | null;
  try {
    raw = readRaw();
    store = readCode();
  } catch {
    return nothing;
  }
  if (raw === null || store === null || useOf(store) === "off") return nothing;
  if ((after ?? before)?.host !== location.origin) return nothing;
  const old = raw;
  const next = noteInto(store, before, after, byLink);
  if (next === store) return nothing;
  try {
    write(next);
  } catch {
    return isFoundBySync(store, before, after) ? nothing : null;
  }
  queueMicrotask(noteChange); // when the room is written too
  return () => {
    try {
      localStorage.setItem(CODE_KEY, old);
    } catch {
      // the text was there a moment ago
    }
  };
}

// isFoundBySync reports whether the next sync finds a change that is not noted by itself: a new room or a
// link of a higher role, when missing would send it.
function isFoundBySync(store: CodeStore, before: DeviceRoom | null, after: DeviceRoom | null): boolean {
  if (after === null || (before !== null && ROLES.indexOf(after.role) >= ROLES.indexOf(before.role))) return false;
  return missing(store.list, [after], store).length > 0;
}

// isSame reports whether nothing changed that the list has.
function isSame(a: DeviceRoom | null, b: DeviceRoom | null): boolean {
  if (a === null || b === null) return a === b;
  return a.link === b.link && a.name === b.name && a.joined === b.joined && a.memberId === b.memberId && a.memberName === b.memberName;
}

// noteChange tells this page that there is something new to sync. Other tabs get a "storage" event.
export function noteChange(): void {
  window.dispatchEvent(new Event(CHANGED));
}
