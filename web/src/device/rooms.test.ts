import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import { b64u } from "../crypto/b64u";
import {
  adoptLegacyMemberId,
  changeRooms,
  getRoom,
  listRooms,
  newMemberId,
  removeRoom,
  roleRank,
  saveRoom,
  storageAvailable,
  updateRoom,
} from "./rooms";
import type { DeviceRoom } from "./rooms";

const ROOM_A = "AAAAAAAAAAAAAAAAAAAAAA";
const ROOM_B = "AQIDBAUGBwgJCgsMDQ4PEA";
const KEY32 = new Uint8Array(32).fill(7);
const SECRET32 = new Uint8Array(32).fill(9);

function linkOf(roomId: string, host = "http://localhost:8080"): string {
  return formatLink({ host, roomId, key: KEY32, secret: SECRET32 });
}

function room(over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId: ROOM_A,
    host: "http://localhost:8080",
    link: linkOf(ROOM_A),
    role: "owner",
    name: "Alpha",
    memberId: "BBBBBBBBBBB",
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1000,
    lastOpenedAt: 2000,
    ...over,
  };
}

describe("device/rooms", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("storageAvailable is true with a working localStorage", () => {
    expect(storageAvailable()).toBe(true);
  });

  it("save → get → list in lastOpenedAt descending order; save replaces by roomId", async () => {
    expect(listRooms()).toEqual([]);
    expect(await saveRoom(room({ roomId: ROOM_A, lastOpenedAt: 2000 }))).toBe(true);
    expect(await saveRoom(room({ roomId: ROOM_B, host: "http://localhost:8080", link: linkOf(ROOM_B), name: "Beta", lastOpenedAt: 3000 }))).toBe(true);
    expect(listRooms().map((r) => r.roomId)).toEqual([ROOM_B, ROOM_A]);
    expect(getRoom(ROOM_A)?.name).toBe("Alpha");
    // Replace: same roomId, new name, no duplicate.
    expect(await saveRoom(room({ roomId: ROOM_A, name: "Alpha 2", lastOpenedAt: 4000 }))).toBe(true);
    expect(listRooms().map((r) => r.roomId)).toEqual([ROOM_A, ROOM_B]);
    expect(getRoom(ROOM_A)?.name).toBe("Alpha 2");
    expect(JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]")).toHaveLength(2);
  });

  it("rooms with the same time go by their names, as a person counts", () => {
    const ids = [ROOM_A, ROOM_B, "CQIDBAUGBwgJCgsMDQ4PEA"];
    ["Prüfung 10", "Übung", "Prüfung 2"].forEach((name, i) => saveRoom(room({ roomId: ids[i], link: linkOf(ids[i] ?? ""), name })));
    expect(listRooms().map((r) => r.name)).toEqual(["Prüfung 2", "Prüfung 10", "Übung"]);
  });

  it("a room that was not opened here yet counts from the time it was added", async () => {
    const ids = [ROOM_A, ROOM_B, "CQIDBAUGBwgJCgsMDQ4PEA"];
    const add = (i: number, name: string, addedAt: number, lastOpenedAt: number): Promise<unknown> => saveRoom(room({ roomId: ids[i], link: linkOf(ids[i] ?? ""), name, addedAt, lastOpenedAt }));
    await add(0, "Opened", 1, 2000);
    await add(1, "Old", 1000, 0);
    await add(2, "New", 3000, 0);
    expect(listRooms().map((r) => r.name)).toEqual(["New", "Opened", "Old"]);
  });

  it("cleans a broken character in a stored name, which is sent with the presence (P2-FIX-58)", async () => {
    await saveRoom(room({ name: "Board \ud83d", memberName: "Ana \ud83d" }));
    expect(getRoom(ROOM_A)).toMatchObject({ name: "Board \ufffd", memberName: "Ana \ufffd" });
    await updateRoom(ROOM_A, { memberName: "Bo \ud83d" });
    expect(getRoom(ROOM_A)?.memberName).toBe("Bo \ufffd");
  });

  it("updateRoom patches fields and keeps roomId; unknown room → false", async () => {
    await saveRoom(room());
    expect(await updateRoom(ROOM_A, { name: "Renamed", lastOpenedAt: 5000, ownerKeySaved: true })).toBe(true);
    const r = getRoom(ROOM_A);
    expect(r?.name).toBe("Renamed");
    expect(r?.lastOpenedAt).toBe(5000);
    expect(r?.ownerKeySaved).toBe(true);
    expect(r?.roomId).toBe(ROOM_A);
    expect(await updateRoom("CCCCCCCCCCCCCCCCCCCCCC", { name: "x" })).toBe(false);
  });

  it("removeRoom deletes only that record", async () => {
    await saveRoom(room({ roomId: ROOM_A }));
    await saveRoom(room({ roomId: ROOM_B, link: linkOf(ROOM_B) }));
    expect(await removeRoom(ROOM_A)).toBe(true);
    expect(getRoom(ROOM_A)).toBeNull();
    expect(getRoom(ROOM_B)).not.toBeNull();
  });

  it("a damaged list that holds a room twice: save keeps one, remove keeps none (P4-FIX-01)", async () => {
    const other = room({ roomId: ROOM_B, link: linkOf(ROOM_B) });
    const twice = JSON.stringify([other, room({ name: "One" }), room({ name: "Two" })]);
    localStorage.setItem("kanished.rooms.v1", twice);
    expect(await saveRoom(room({ name: "New" }))).toBe(true);
    expect(listRooms().map((r) => r.name).sort()).toEqual(["Alpha", "New"]);
    localStorage.setItem("kanished.rooms.v1", twice);
    expect(await removeRoom(ROOM_A)).toBe(true);
    expect(listRooms().map((r) => r.roomId)).toEqual([ROOM_B]);
  });

  it("invalid JSON reads as []; non-array reads as []", () => {
    localStorage.setItem("kanished.rooms.v1", "{not json");
    expect(listRooms()).toEqual([]);
    localStorage.setItem("kanished.rooms.v1", '{"a":1}');
    expect(listRooms()).toEqual([]);
  });

  it("entries with a missing field, a bad role or a mismatched link are skipped", () => {
    const good = room();
    const raw = [
      good,
      { ...room(), roomId: undefined }, // missing field
      { ...room(), role: "admin" }, // bad role
      { ...room(), link: linkOf(ROOM_B) }, // link room id mismatch
      { ...room(), link: "not a link" }, // unparsable link
      { ...room(), memberId: "short" }, // bad member id
      "string",
      null,
    ];
    localStorage.setItem("kanished.rooms.v1", JSON.stringify(raw));
    const all = listRooms();
    expect(all).toHaveLength(1);
    expect(all[0]?.roomId).toBe(ROOM_A);
  });

  it("missing ownerKey… fields default to false", () => {
    const r = room();
    const raw = JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
    delete raw.ownerKeySaved;
    delete raw.ownerKeyReminderOff;
    localStorage.setItem("kanished.rooms.v1", JSON.stringify([raw]));
    const got = getRoom(ROOM_A);
    expect(got?.ownerKeySaved).toBe(false);
    expect(got?.ownerKeyReminderOff).toBe(false);
  });

  it("saveRoom refuses an invalid entry", async () => {
    expect(await saveRoom({ ...room(), role: "admin" as never })).toBe(false);
    expect(listRooms()).toEqual([]);
  });

  it("setItem throwing → save/update/remove return false, list reads []", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
      clear: () => {},
    });
    expect(storageAvailable()).toBe(false);
    expect(await saveRoom(room())).toBe(false);
    expect(await updateRoom(ROOM_A, { name: "x" })).toBe(false);
    expect(await removeRoom(ROOM_A)).toBe(false);
    expect(listRooms()).toEqual([]);
    expect(getRoom(ROOM_A)).toBeNull();
    expect(adoptLegacyMemberId(ROOM_A)).toBeNull();
  });

  it("the localStorage getter throwing → storageAvailable() === false", async () => {
    vi.stubGlobal("localStorage", undefined);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied");
      },
    });
    expect(storageAvailable()).toBe(false);
    expect(listRooms()).toEqual([]);
    expect(await saveRoom(room())).toBe(false);
  });

  it("changeRooms writes once, only when something changed, and only valid entries", async () => {
    await saveRoom(room());
    const set = vi.spyOn(Storage.prototype, "setItem");
    try {
      expect(changeRooms((rooms) => rooms.map((r) => ({ ...r })))).toBe(true);
      expect(set).not.toHaveBeenCalled();
      const beta = room({ roomId: ROOM_B, link: linkOf(ROOM_B), name: "Beta", lastOpenedAt: 1 });
      expect(changeRooms((rooms) => [...rooms, beta, { ...beta, role: "admin" as never }])).toBe(true);
      expect(set).toHaveBeenCalledTimes(1);
      expect(listRooms().map((r) => r.name)).toEqual(["Alpha", "Beta"]);
      expect(changeRooms(() => { throw new Error("x"); })).toBe(false);
      set.mockImplementation(() => { throw new Error("full"); });
      expect(changeRooms(() => [])).toBe(false);
      expect(listRooms()).toHaveLength(2);
    } finally {
      set.mockRestore();
    }
    // Rooms that cannot be read are not "no rooms".
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("denied"); } });
    const change = vi.fn(() => []);
    expect(changeRooms(change)).toBe(false);
    expect(change).not.toHaveBeenCalled();
    vi.stubGlobal("localStorage", undefined);
    expect(changeRooms(change)).toBe(false);
  });

  it("roleRank orders view < edit < owner", () => {
    expect(roleRank("view")).toBeLessThan(roleRank("edit"));
    expect(roleRank("edit")).toBeLessThan(roleRank("owner"));
    expect(roleRank("view")).toBe(0);
    expect(roleRank("edit")).toBe(1);
    expect(roleRank("owner")).toBe(2);
  });

  it("newMemberId returns 11 b64u chars and unique values", () => {
    const a = newMemberId();
    const b = newMemberId();
    expect(a).toHaveLength(11);
    expect(/^[A-Za-z0-9_-]{11}$/.test(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("adoptLegacyMemberId returns the Phase 1 id once and deletes the key", () => {
    localStorage.setItem(`kanished.member.${ROOM_A}`, "DDDDDDDDDDD");
    expect(adoptLegacyMemberId(ROOM_A)).toBe("DDDDDDDDDDD");
    expect(localStorage.getItem(`kanished.member.${ROOM_A}`)).toBeNull();
    // Adopted once: the second call finds nothing.
    expect(adoptLegacyMemberId(ROOM_A)).toBeNull();
    // Invalid legacy value → null, key still deleted.
    localStorage.setItem(`kanished.member.${ROOM_B}`, "no");
    expect(adoptLegacyMemberId(ROOM_B)).toBeNull();
    expect(localStorage.getItem(`kanished.member.${ROOM_B}`)).toBeNull();
  });

  it("round-trips a record with a derived link (host normalised)", async () => {
    const link = linkOf(ROOM_A, "https://Board.Example.COM:8443");
    expect(await saveRoom(room({ link, host: "https://board.example.com:8443" }))).toBe(true);
    expect(getRoom(ROOM_A)?.link).toBe(link);
    expect(b64u(KEY32)).toHaveLength(43);
  });
});
