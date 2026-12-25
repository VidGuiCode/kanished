// Rooms on this device (FR-ROOM-04, FR-UI-01 "Rooms on this device", P2-03): the rooms this
// browser can open without a link, stored in localStorage under "kanished.rooms.v1" as a JSON
// array. The stored link holds the room key and secret — that is what makes opening without a
// link possible; the list on the start page says so in one muted line. Every access is in
// try/catch: when storage is missing or blocked (private mode, disabled), the functions report
// "not available" / return false and never throw to the caller. saveRoom, updateRoom and removeRoom are
// what the person does: with a personal code they note the change for the list of their boards first
// (device/code.ts noteRoom). changeRooms is what the list does here, and notes nothing. It and the …Now
// functions are called only inside inStorage (device/run.ts), for a change that belongs together with others.
import { isObject, wellFormed } from "../model/json";
import { parseLink } from "../crypto/link";
import { newId, validRoomId, validShortId } from "../crypto/secrets";
import { noteRoom } from "./code";
import { inStorage } from "./run";

export type DeviceRole = "view" | "edit" | "owner";

export interface DeviceRoom {
  roomId: string; // 22 chars b64u
  host: string; // origin, e.g. "https://board.example.com"
  link: string; // full link incl. fragment, of the highest role opened on this device
  role: DeviceRole; // role of `link`
  name: string; // last known room name, "" if not known yet (display only)
  memberId: string; // this device's member id in this room (11 chars b64u)
  memberName: string; // "" until the person joined (viewers stay "")
  joined: boolean; // member.joined for memberId was stored (edit/owner only)
  ownerKeySaved: boolean; // owner copied, scanned or downloaded the owner key (P2-04)
  ownerKeyReminderOff: boolean; // owner dismissed the reminder (P2-04)
  addedAt: number; // ms
  lastOpenedAt: number; // ms; 0: it came with a list and was not opened here yet
}

export type RoomPatch = Partial<Omit<DeviceRoom, "roomId">>;

export const ROOMS_KEY = "kanished.rooms.v1";
const LEGACY_PREFIX = "kanished.member."; // Phase 1 per-room member id, adopted once (P2-03)

// ls returns localStorage when the global exists and accessing it does not throw, else null.
function ls(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

// storageAvailable reports whether localStorage exists and accepts a write+remove probe.
export function storageAvailable(): boolean {
  const s = ls();
  if (s === null) return false;
  try {
    s.setItem("kanished.probe", "1");
    s.removeItem("kanished.probe");
    return true;
  } catch {
    return false;
  }
}

function readRaw(): string | null {
  const s = ls();
  if (s === null) return null;
  try {
    return s.getItem(ROOMS_KEY);
  } catch {
    return null;
  }
}

function writeRaw(v: string): boolean {
  const s = ls();
  if (s === null) return false;
  try {
    s.setItem(ROOMS_KEY, v);
    return true;
  } catch {
    return false;
  }
}

function isDeviceRole(r: unknown): r is DeviceRole {
  return r === "view" || r === "edit" || r === "owner";
}

// parseEntry validates one stored entry. Missing ownerKey… booleans default to false (records
// written before P2-04). Returns null for anything invalid — such entries are skipped on read.
function parseEntry(r: unknown): DeviceRoom | null {
  if (!isObject(r)) return null;
  if (typeof r.roomId !== "string" || !validRoomId(r.roomId)) return null;
  if (typeof r.host !== "string" || r.host === "") return null;
  if (typeof r.link !== "string") return null;
  let parsed;
  try {
    parsed = parseLink(r.link);
  } catch {
    return null;
  }
  if (parsed.roomId !== r.roomId || parsed.host !== r.host) return null;
  if (!isDeviceRole(r.role)) return null;
  if (typeof r.name !== "string") return null;
  if (typeof r.memberId !== "string" || !validShortId(r.memberId)) return null;
  if (typeof r.memberName !== "string") return null;
  if (typeof r.joined !== "boolean") return null;
  if (typeof r.addedAt !== "number" || typeof r.lastOpenedAt !== "number") return null;
  return {
    roomId: r.roomId,
    host: r.host,
    link: r.link,
    role: r.role,
    name: r.name,
    memberId: r.memberId,
    memberName: r.memberName,
    joined: r.joined,
    ownerKeySaved: r.ownerKeySaved === true,
    ownerKeyReminderOff: r.ownerKeyReminderOff === true,
    addedAt: r.addedAt,
    lastOpenedAt: r.lastOpenedAt,
  };
}

function readAll(): DeviceRoom[] {
  const raw = readRaw();
  if (raw === null) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(raw);
  } catch {
    return []; // invalid JSON reads as no rooms
  }
  if (!Array.isArray(arr)) return [];
  const out: DeviceRoom[] = [];
  for (const x of arr) {
    const e = parseEntry(x);
    if (e !== null) out.push(e);
  }
  return out;
}

// compareNames is the order in which a person looks for a name: "Board 2" before "Board 10".
export function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}

// listRooms returns the stored rooms, the one opened last first; [] on any error. One that was not opened yet
// counts from the time it was put into the list, so that a new board of another device is not at the end.
export function listRooms(): DeviceRoom[] {
  try {
    // Boards that came with a list can all have the same time.
    const time = (r: DeviceRoom): number => r.lastOpenedAt || r.addedAt;
    return readAll().sort((a, b) => time(b) - time(a) || compareNames(a.name, b.name));
  } catch {
    return [];
  }
}

// getRoom returns the stored record of roomId, or null.
export function getRoom(roomId: string): DeviceRoom | null {
  try {
    return readAll().find((r) => r.roomId === roomId) ?? null;
  } catch {
    return null;
  }
}

// replaceRoom writes all rooms after the person changed one of them from before to after (null: it is
// not there). byLink: the person opened it by a link.
function replaceRoom(all: DeviceRoom[], before: DeviceRoom | null, after: DeviceRoom | null, byLink: boolean): boolean {
  const undo = noteRoom(before, after, byLink);
  if (undo === null) return false;
  if (writeRaw(JSON.stringify(all))) return true;
  undo();
  return false;
}

// changeRooms changes the rooms as the person's list says: in one write, which is left out when nothing
// changes. Returns false when storage fails, also when the rooms cannot be read: change is not called
// then, because "no rooms" would be a wrong answer.
export function changeRooms(change: (rooms: DeviceRoom[]) => DeviceRoom[]): boolean {
  try {
    const s = ls();
    if (s === null) return false;
    s.getItem(ROOMS_KEY); // throws when storage is blocked
    const all = readAll();
    const text = JSON.stringify(change(all).filter((r) => parseEntry(r) !== null));
    return text === JSON.stringify(all) || writeRaw(text);
  } catch {
    return false;
  }
}

// saveRoom inserts or replaces the record by roomId. The answer is false when the entry is invalid or
// storage fails. Neither it nor updateRoom or removeRoom ever rejects.
export const saveRoom = (room: DeviceRoom): Promise<boolean> => inStorage(() => saveRoomNow(room));

export function saveRoomNow(room: DeviceRoom): boolean {
  try {
    if (parseEntry(room) === null) return false;
    const all = readAll();
    const before = all.find((r) => r.roomId === room.roomId) ?? null;
    const after = wellFormed(room); // the names are sent again with the presence
    return replaceRoom([...all.filter((r) => r.roomId !== room.roomId), after], before, after, false);
  } catch {
    return false;
  }
}

// updateRoom patches the stored record of roomId (roomId itself cannot change). byLink: the person has
// just opened the room by a link. The answer is false when there is no record or storage fails.
export const updateRoom = (roomId: string, patch: RoomPatch, byLink?: boolean): Promise<boolean> =>
  inStorage(() => updateRoomNow(roomId, patch, byLink));

export function updateRoomNow(roomId: string, patch: RoomPatch, byLink = false): boolean {
  try {
    const all = readAll();
    const before = all.find((r) => r.roomId === roomId);
    if (before === undefined) return false;
    const after = wellFormed({ ...before, ...patch, roomId });
    if (parseEntry(after) === null) return false;
    return replaceRoom(all.map((r) => (r === before ? after : r)), before, after, byLink);
  } catch {
    return false;
  }
}

// removeRoom deletes the record of roomId. The answer is false when storage fails.
export const removeRoom = (roomId: string): Promise<boolean> => inStorage(() => removeRoomNow(roomId));

export function removeRoomNow(roomId: string): boolean {
  try {
    const all = readAll();
    const before = all.find((r) => r.roomId === roomId) ?? null;
    return replaceRoom(all.filter((r) => r.roomId !== roomId), before, null, false);
  } catch {
    return false;
  }
}

// roleRank orders roles by power: view 0, edit 1, owner 2.
export function roleRank(r: DeviceRole): number {
  return r === "view" ? 0 : r === "edit" ? 1 : 2;
}

// newMemberId returns a fresh member id for this device: b64u of 8 random bytes (11 chars).
export function newMemberId(): string {
  return newId(8);
}

// adoptLegacyMemberId returns the Phase 1 member id stored under "kanished.member.<roomId>" and
// deletes that key, so the adoption happens exactly once. Returns null when there is none, the
// value is invalid, or storage is unavailable.
export function adoptLegacyMemberId(roomId: string): string | null {
  const s = ls();
  if (s === null) return null;
  try {
    const v = s.getItem(LEGACY_PREFIX + roomId);
    s.removeItem(LEGACY_PREFIX + roomId);
    if (v === null || !validShortId(v)) return null;
    return v;
  } catch {
    return null;
  }
}
