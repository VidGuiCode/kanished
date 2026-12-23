// Rooms on this device (FR-ROOM-04, FR-UI-01 "Rooms on this device", P2-03): the rooms this
// browser can open without a link, stored in localStorage under "kanished.rooms.v1" as a JSON
// array. The stored link holds the room key and secret — that is what makes opening without a
// link possible; the list on the start page says so in one muted line. Every access is in
// try/catch: when storage is missing or blocked (private mode, disabled), the functions report
// "not available" / return false and never throw to the caller.
import { wellFormed } from "../model/json";
import { parseLink } from "../crypto/link";
import { newId, validRoomId, validShortId } from "../crypto/secrets";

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
  lastOpenedAt: number; // ms
}

const KEY = "kanished.rooms.v1";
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
    return s.getItem(KEY);
  } catch {
    return null;
  }
}

function writeRaw(v: string): boolean {
  const s = ls();
  if (s === null) return false;
  try {
    s.setItem(KEY, v);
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
function parseEntry(x: unknown): DeviceRoom | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const r = x as Record<string, unknown>;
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

// listRooms returns the stored rooms, lastOpenedAt descending; [] on any error.
export function listRooms(): DeviceRoom[] {
  try {
    return readAll().sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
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

// saveRoom inserts or replaces the record by roomId. Returns false when the entry is invalid or
// storage fails.
export function saveRoom(room: DeviceRoom): boolean {
  try {
    if (parseEntry(room) === null) return false;
    const all = readAll().filter((r) => r.roomId !== room.roomId);
    all.push(wellFormed(room)); // the names are sent again with the presence
    return writeRaw(JSON.stringify(all));
  } catch {
    return false;
  }
}

// updateRoom patches the stored record of roomId (roomId itself cannot change). Returns false
// when there is no record or storage fails.
export function updateRoom(roomId: string, patch: Partial<Omit<DeviceRoom, "roomId">>): boolean {
  try {
    const all = readAll();
    const i = all.findIndex((r) => r.roomId === roomId);
    if (i < 0) return false;
    const merged = wellFormed({ ...all[i], ...patch, roomId }) as DeviceRoom;
    if (parseEntry(merged) === null) return false;
    all[i] = merged;
    return writeRaw(JSON.stringify(all));
  } catch {
    return false;
  }
}

// removeRoom deletes the record of roomId. Returns false when storage fails.
export function removeRoom(roomId: string): boolean {
  try {
    const all = readAll().filter((r) => r.roomId !== roomId);
    return writeRaw(JSON.stringify(all));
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
