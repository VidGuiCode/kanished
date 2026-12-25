// Rooms on this device (FR-ROOM-04, FR-UI-01 "Rooms on this device", P2-03): the rooms this
// browser can open without a link, stored in localStorage under "kanished.rooms.v1" as a JSON
// array. The stored link holds the room key and secret — that is what makes opening without a
// link possible; the list on the start page says so in one muted line. Every access is in
// try/catch: when storage is missing or blocked (private mode, disabled), the functions report
// "not available" / return false and never throw to the caller. saveRoom, updateRoom and removeRoom are
// what the person does: with a personal code they note the change for the list of their boards first
// (device/code.ts noteRoom). changeRooms is what the list does here, and notes nothing. It and the …Now
// functions are called only inside inStorage (device/run.ts), for a change that belongs together with others.
import { isStr, tryJson, wellFormed } from "../model/json";
import { isBool, oneOf, pick, type Check, type Fields } from "../model/shape";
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

// withStorage runs f with localStorage, and returns failed when there is none or it refuses.
function withStorage<T>(failed: T, f: (s: Storage) => T): T {
  try {
    return typeof localStorage === "undefined" ? failed : f(localStorage);
  } catch {
    return failed;
  }
}

// storageAvailable reports whether localStorage exists and accepts a write+remove probe.
export function storageAvailable(): boolean {
  return withStorage(false, (s) => {
    s.setItem("kanished.probe", "1");
    s.removeItem("kanished.probe");
    return true;
  });
}

const readRaw = (): string | null => withStorage(null, (s) => s.getItem(ROOMS_KEY));

function writeRaw(v: string): boolean {
  return withStorage(false, (s) => {
    s.setItem(ROOMS_KEY, v);
    return true;
  });
}

const isNumber: Check = (v) => typeof v === "number";

const entry: Fields<Omit<DeviceRoom, "ownerKeySaved" | "ownerKeyReminderOff">> = {
  roomId: validRoomId,
  host: (v) => isStr(v) && v !== "",
  link: isStr,
  role: oneOf("view", "edit", "owner"),
  name: isStr,
  memberId: validShortId,
  memberName: isStr,
  joined: isBool,
  addedAt: isNumber,
  lastOpenedAt: isNumber,
};

// parseEntry validates one stored entry. Missing ownerKey… booleans default to false (records
// written before P2-04). Returns null for anything invalid — such entries are skipped on read.
function parseEntry(r: unknown): DeviceRoom | null {
  const room = pick(r, entry);
  if (room === null) return null;
  try {
    const { roomId, host } = parseLink(room.link);
    if (roomId !== room.roomId || host !== room.host) return null;
  } catch {
    return null;
  }
  const { ownerKeySaved, ownerKeyReminderOff } = r as DeviceRoom;
  return { ...room, ownerKeySaved: ownerKeySaved === true, ownerKeyReminderOff: ownerKeyReminderOff === true };
}

function readAll(): DeviceRoom[] {
  const all = tryJson(readRaw() ?? ""); // invalid JSON reads as no rooms
  return Array.isArray(all) ? all.map(parseEntry).filter((r) => r !== null) : [];
}

// roomTitle is the room name, or "Unnamed room" when it is not known yet.
export function roomTitle(name: string): string {
  return name || "Unnamed room";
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

// lastName is the name of the person in the room that was opened last, or "" when this browser knows none.
export function lastName(): string {
  return listRooms().find((r) => r.memberName !== "")?.memberName ?? "";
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
  return withStorage(false, (s) => {
    s.getItem(ROOMS_KEY); // throws when storage is blocked
    const all = readAll();
    const text = JSON.stringify(change(all).filter((r) => parseEntry(r) !== null));
    return text === JSON.stringify(all) || writeRaw(text);
  });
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
  return withStorage(null, (s) => {
    const v = s.getItem(LEGACY_PREFIX + roomId);
    s.removeItem(LEGACY_PREFIX + roomId);
    return validShortId(v) ? v : null;
  });
}
