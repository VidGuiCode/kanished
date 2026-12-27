// @vitest-environment node
// node env because the test seals real blobs with WebCrypto (the jsdom-realm Uint8Array breaks
// Node's crypto; see docs/CONVENTIONS.md §Gotchas).
import { describe, expect, it, vi } from "vitest";
import { importKey, open, seal } from "../crypto/aead";
import type { Link } from "../crypto/link";
import { newId, newKey, newSecret } from "../crypto/secrets";
import { ApiClient, ApiError } from "../api/client";
import type { RoomInfo } from "../api/client";
import { encryptPayload } from "../model/codec";
import { limitsOf } from "../model/reducer";
import { serializeState } from "../model/snapshot";
import type { Envelope, Payload } from "../model/types";
import { RoomSession } from "./session";
import type { SessionEvent } from "./session";
import type { EventStreamOptions } from "../sync/stream";
import { decodePresence } from "../sync/presence";
import type { PresenceDoc } from "../sync/presence";
import { waitUntil } from "../testutil/wait";

// The session decrypts every event with its own WebCrypto call, one after the other, and a busy
// machine adds milliseconds to each call: a test with 1000 events then ran past its 5 s timeout
// (P2-FIX-26). Decryption is a pure function of key, room and blob, so the same blob is decrypted
// for real once per session key and its result (payload or error) is reused for the copies that
// pushN stores. Every distinct blob still goes through the real decryptEnvelope, and each call
// gets its own copy of the payload, as a real decrypt would give.
vi.mock("../model/codec", async (importOriginal) => {
  const real = await importOriginal<typeof import("../model/codec")>();
  const cache = new WeakMap<CryptoKey, Map<string, Promise<Payload>>>();
  return {
    ...real,
    decryptEnvelope(key: CryptoKey, roomId: string, env: Envelope): Promise<Payload> {
      let byBlob = cache.get(key);
      if (byBlob === undefined) {
        byBlob = new Map();
        cache.set(key, byBlob);
      }
      const id = `${roomId}/${env.blob}`;
      let result = byBlob.get(id);
      if (result === undefined) {
        result = real.decryptEnvelope(key, roomId, env);
        byBlob.set(id, result);
      }
      return result.then((p) => structuredClone(p));
    },
  };
});

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";

function makeLink(key: Uint8Array, secret: Uint8Array): Link {
  return { host: "http://localhost:8080", roomId: ROOM, key, secret };
}

function roomInfo(role: RoomInfo["role"], formatVersion?: number): RoomInfo {
  const info: RoomInfo = {
    roomId: ROOM,
    role,
    createdAt: 1,
    lastActivityAt: 1,
    expiresAt: 2,
    inactivityDays: 30,
    webConnectorActive: false,
    limits: { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20, maxRoomSize: 52428800 },
    sizeBytes: 0,
  };
  // Omitted on purpose when not given: a server built before P2-FIX-09a sends no formatVersion.
  if (formatVersion !== undefined) info.formatVersion = formatVersion;
  return info;
}

// fakeApi is an in-memory ApiClient: an event list the test fills with real encrypted blobs and a
// newest-snapshot slot with the server's conflict rules (409 when ahead of the log or older than
// the stored snapshot).
function fakeApi(role: RoomInfo["role"]) {
  const events: Envelope[] = [];
  const posted: { id: string; blob: string }[] = [];
  const presencePosts: string[] = [];
  const putSnapshotCalls: { upToSeq: number; blob: string; formatVersion: number }[] = [];
  // snapshots are the stored rows, oldest first; getSnapshot adds the newest below `before`.
  const snapshots: { upToSeq: number; blob: string; formatVersion: number }[] = [];
  let snapshotFormat = 1;
  // serverFormat is what the fake room info reports (undefined = the field is missing = 1).
  let serverFormat: number | undefined;
  let putSnapshotImpl:
    | ((body: { upToSeq: number; blob: string; formatVersion: number }) => Promise<void>)
    | null = null;
  const api = {
    getRoom: vi.fn(async () => roomInfo(role, serverFormat)),
    getEvents: vi.fn(async (_roomId: string, after: number, limit: number) => {
      const slice = events.filter((e) => e.seq > after).slice(0, limit);
      // As on the server, compaction takes nothing from lastSeq: a snapshot never lies above it.
      return { events: slice, lastSeq: Math.max(events[events.length - 1]?.seq ?? 0, snapshots[snapshots.length - 1]?.upToSeq ?? 0) };
    }),
    getSnapshot: vi.fn(async (_roomId: string, before?: number) => {
      const below = before === undefined ? snapshots : snapshots.filter((x) => x.upToSeq < before);
      const newest = below[below.length - 1];
      return newest === undefined ? null : { ...newest };
    }),
    putSnapshot: vi.fn(async (_roomId: string, body: { upToSeq: number; blob: string; formatVersion: number }) => {
      putSnapshotCalls.push(body);
      if (putSnapshotImpl !== null) return putSnapshotImpl(body);
      const lastSeq = events.length > 0 ? events[events.length - 1]?.seq ?? 0 : 0;
      const newest = snapshots[snapshots.length - 1];
      if (body.upToSeq > lastSeq || (newest !== undefined && body.upToSeq < newest.upToSeq)) {
        throw new ApiError(409, "conflict", "snapshot is older than the stored one or ahead of the log");
      }
      snapshots.push({ upToSeq: body.upToSeq, blob: body.blob, formatVersion: body.formatVersion });
    }),
    postEvent: vi.fn(async (_roomId: string, body: { id: string; blob: string }) => {
      posted.push(body);
      const existing = events.find((e) => e.id === body.id);
      if (existing) return { seq: existing.seq, ts: existing.ts, existed: true };
      const seq = events.length + 1;
      const env: Envelope = { seq, id: body.id, actor: "link:edit", ts: 100 + seq, blob: body.blob };
      events.push(env);
      return { seq, ts: env.ts, existed: false };
    }),
    postPresence: vi.fn(async (_roomId: string, blob: string) => {
      presencePosts.push(blob);
    }),
  };
  return {
    api: api as unknown as ApiClient,
    events,
    posted,
    presencePosts,
    mocks: api,
    putSnapshotCalls,
    get snapshot() {
      return snapshots[snapshots.length - 1] ?? null;
    },
    setSnapshot(s: { upToSeq: number; blob: string } | null) {
      snapshots.length = 0;
      if (s !== null) snapshots.push({ ...s, formatVersion: snapshotFormat });
    },
    // addSnapshot stores one snapshot row, as a server that kept several would.
    addSnapshot(s: { upToSeq: number; blob: string; formatVersion?: number }) {
      snapshots.push({ upToSeq: s.upToSeq, blob: s.blob, formatVersion: s.formatVersion ?? 1 });
      snapshots.sort((x, y) => x.upToSeq - y.upToSeq);
    },
    setSnapshotFormat(n: number) {
      snapshotFormat = n;
    },
    // setServerFormat sets the formatVersion of the fake room info (undefined = field missing).
    setServerFormat(n: number | undefined) {
      serverFormat = n;
    },
    setPutSnapshotImpl(
      f: ((body: { upToSeq: number; blob: string; formatVersion: number }) => Promise<void>) | null,
    ) {
      putSnapshotImpl = f;
    },
  };
}

async function pushEvent(
  key: CryptoKey,
  events: Envelope[],
  payload: Payload,
  opts: { wrongKey?: boolean; seq?: number; actor?: string } = {},
): Promise<void> {
  const k = opts.wrongKey === true ? await importKey(newKey()) : key;
  const blob = await encryptPayload(k, ROOM, payload);
  events.push({ seq: opts.seq ?? events.length + 1, id: newId(16), actor: opts.actor ?? "link:edit", ts: 50, blob });
}

function payload(type: string, by: string, data: Record<string, unknown>): Payload {
  return { v: 1, type, by, at: 1000, data };
}

const MEMBER = "AAAAAAAAAAA"; // 11 b64u chars

async function openWith(keyBytes: Uint8Array, fake: { api: ApiClient }): Promise<RoomSession> {
  return RoomSession.open(makeLink(keyBytes, newSecret()), { api: fake.api, now: () => 4242 });
}

describe("RoomSession.open + load", () => {
  it("applies events in seq order across two pages", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    await pushEvent(key, fake.events, payload("column.created", MEMBER, { columnId: "BBBBBBBBBBB", title: "Done", after: "AAAAAAAAAAA" }), { seq: 2 });
    // Force two pages: the fake returns at most 1 event per call when limit is small.
    fake.mocks.getEvents.mockImplementation(async (_r: string, after: number) => {
      const slice = fake.events.filter((e) => e.seq > after).slice(0, 1);
      return { events: slice, lastSeq: fake.events[fake.events.length - 1]?.seq ?? 0 };
    });
    const s = await openWith(keyBytes, fake);
    expect(s.state.name).toBe("Test room");
    expect(s.state.columns.map((c) => c.title)).toEqual(["Todo", "Done"]);
    expect(s.state.lastSeq).toBe(2);
    expect(s.unreadable).toBe(0);
    expect(s.roomId).toBe(ROOM);
    expect(s.role).toBe("edit");
  });

  it("counts an undecryptable event as unreadable and applies the rest", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    await pushEvent(key, fake.events, payload("column.created", MEMBER, { columnId: "BBBBBBBBBBB", title: "X", after: null }), { seq: 2, wrongKey: true });
    await pushEvent(key, fake.events, payload("column.created", MEMBER, { columnId: "CCCCCCCCCCC", title: "Y", after: "BBBBBBBBBBB" }), { seq: 3 });
    const s = await openWith(keyBytes, fake);
    expect(s.unreadable).toBe(1);
    expect(s.state.columns.map((c) => c.title)).toEqual(["Todo", "Y"]);
  });

  it("throws key_mismatch when every fetched event fails to decrypt", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1, wrongKey: true });
    await expect(openWith(keyBytes, fake)).rejects.toMatchObject({ name: "SessionError", code: "key_mismatch" });
  });

  it("propagates API errors from getRoom", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    fake.mocks.getRoom.mockRejectedValueOnce(new Error("boom"));
    await expect(openWith(keyBytes, fake)).rejects.toThrow("boom");
  });
});

describe("RoomSession.send", () => {
  it("rejects read_only on a view link", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("view");
    const s = await openWith(keyBytes, fake);
    const res = await s.send("room.renamed", { name: "x" });
    expect(res).toEqual({ ok: false, code: "forbidden", message: "This link is view-only." });
    expect(fake.posted.length).toBe(0);
  });

  it("refuses no_member without a member id, except member.joined", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const s = await openWith(keyBytes, fake);
    const denied = await s.send("room.renamed", { name: "x" });
    expect(denied).toMatchObject({ ok: false, code: "no_member" });
    expect(fake.posted.length).toBe(0);
    const res = await s.send("member.joined", { memberId: MEMBER, name: "Gui", kind: "human" });
    expect(res.ok).toBe(true);
    expect(s.state.members[MEMBER]?.name).toBe("Gui");
    expect(s.pendingCount).toBe(1); // shown optimistically until the stream confirms it
  });

  it("refuses an invalid payload before any request", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const s = await openWith(keyBytes, fake);
    s.setMemberId(MEMBER);
    const res = await s.send("not.a.type", {});
    expect(res).toEqual({ ok: false, code: "bad_request", message: "This change is not valid." });
    expect(fake.posted.length).toBe(0);
  });

  it("puts U+FFFD in place of half an emoji before the change is shown and encrypted (OQ-29)", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    const s = await openWith(keyBytes, fake);
    const res = await s.send("member.joined", { memberId: MEMBER, name: "Gui \ud83d", kind: "human" });
    expect(res.ok).toBe(true);
    expect(s.state.members[MEMBER]?.name).toBe("Gui \ufffd"); // this page, before anything came back
    await vi.waitFor(() => expect(fake.posted.length).toBe(1));
    const text = new TextDecoder().decode(await open(key, ROOM, "event", fake.posted[0]!.blob));
    expect(text).toContain('"name":"Gui \ufffd"'); // not the escape \\ud83d
  });

  it("refuses while offline with code offline", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const s = await openWith(keyBytes, fake);
    s.setMemberId(MEMBER);
    (s as unknown as { _status: string })._status = "offline";
    const res = await s.send("room.renamed", { name: "x" });
    expect(res).toEqual({
      ok: false,
      code: "offline",
      message: "You are offline. Changes are paused until the connection returns.",
    });
    expect(fake.posted.length).toBe(0);
  });

  it("refuses when the reducer ignores the event (code ignored)", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    const s = await openWith(keyBytes, fake);
    s.setMemberId(MEMBER);
    const res = await s.send("card.created", { cardId: "CCCCCCCCCCC", columnId: "EEEEEEEEEEE", title: "x", after: null });
    expect(res).toEqual({ ok: false, code: "ignored", message: "This change is not possible right now." });
    expect(fake.posted.length).toBe(0);
  });

  it("serialises concurrent sends in call order", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("owner");
    const s = await openWith(keyBytes, fake);
    s.setMemberId(MEMBER);
    const order: string[] = [];
    fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
      order.push(body.id);
      const seq = fake.events.length + 1;
      fake.events.push({ seq, id: body.id, actor: "link:edit", ts: seq, blob: body.blob });
      return { seq, ts: seq, existed: false };
    });
    const p1 = s.send("room.renamed", { name: "one" }, "AAAAAAAAAAAAAAAAAAAAAA");
    const p2 = s.send("room.renamed", { name: "two" }, "BBBBBBBBBBBBBBBBBBBBBB");
    await Promise.all([p1, p2]);
    expect(order).toEqual(["AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBB"]);
  });

  it("the queue retries a network failure with the same event id; the server stores one event", async () => {
    // Fake clock for the backoff wait (1000–1250 ms); waitUntil polls on the real clock (P2-FIX-26).
    vi.useFakeTimers();
    try {
      const keyBytes = newKey();
      const fake = fakeApi("owner");
      const s = await openWith(keyBytes, fake);
      s.setMemberId(MEMBER);
      const id = newId(16);
      let calls = 0;
      fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
        calls += 1;
        fake.posted.push(body);
        if (calls === 1) throw new ApiError(0, "network", "network request failed");
        const existing = fake.events.find((e) => e.id === body.id);
        if (existing) return { seq: existing.seq, ts: existing.ts, existed: true };
        const seq = fake.events.length + 1;
        fake.events.push({ seq, id: body.id, actor: "link:edit", ts: seq, blob: body.blob });
        return { seq, ts: seq, existed: false };
      });
      const res = await s.send("room.renamed", { name: "one" }, id);
      expect(res.ok).toBe(true);
      // The first post failed; the queue waits out the first backoff, then retries.
      await waitUntil(() => fake.posted.length === 1 && s.unsentCount === 1, "the first failed post");
      await vi.advanceTimersByTimeAsync(1250);
      // The retry (same id and blob) stores the event once.
      await waitUntil(() => fake.events.length === 1, "the stored event");
      expect(fake.posted.filter((p) => p.id === id).length).toBe(2); // posted twice, same id
      expect(fake.posted[0]?.blob).toBe(fake.posted[1]?.blob); // same blob, never re-encrypted
      expect(fake.events.filter((e) => e.id === id).length).toBe(1); // stored once
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies subscribers on state changes, once per change", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("owner");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    const s = await openWith(keyBytes, fake);
    const events: SessionEvent[] = [];
    const unsub = s.subscribe((e) => events.push(e));
    expect(events.length).toBe(0); // subscribed after open's load
    s.setMemberId(MEMBER);
    await s.send("room.renamed", { name: "new name" });
    expect(events.filter((e) => e.kind === "state").length).toBe(1); // the optimistic emit
    await s.load();
    expect(events.filter((e) => e.kind === "state").length).toBe(2); // explicit load notifies once
    unsub();
    await s.load();
    expect(events.filter((e) => e.kind === "state").length).toBe(2); // unsubscribed
  });
});

describe("RoomSession.join + device rooms", () => {
  it("join sets and stores the member id on the device record; a failed join leaves it null; open picks up a stored id", async () => {
    // node env has no localStorage: stub an in-memory Storage (rooms.ts never falls back itself).
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
    });
    try {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });

    const { getRoom, removeRoom, saveRoom } = await import("../device/rooms");
    const { formatLink } = await import("../crypto/link");
    removeRoom(ROOM);
    expect(getRoom(ROOM)).toBeNull();

    const s = await openWith(keyBytes, fake);
    expect(s.memberId).toBeNull(); // no record on this device
    // join updates the record when one exists; without a record it only sets the session id.
    await s.join("Ana");
    expect(s.memberId).not.toBeNull();
    expect(getRoom(ROOM)).toBeNull(); // no record was opened, so none was created
    expect(s.state.members[s.memberId as string]?.name).toBe("Ana");

    // With a record present, join stores the member id on it and open picks it up.
    saveRoom({
      roomId: ROOM,
      host: "http://localhost",
      link: formatLink({ host: "http://localhost", roomId: ROOM, key: keyBytes, secret: newSecret() }),
      role: "edit",
      name: "T",
      memberId: "AAAAAAAAAAA",
      memberName: "",
      joined: false,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: 1,
      lastOpenedAt: 1,
    });
    const s2 = await openWith(keyBytes, fake);
    expect(s2.memberId).toBe("AAAAAAAAAAA"); // picked up from the device record
    await s2.join("Bo");
    expect(getRoom(ROOM)?.memberId).toBe(s2.memberId);
    expect(getRoom(ROOM)?.memberName).toBe("Bo");
    expect(getRoom(ROOM)?.joined).toBe(true);

    // A refused join (view link) leaves memberId null and the record unchanged.
    removeRoom(ROOM);
    const fake2 = fakeApi("view");
    await pushEvent(key, fake2.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    const s3 = await openWith(keyBytes, fake2);
    await expect(s3.join("Bo")).rejects.toMatchObject({ name: "SessionError", code: "read_only" });
    expect(s3.memberId).toBeNull();
    expect(getRoom(ROOM)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// pushN pushes n events: the first is room.created, the rest room.renamed, seqs from fromSeq.
// The room.renamed blob is sealed once and stored under every seq: the same key, room and
// plaintext make a valid blob for any envelope (the envelope fields are not in the AAD,
// PROTOCOL.md §3), and a room of hundreds of events then costs two WebCrypto calls, not hundreds
// (P2-FIX-26).
async function pushN(key: CryptoKey, events: Envelope[], n: number, fromSeq = 1): Promise<void> {
  if (n <= 0) return;
  await pushEvent(key, events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: fromSeq });
  if (n === 1) return;
  // room.renamed only applies for the owner actor (PROTOCOL.md §4.3).
  const renamed = await encryptPayload(key, ROOM, payload("room.renamed", MEMBER, { name: "r" }));
  for (let i = 1; i < n; i++) {
    events.push({ seq: fromSeq + i, id: newId(16), actor: "link:owner", ts: 50, blob: renamed });
  }
}

// sealSnapshot seals text as a snapshot blob for ROOM.
async function sealSnapshot(
  keyBytes: Uint8Array,
  upToSeq: number,
  opts: { wrongKey?: boolean; raw?: string } = {},
): Promise<{ upToSeq: number; blob: string }> {
  const key = await importKey(opts.wrongKey === true ? newKey() : keyBytes);
  const raw = opts.raw ?? "{}";
  const blob = await seal(key, ROOM, "snapshot", new TextEncoder().encode(raw));
  return { upToSeq, blob };
}

describe("RoomSession snapshots", () => {
  it("loads from the snapshot and only the events after it", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    const s1 = await openWith(keyBytes, fake);
    expect(s1.state.lastSeq).toBe(3);
    // Snapshot covering all 3 events, then one more event arrives.
    const snap = await sealSnapshot(keyBytes, 3, { raw: serializeState(s1.state) });
    fake.setSnapshot(snap);
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "after" }), { seq: 4, actor: "link:owner" });

    fake.mocks.getEvents.mockClear();
    const s2 = await openWith(keyBytes, fake);
    expect(s2.historyGapFrom).toBeNull();
    expect(fake.mocks.getEvents.mock.calls.length).toBe(1);
    expect(fake.mocks.getEvents.mock.calls[0]?.[1]).toBe(2); // after = upToSeq - 1: the page learns which event is at 3
    expect(s2.state.lastSeq).toBe(4);
    expect(s2.state.name).toBe("after");
    expect(s2.state.columns.map((c) => c.title)).toEqual(["Todo"]);
  });

  it("acceptance: 3000 events → one PUT snapshot with upToSeq 3000; second open = one GET snapshot + one GET events?after=2999, deep-equal state", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3000);
    const s1 = await openWith(keyBytes, fake);
    expect(s1.state.lastSeq).toBe(3000);
    await s1.pendingSnapshot; // the background write from open's load
    expect(fake.putSnapshotCalls.length).toBe(1);
    expect(fake.putSnapshotCalls[0]?.upToSeq).toBe(3000);
    expect(fake.snapshot?.upToSeq).toBe(3000);

    fake.mocks.getSnapshot.mockClear();
    fake.mocks.getEvents.mockClear();
    const s2 = await openWith(keyBytes, fake);
    expect(fake.mocks.getSnapshot.mock.calls.length).toBe(1);
    expect(fake.mocks.getEvents.mock.calls.length).toBe(1);
    expect(fake.mocks.getEvents.mock.calls[0]?.[1]).toBe(2999);
    expect(s2.state).toEqual(s1.state);
    expect(s2.pendingSnapshot).toBeNull(); // 3000 - 3000 < 500: no new write
    expect(fake.putSnapshotCalls.length).toBe(1);
  }, 120_000);

  it("loading a room copies the board once, not once per event (reducer-10)", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("view");
    await pushN(key, fake.events, 1);
    for (let i = 0; i < 100; i++) {
      await pushEvent(key, fake.events, payload("card.created", MEMBER, { cardId: `card${String(i).padStart(7, "0")}`, columnId: "AAAAAAAAAAA", title: "T", after: null }));
    }
    // copyRecord (model/records.ts) copies the members, cards and labels of a board with
    // Object.assign. Counting the copies gives the same answer on a busy machine; a clock does not.
    const assign = vi.spyOn(Object, "assign");
    const s = await openWith(keyBytes, fake);
    const cardCopies = assign.mock.calls.filter(([, from]) => typeof from === "object" && from !== null && "card0000000" in from).length;
    const copies = assign.mock.calls.length;
    assign.mockRestore();
    expect(Object.keys(s.state.cards)).toHaveLength(100);
    expect(copies).toBeGreaterThan(0); // the board is still copied this way, so the count means something
    expect(cardCopies).toBeLessThan(3);
  });

  it("a page of missed events is one step for the reader: the old state object never changes", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    const s = await openWith(keyBytes, fake);
    const before = s.state;
    const text = serializeState(before);
    await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: MEMBER, name: "Ana", kind: "human" }), { seq: 4 });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "after" }), { seq: 5, actor: "link:owner" });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "last" }), { seq: 6, actor: "link:owner" });
    await s.receive(fake.events[5]!); // 4 and 5 are missing: a catch-up fetches them
    expect(s.state.lastSeq).toBe(6);
    expect(s.state.name).toBe("last");
    expect(s.entryDetail(6)).toEqual({ from: "after", to: "last" });
    expect(serializeState(before)).toBe(text);
  });

  it("a board without a snapshot loads from events without an error", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 2);
    const s = await openWith(keyBytes, fake);
    expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1); // answered blob: null
    expect(s.state.lastSeq).toBe(2);
    expect(s.historyGapFrom).toBeNull();
  });

  it("ignores a broken snapshot (bad blob, wrong key, invalid JSON, wrong shape, upToSeq mismatch) and loads from events", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    // A valid state of this room, for the upToSeq case: a state with made-up ids would be refused
    // by the §6.3 content rules instead of the upToSeq rule.
    const probe = fakeApi("edit");
    await pushN(key, probe.events, 3);
    const st3 = (await openWith(keyBytes, probe)).state;
    const cases: [string, { upToSeq: number; blob: string }][] = [
      ["bad blob", { upToSeq: 3, blob: "!!!not-base64!!!" }],
      ["wrong key", await sealSnapshot(keyBytes, 3, { wrongKey: true, raw: "anything" })],
      ["invalid JSON", await sealSnapshot(keyBytes, 3, { raw: "not json" })],
      ["byte order mark", await sealSnapshot(keyBytes, 3, { raw: `\ufeff${serializeState(st3)}` })],
      ["wrong shape", await sealSnapshot(keyBytes, 3, { raw: '{"foo":1}' })],
      ["upToSeq mismatch", await sealSnapshot(keyBytes, 2, { raw: serializeState(st3) })],
    ];
    for (const [name, snap] of cases) {
      const fake = fakeApi("edit");
      await pushN(key, fake.events, 3);
      fake.setSnapshot(snap);
      const s = await openWith(keyBytes, fake);
      expect(fake.mocks.getEvents.mock.calls[0]?.[1], name).toBe(0); // from the first event
      expect(s.state.lastSeq, name).toBe(3);
      expect(s.state.name, name).toBe("r");
      expect(s.historyGapFrom, name).toBeNull();
      expect(s.unreadable, name).toBe(0);
    }
  });

  it("a compacted room whose snapshot holds lone surrogates still opens", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const probe = fakeApi("edit");
    await pushN(key, probe.events, 3);
    const st = structuredClone((await openWith(keyBytes, probe)).state);
    // Older browsers kept lone surrogates, so these were two names for them.
    st.labels = { labX0000001: { name: "\ud800", color: "red" }, labX0000002: { name: "\ud801", color: "red" } };
    const fake = fakeApi("edit"); // the events are gone: only the snapshot holds the board
    fake.setSnapshot(await sealSnapshot(keyBytes, 3, { raw: serializeState(st) }));
    const s = await openWith(keyBytes, fake);
    expect(s.state.lastSeq).toBe(3);
    expect(Object.values(s.state.labels).map((l) => l.name)).toEqual(["\ufffd", "\ufffd"]);
  });

  it("wrong-key snapshot and no decryptable event → key_mismatch", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1, wrongKey: true });
    fake.setSnapshot(await sealSnapshot(keyBytes, 1, { wrongKey: true, raw: "anything" }));
    await expect(openWith(keyBytes, fake)).rejects.toMatchObject({ name: "SessionError", code: "key_mismatch" });
  });

  it("decryptable snapshot + corrupt event opens with unreadable, not key_mismatch", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }), { seq: 1 });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r" }), { seq: 2, actor: "link:owner" });
    // The snapshot holds this room's real state: a state with made-up ids would be refused by the
    // §6.3 content rules, and the point here is the key, not the content.
    const before = await openWith(keyBytes, fake);
    fake.setSnapshot(await sealSnapshot(keyBytes, 2, { raw: serializeState(before.state) }));
    // A corrupt event after the snapshot: the key is right (the snapshot decrypted), so this is
    // unreadable data, not a key mismatch (PROTOCOL.md §3, FR-E2E-05).
    await pushEvent(key, fake.events, payload("column.created", MEMBER, { columnId: "BBBBBBBBBBB", title: "X", after: null }), { seq: 3, wrongKey: true });
    const s = await openWith(keyBytes, fake);
    expect(s.unreadable).toBe(1);
    expect(s.state.lastSeq).toBe(3);
  });

  it("detects a history gap from compacted events and never writes a snapshot over it", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 500, 1501); // events start at seq 1501
    const s = await openWith(keyBytes, fake);
    expect(s.historyGapFrom).toBe(1501);
    expect(s.state.lastSeq).toBe(2000);
    expect(s.pendingSnapshot).toBeNull();
    expect(fake.putSnapshotCalls.length).toBe(0);
  }, 60_000); // 500 encrypted events: the same budget as the other 500-event tests below

  it("writes a snapshot at exactly 500 events, none at 499", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake500 = fakeApi("edit");
    await pushN(key, fake500.events, 500);
    const s = await openWith(keyBytes, fake500);
    await s.pendingSnapshot;
    expect(fake500.putSnapshotCalls.length).toBe(1);
    expect(fake500.putSnapshotCalls[0]?.upToSeq).toBe(500);
    expect(fake500.snapshot?.upToSeq).toBe(500);

    const keyBytes2 = newKey();
    const key2 = await importKey(keyBytes2);
    const fake499 = fakeApi("edit");
    await pushN(key2, fake499.events, 499);
    const s2 = await openWith(keyBytes2, fake499);
    expect(s2.pendingSnapshot).toBeNull();
    expect(fake499.putSnapshotCalls.length).toBe(0);
  }, 60_000);

  it("view role never writes a snapshot", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("view");
    await pushN(key, fake.events, 600);
    const s = await openWith(keyBytes, fake);
    expect(s.role).toBe("view");
    expect(s.pendingSnapshot).toBeNull();
    expect(fake.putSnapshotCalls.length).toBe(0);
  }, 60_000);

  it("never runs two snapshot writes concurrently", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 600);
    let resolvePut: (() => void) | null = null;
    // The write is sealed before putSnapshot is called, and seal is off-thread WebCrypto: wait for
    // the fake to be reached instead of assuming a microtask (P2-FIX-03a).
    let putStarted: () => void = () => {};
    const started = new Promise<void>((res) => {
      putStarted = res;
    });
    fake.setPutSnapshotImpl(
      () =>
        new Promise<void>((res) => {
          resolvePut = res;
          putStarted();
        }),
    );
    const s = await openWith(keyBytes, fake);
    await started; // the write reached putSnapshot
    expect(fake.putSnapshotCalls.length).toBe(1); // first write started
    await s.load(); // would trigger another write, but one is running
    expect(fake.putSnapshotCalls.length).toBe(1);
    const p = s.pendingSnapshot;
    expect(p).not.toBeNull();
    (resolvePut as unknown as () => void)();
    await p;
    expect(fake.putSnapshotCalls.length).toBe(1);
  }, 60_000);

  it("409 conflict stops the write (another client wrote a newer snapshot)", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 600);
    fake.setPutSnapshotImpl(async () => {
      throw new ApiError(409, "conflict", "snapshot is older than the stored one or ahead of the log");
    });
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.length).toBe(1);
    await s.load(); // snapshotSeq moved to lastSeq: no new write
    expect(s.pendingSnapshot).toBeNull();
    expect(fake.putSnapshotCalls.length).toBe(1);
  }, 60_000);

  it("other write errors are retried after the next load and never surface", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 600);
    let calls = 0;
    fake.setPutSnapshotImpl(async () => {
      calls += 1;
      if (calls === 1) throw new ApiError(500, "internal", "boom");
    });
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot; // fails, snapshotSeq unchanged
    expect(fake.putSnapshotCalls.length).toBe(1);
    await s.load(); // triggers the write again
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.length).toBe(2);
    expect(fake.putSnapshotCalls[1]?.upToSeq).toBe(600);
  }, 60_000);

  // renamed is a received room.renamed event with a blob of its own.
  async function renamed(key: CryptoKey, seq: number): Promise<Envelope> {
    const blob = await encryptPayload(key, ROOM, payload("room.renamed", MEMBER, { name: `r${seq}` }));
    return { seq, id: newId(16), actor: "link:owner", ts: 50, blob };
  }

  it("a board too large for a snapshot is not tried again with every event, and the session says so", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 300);
    // 100 cards with the longest description, four bytes a character: about 8 MB of state.
    const description = "😀".repeat(20_000);
    for (let i = 0; i < 100; i++) {
      const cardId = `card${String(i).padStart(7, "0")}`;
      await pushEvent(key, fake.events, payload("card.created", MEMBER, { cardId, columnId: "AAAAAAAAAAA", title: "x", after: null }));
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId, description }));
    }
    const s = await openWith(keyBytes, fake);
    expect(s.lastSeq).toBe(500);
    const sizes: boolean[] = [];
    s.subscribe((e) => {
      if (e.kind === "size") sizes.push(s.snapshotTooLarge);
    });
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.length).toBe(0);
    expect(s.snapshotTooLarge).toBe(true);

    for (let seq = 501; seq <= 503; seq++) {
      await s.receive(await renamed(key, seq));
      expect(s.pendingSnapshot).toBeNull(); // no attempt
    }
    // The next attempt comes after 500 more events; the smaller board then fits and the note goes.
    const internal = s as unknown as { _confirmed: { cards: unknown; lastSeq: number }; cursor: number };
    internal._confirmed = { ...internal._confirmed, cards: Object.create(null) as unknown, lastSeq: 999 };
    const at1000 = await renamed(key, 1000);
    fake.events.push(at1000);
    await s.receive(at1000);
    expect(s.pendingSnapshot).not.toBeNull();
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.map((c) => c.upToSeq)).toEqual([1000]);
    expect(s.snapshotTooLarge).toBe(false);
    expect(sizes).toEqual([true, false]);
  }, 60_000);

  it("a snapshot write that failed on the way is not repeated with the next event", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 600);
    fake.setPutSnapshotImpl(async () => {
      throw new ApiError(0, "timeout", "request timed out");
    });
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.length).toBe(1);
    fake.events.push(await renamed(key, 601), await renamed(key, 602));
    await s.receive(fake.events[600]!);
    expect(s.pendingSnapshot).toBeNull();
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await s.receive(fake.events[601]!);
      await s.pendingSnapshot;
    } finally {
      later.mockRestore();
    }
    expect(fake.putSnapshotCalls.length).toBe(2);
  }, 60_000);
});

// --- P2-02: live stream, pending queue, optimistic display (FR-SYNC-01/02/03) ---

const COL = "AAAAAAAAAAA";
const CARD = "CCCCCCCCCCC";

// openRoomWithCard opens a session whose room has one column and one card (seqs 1 and 2).
async function openRoomWithCard(keyBytes: Uint8Array, fake: ReturnType<typeof fakeApi>) {
  const key = await importKey(keyBytes);
  await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: COL, title: "Todo", done: false }] }), { seq: 1 });
  await pushEvent(key, fake.events, payload("card.created", MEMBER, { cardId: CARD, columnId: COL, title: "First", after: null }), { seq: 2 });
  const s = await openWith(keyBytes, fake);
  s.setMemberId(MEMBER);
  return { s, key };
}

describe("RoomSession event size (PROTOCOL.md §4.1)", () => {
  it("refuses an event over 64 KiB before it is queued, so the form keeps the text", async () => {
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(newKey(), fake);
    const describeWith = (n: number) => s.send("card.updated", { cardId: CARD, description: "漢".repeat(n) });
    expect(await describeWith(17_000)).toEqual({ ok: false, code: "payload_too_large", message: "This is too large to save." });
    expect(s.pendingCount).toBe(0);
    expect(s.state.cards[CARD]?.description).toBe("");
    expect(fake.posted).toHaveLength(0);
    expect((await describeWith(16_000)).ok).toBe(true);
    s.stop();
  });

  // The numbers in PROTOCOL.md §4.1.
  it.each([
    ["1 byte", "a", 20_000, true],
    ["2 bytes", "ж", 20_000, true],
    ["3 bytes", "漢", 16_000, true],
    ["3 bytes", "漢", 16_500, false],
    ["4 bytes", "🙂", 12_000, true],
    ["4 bytes", "🙂", 12_400, false],
  ])("a description of characters of %s (%s) times %i fits: %s", async (_size, ch, n, fits) => {
    const { s } = await openRoomWithCard(newKey(), fakeApi("edit"));
    expect((await s.send("card.updated", { cardId: CARD, description: ch.repeat(n) })).ok).toBe(fits);
    s.stop();
  });
});

// remoteEnv builds a valid encrypted envelope as if the server stored it.
async function remoteEnv(key: CryptoKey, seq: number, p: Payload, id?: string): Promise<Envelope> {
  const blob = await encryptPayload(key, ROOM, p);
  return { seq, id: id ?? newId(16), actor: "link:edit", ts: 100 + seq, blob };
}

describe("RoomSession live updates (P2-02)", () => {
  it("optimistic: the card is in state before the network call resolves, pendingCount 1", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
      fake.posted.push(body);
      return new Promise(() => {}); // never resolves
    });
    const res = await s.send("card.created", { cardId: "DDDDDDDDDDD", columnId: COL, title: "New", after: null });
    expect(res.ok).toBe(true);
    expect(s.pendingCount).toBe(1);
    expect(s.state.cards["DDDDDDDDDDD"]?.title).toBe("New"); // visible at once
    expect(fake.posted.length).toBe(1);
  });

  it("confirmation: the same event via receive removes it from pending; state equals confirmedState", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    const res = await s.send("card.updated", { cardId: CARD, title: "Renamed" });
    expect(res.ok).toBe(true);
    expect(s.state.cards[CARD]?.title).toBe("Renamed");
    expect(s.pendingCount).toBe(1);
    const env = fake.events[fake.events.length - 1]!; // the queue posted it; the server stored it
    expect(env.id).toBe((res as { id: string }).id);
    await s.receive(env);
    expect(s.pendingCount).toBe(0);
    expect(s.state).toEqual(s.confirmedState);
    expect(s.confirmedState.cards[CARD]?.title).toBe("Renamed");
  });

  it("interleaving A: pending rename wins over a remote rename with a lower seq", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    // The remote rename "B" is stored as seq 3, so ours is stored as seq 4.
    await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "B" }), { seq: 3 });
    const res = await s.send("card.updated", { cardId: CARD, title: "A" });
    const myId = (res as { id: string }).id;
    // Remote rename "B" arrives as seq 3 while ours is pending.
    await s.receive(await remoteEnv(key, 3, payload("card.updated", MEMBER, { cardId: CARD, title: "B" })));
    expect(s.confirmedState.cards[CARD]?.title).toBe("B");
    expect(s.state.cards[CARD]?.title).toBe("A"); // our pending change still on top
    // Our event is stored as seq 4 → confirmed, pending gone, final "A".
    await s.receive(await remoteEnv(key, 4, payload("card.updated", MEMBER, { cardId: CARD, title: "A" }), myId));
    expect(s.lastSeq).toBe(4);
    expect(s.pendingCount).toBe(0);
    expect(s.state.cards[CARD]?.title).toBe("A");
  });

  it("interleaving B: our rename confirmed first, the later remote rename wins (last write by seq)", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    const res = await s.send("card.updated", { cardId: CARD, title: "A" });
    const myId = (res as { id: string }).id;
    await s.receive(await remoteEnv(key, 3, payload("card.updated", MEMBER, { cardId: CARD, title: "A" }), myId));
    expect(s.pendingCount).toBe(0);
    await s.receive(await remoteEnv(key, 4, payload("card.updated", MEMBER, { cardId: CARD, title: "B" })));
    expect(s.state.cards[CARD]?.title).toBe("B");
    expect(s.state).toEqual(s.confirmedState);
  });

  it("pending event invalidated by a remote card.deleted: no card in display, no throw", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    // The remote delete is stored as seq 3, so our rename is stored as seq 4.
    await pushEvent(key, fake.events, payload("card.deleted", MEMBER, { cardId: CARD }), { seq: 3 });
    await s.send("card.updated", { cardId: CARD, title: "A" });
    expect(s.state.cards[CARD]?.title).toBe("A");
    await s.receive(await remoteEnv(key, 3, payload("card.deleted", MEMBER, { cardId: CARD })));
    expect(s.state.cards[CARD]).toBeUndefined();
    expect(s.pendingCount).toBe(1); // ours is seq 4: it stays queued, the server decides
  });

  // After the operator restored an older backup, the server gives out seqs again that this page has
  // seen for other events (PROTOCOL.md §7).
  for (const how of ["the stream's reset message", "a catch-up"] as const) {
    for (const withSnapshot of [false, true]) {
      it(`restored backup: ${how} reloads the board (${withSnapshot ? "with" : "without"} a snapshot)`, async () => {
        const keyBytes = newKey();
        const fake = fakeApi("edit");
        const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
        await s.start();
        const atTwo = serializeState(s.confirmedState);
        for (const name of ["r3", "r4", "r5"]) {
          await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name }), { actor: "link:owner" });
        }
        await s.receive(fake.events[4]!);
        expect(s.lastSeq).toBe(5);
        expect(s.state.name).toBe("r5");
        fake.events.length = 2; // the backup ends at seq 2
        await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "Other" }), { seq: 3 });
        if (withSnapshot) fake.setSnapshot(await sealSnapshot(keyBytes, 2, { raw: atTwo }));
        if (how === "a catch-up") await s.retrySync();
        else {
          streams[0]!.onReset?.(3);
          await waitUntil(() => s.lastSeq === 3, "the reload");
        }
        expect(s.lastSeq).toBe(3);
        expect(s.state.name).toBe("T");
        expect(s.state.cards[CARD]?.title).toBe("Other");
        expect(s.syncError).toBeNull();
        // An own change is stored under a seq this page had already seen, and it is shown.
        await s.send("card.updated", { cardId: CARD, title: "Mine" });
        await s.flush();
        await s.receive(fake.events[3]!);
        expect(s.state.cards[CARD]?.title).toBe("Mine");
        expect(s.pendingCount).toBe(0);
      });
    }
  }

  // A change that the server had answered and that this page had not seen on the stream yet is not in
  // an older backup. Its seq belongs to a log that is gone, so it is sent again.
  it.each([
    "the stream's reset message",
    "the stream's reset message, and the log has grown past this page since",
    "a catch-up",
    "a catch-up, and the log ends where this page is",
    "a stream event under the seq of the own change",
    "a catch-up page with that event",
  ] as const)(
    "restored backup: an own change that was only answered is sent again (%s)",
    async (how) => {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
      await s.start();
      const rejected = vi.fn();
      s.subscribe((e) => {
        if (e.kind === "rejected") rejected();
      });
      for (const name of ["r3", "r4"]) await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name }), { actor: "link:owner" });
      await s.receive(fake.events[3]!);
      const sent = await s.send("card.updated", { cardId: CARD, title: "Mine" });
      await s.flush();
      expect(fake.events[4]?.id).toBe((sent as { id: string }).id); // stored as seq 5
      expect([s.lastSeq, s.pendingCount, s.unsentCount]).toEqual([4, 1, 0]);

      const other = (name: string): Promise<void> => pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name }), { actor: "link:owner" });
      if (how.startsWith("the stream's reset message") || how === "a catch-up") {
        fake.events.length = 2; // the backup ends at seq 2
        if (how.endsWith("since")) for (const name of ["n3", "n4", "n5"]) await other(name);
        if (how === "a catch-up") await s.retrySync();
        else streams[0]!.onReset?.(2);
      } else {
        fake.events.length = 4; // the backup lacks nothing but the own change
        if (how === "a catch-up, and the log ends where this page is") await s.retrySync();
        else {
          await other("r5"); // stored under the seq of the own change
          if (how === "a stream event under the seq of the own change") await s.receive(fake.events[4]!);
          else {
            await other("r6");
            await s.receive(fake.events[5]!);
          }
        }
      }
      const mine = (): Envelope | undefined => fake.events.find((e) => e.id === (sent as { id: string }).id);
      await waitUntil(() => mine() !== undefined && s.unsentCount === 0, "the change to be stored again");
      expect(fake.posted.map((p) => p.id)).toEqual([fake.posted[0]!.id, fake.posted[0]!.id]);
      await s.receive(mine()!);
      expect(s.pendingCount).toBe(0); // "Saving…" ends
      expect(s.confirmedState.cards[CARD]?.title).toBe("Mine");
      expect(rejected).not.toHaveBeenCalled();
      s.stop();
    },
  );

  it("restored backup: an own change that the backup holds is not sent again", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams } = await openStreamWithCard(keyBytes, fake);
    await s.start();
    await s.send("card.updated", { cardId: CARD, title: "Mine" }); // seq 3, not seen on the stream yet
    await s.flush();
    streams[0]!.onReset?.(1);
    await waitUntil(() => s.pendingCount === 0, "the own change to be found in the log");
    expect(fake.posted).toHaveLength(1);
    expect(s.state.cards[CARD]?.title).toBe("Mine");
    s.stop();
  });

  // A person makes several changes; the server answered the first, none came back on the stream yet.
  // The server goes away while the others wait and comes back with a backup that ends at backupEnd. The
  // page has seen the events up to 4, someone else's 5 is on its way, and the first own change is 6.
  type OwnChange = [type: string, data: Record<string, unknown>];
  async function answeredThenWaiting(first: OwnChange, waiting: OwnChange[], backupEnd = 2) {
    const fake = fakeApi("edit");
    const { s, streams, key } = await openStreamWithCard(newKey(), fake);
    await s.start();
    const rejected: unknown[] = [];
    s.subscribe((e) => {
      if (e.kind === "rejected") rejected.push(e.code);
    });
    const store = fake.mocks.postEvent.getMockImplementation()!;
    const ids: string[] = [];
    const send = async ([type, data]: OwnChange): Promise<void> => {
      const res = await s.send(type, data);
      expect(res.ok).toBe(true);
      ids.push((res as { id: string }).id);
    };
    const rename = (name: string): Promise<void> => pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name }), { actor: "link:owner" });
    for (const name of ["r3", "r4"]) await rename(name);
    await s.receive(fake.events[3]!);
    await rename("r5");
    await send(first);
    await s.flush();
    expect([s.lastSeq, fake.events[5]?.id]).toEqual([4, ids[0]]);
    fake.mocks.postEvent.mockRejectedValue(new ApiError(0, "network", "network request failed"));
    for (const change of waiting) await send(change);
    await waitUntil(() => fake.mocks.postEvent.mock.calls.length === 2, "the failed request");
    fake.events.length = backupEnd;
    fake.mocks.postEvent.mockImplementation(store); // the server is back
    // names are the stored events after the backup, by the change they carry.
    const names = (): string[] =>
      fake.events.slice(backupEnd).map((e) => {
        const at = fake.posted.find((p) => p.id === e.id)!.blob;
        return String(fake.posted.findIndex((p) => p.blob === at) + 1);
      });
    // settled hands the stored events to the page until nothing waits any more.
    const settled = async (): Promise<void> => {
      await waitUntil(() => {
        void s.receive(fake.events[fake.events.length - 1]!);
        return s.pendingCount === 0;
      }, "every change to be confirmed");
    };
    return { s, fake, streams, ids, rejected, rename, names, settled };
  }
  const OLDER: OwnChange = ["card.updated", { cardId: CARD, title: "Older" }];
  const NEWER: OwnChange = ["card.updated", { cardId: CARD, title: "Newer" }];

  it("restored backup: a missing change is sent again before the newer ones that wait", async () => {
    const { s, fake, streams, ids, rejected, settled } = await answeredThenWaiting(OLDER, [NEWER]);
    streams[0]!.onStatus("online"); // the stream says so before its reset message
    streams[0]!.onReset?.(2);
    await settled();
    expect(fake.posted.map((p) => p.id)).toEqual([ids[0], ids[0], ids[1]]);
    expect(fake.events.slice(2).map((e) => e.id)).toEqual(ids);
    expect([s.state.cards[CARD]?.title, rejected]).toEqual(["Newer", []]);
    s.stop();
  });

  // The newer change can be stored before the page knows of the backup: its own retry came first.
  it.each(["the stream's reset message", "the event of the newer change", "a catch-up", "a reset message while its request runs"] as const)(
    "restored backup: a missing change does not undo a newer one that is stored already (%s)",
    async (how) => {
      const { s, fake, streams, ids, rejected, names, settled } = await answeredThenWaiting(OLDER, [NEWER], how === "the event of the newer change" ? 4 : 2);
      const stored = fake.events.length;
      let answer: () => void = () => {};
      if (how === "a reset message while its request runs") {
        const store = fake.mocks.postEvent.getMockImplementation()!;
        fake.mocks.postEvent.mockImplementationOnce(async (roomId, body) => {
          const res = await store(roomId, body);
          await new Promise<void>((resolve) => (answer = resolve));
          return res;
        });
      }
      s.retryPending();
      await waitUntil(() => fake.events.length > stored, "the newer change to be stored");
      expect(fake.events[stored]?.id).toBe(ids[1]);
      if (how === "the event of the newer change") await s.receive(fake.events[stored]!);
      else if (how === "a catch-up") await s.retrySync();
      else {
        streams[0]!.onReset?.(2);
        if (how === "a reset message while its request runs") {
          await waitUntil(() => s.unsentCount === 2, "the reload");
          answer();
        }
      }
      expect(s.state.cards[CARD]?.title).toBe("Newer"); // never the older one, also not for a moment
      await settled();
      expect(names()).toEqual(["2", "1", "2"]);
      expect(s.confirmedState.cards[CARD]?.title).toBe("Newer");
      expect(rejected).toEqual([]);
      s.stop();
    },
  );

  it("restored backup: the order is also put right when both changes arrive at once", async () => {
    const { s, fake, streams, names, settled } = await answeredThenWaiting(OLDER, [NEWER]);
    s.retryPending();
    await waitUntil(() => fake.events.length === 3, "the newer change to be stored");
    const load = fake.mocks.getEvents.getMockImplementation()!;
    // The first reload misses the newer change; the next page brings both, in the wrong order.
    fake.mocks.getEvents.mockImplementationOnce(async () => ({ events: fake.events.slice(0, 2), lastSeq: 2 }));
    streams[0]!.onReset?.(2);
    await waitUntil(() => fake.events.length === 4 && s.unsentCount === 0, "the older change to be stored again");
    fake.mocks.getEvents.mockImplementation(load);
    await s.receive(fake.events[3]!);
    await settled();
    expect(names()).toEqual(["2", "1", "2"]);
    expect(s.confirmedState.cards[CARD]?.title).toBe("Newer");
    s.stop();
  });

  // The reload reads the events after the snapshot only, so it does not see that the newer change is in
  // the log already: just the answer to sending it again says so, when the older one is stored.
  it.each(["once", "twice", "twice, then from a snapshot that covers both"] as const)("restored backup: a missing change does not undo a newer one that the snapshot covers (loaded %s)", async (times) => {
    const { s, fake, streams, rejected, names, settled } = await answeredThenWaiting(OLDER, [NEWER]);
    s.retryPending();
    await waitUntil(() => fake.events.length === 3, "the newer change to be stored");
    const snapshot = async (upToSeq: number): Promise<void> =>
      fake.setSnapshot(await sealSnapshot(s.link.key, upToSeq, { raw: serializeState((await openWith(s.link.key, fake)).confirmedState) }));
    await snapshot(3);
    const store = fake.mocks.postEvent.getMockImplementation()!;
    let answer: () => void = () => {};
    fake.mocks.postEvent.mockImplementationOnce(store).mockImplementationOnce(async (roomId, body) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return store(roomId, body);
    });
    const before = fake.mocks.postEvent.mock.calls.length;
    streams[0]!.onReset?.(2);
    await waitUntil(() => fake.mocks.postEvent.mock.calls.length === before + 2, "both changes to be sent again");
    await s.receive(fake.events[3]!); // the older one, which leaves the queue
    expect([s.lastSeq, s.pendingCount]).toEqual([4, 1]);
    if (times !== "once") {
      if (times !== "twice") await snapshot(4);
      const loads = fake.mocks.getSnapshot.mock.calls.length;
      streams[0]!.onReset?.(3);
      await waitUntil(() => fake.mocks.getSnapshot.mock.calls.length === loads + 1, "the second reload");
      await (s as unknown as { applyChain: Promise<void> }).applyChain;
    }
    answer();
    await waitUntil(() => s.unsentCount === 0, "the answer to the newer one");
    await s.retrySync();
    await settled();
    expect(names()).toEqual(["2", "1", "2"]);
    expect([s.confirmedState.cards[CARD]?.title, rejected]).toEqual(["Newer", []]);
    s.stop();
  });

  it("restored backup: an older change that went with the lost log does not make a stored newer one count as overtaken", async () => {
    const { s, fake, streams, ids, rename, settled } = await answeredThenWaiting(OLDER, [NEWER], 6);
    await s.receive(fake.events[5]!); // the older one is confirmed at seq 6
    expect([s.lastSeq, s.pendingCount]).toEqual([6, 1]);
    fake.events.length = 2;
    s.retryPending();
    await waitUntil(() => fake.events.length === 3, "the newer change to be stored");
    for (let i = 4; i <= 8; i++) await rename(`n${i}`);
    streams[0]!.onReset?.(2);
    await settled();
    expect(fake.events.filter((e) => e.actor === "link:edit").slice(2).map((e) => e.id)).toEqual([ids[1]]);
    s.stop();
  });

  // The older change was confirmed at seq 6 of the lost log. The snapshot reaches past seq 6, but in the
  // new log somebody else's change stands there. Sent again, the newer one would undo "Theirs".
  it.each([
    ["the event the page has last is another one", 0],
    ["the event the page has last was deleted", 6],
  ])("restored backup: a snapshot past the old place of a lost older change does not make a stored newer one count as overtaken (%s)", async (_name, deleted) => {
    const { s, fake, streams, ids } = await answeredThenWaiting(OLDER, [NEWER], 6);
    await s.receive(fake.events[5]!);
    expect([s.lastSeq, s.pendingCount]).toEqual([6, 1]);
    fake.events.length = 2;
    s.retryPending();
    await waitUntil(() => fake.events.length === 3, "the newer change to be stored");
    const key = await importKey(s.link.key);
    for (const title of ["n4", "n5", "n6", "n7", "Theirs"]) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title }), { actor: "link:owner" });
    fake.setSnapshot(await sealSnapshot(s.link.key, 8, { raw: serializeState((await openWith(s.link.key, fake)).confirmedState) }));
    const load = fake.mocks.getEvents.getMockImplementation()!;
    fake.mocks.getEvents.mockImplementation(async (roomId, after, limit) => load(roomId, Math.max(after, deleted), limit));
    if (deleted > 0) await s.retrySync();
    else streams[0]!.onReset?.(2);
    await waitUntil(() => s.lastSeq === 8 && s.unsentCount === 0, "the reload and the answer to the newer one");
    await s.retrySync();
    await waitUntil(() => s.unsentCount === 0, "every answer");
    await s.retrySync();
    expect(fake.events.filter((e) => e.actor === "link:edit").slice(2).map((e) => e.id)).toEqual([ids[1]]);
    expect([s.pendingCount, s.confirmedState.cards[CARD]?.title]).toEqual([0, "Theirs"]);
    s.stop();
  });

  const CARD_2 = "DDDDDDDDDDD";
  const COL_2 = "EEEEEEEEEEE";
  it.each<[string, OwnChange, OwnChange, number]>([
    ["the text of a new card", ["card.created", { cardId: CARD_2, columnId: COL, title: "New", after: null }], ["card.updated", { cardId: CARD_2, description: "Its text" }], 0],
    ["the text of a new card, and the log has grown since", ["card.created", { cardId: CARD_2, columnId: COL, title: "New", after: null }], ["card.updated", { cardId: CARD_2, description: "Its text" }], 5],
    // The last column cannot be deleted, so the board ignores it until the new one is there.
    ["the old column after a new one", ["column.created", { columnId: COL_2, title: "Doing", after: null }], ["column.deleted", { columnId: COL }], 0],
  ])("restored backup: a change that needed the missing one is sent again after it, not reported as lost (%s)", async (_name, first, second, others) => {
    const { s, fake, streams, rejected, rename, settled } = await answeredThenWaiting(first, [second]);
    const wanted = JSON.stringify([s.state.columns, s.state.cards[CARD_2]?.description]);
    s.retryPending();
    await waitUntil(() => fake.events.length === 3, "the second change to be stored");
    for (let i = 0; i < others; i++) await rename(`other ${i}`);
    streams[0]!.onReset?.(2);
    await settled();
    expect(fake.events.length).toBe(5 + others);
    expect(JSON.stringify([s.confirmedState.columns, s.confirmedState.cards[CARD_2]?.description])).toBe(wanted);
    expect(rejected).toEqual([]);
    s.stop();
  });

  it("restored backup: a stored change that the missing one does not touch is not sent twice", async () => {
    const comment: OwnChange = ["comment.added", { cardId: CARD, commentId: "FFFFFFFFFFF", text: "Hello" }];
    const column: OwnChange = ["column.renamed", { columnId: COL, title: "Doing" }];
    const { s, fake, streams, rejected, names, settled } = await answeredThenWaiting(OLDER, [comment, column]);
    s.retryPending();
    await waitUntil(() => fake.events.length === 4, "both changes to be stored");
    streams[0]!.onReset?.(2);
    await settled();
    // The comment is on the same card, but it is there already. The column has nothing to do with it.
    expect(names()).toEqual(["2", "3", "1"]);
    expect(s.confirmedState.cards[CARD]).toMatchObject({ title: "Older", comments: [{ text: "Hello" }] });
    expect(s.confirmedState.columns.map((c) => c.title)).toEqual(["Doing"]);
    expect(rejected).toEqual([]);
    s.stop();
  });

  // After a restored backup the others can store as many events as were lost, or more, before this page
  // is back. The server then sends no reset, and only the id of the event at lastSeq tells.
  describe("restored backup whose log has grown past the page", () => {
    const rename = (key: CryptoKey, fake: ReturnType<typeof fakeApi>, name: string): Promise<void> =>
      pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name }), { actor: "link:owner" });
    const requests = (fake: ReturnType<typeof fakeApi>): unknown[] => fake.mocks.getEvents.mock.calls.map((c) => [c[1], c[2]]);
    // idle waits until the session has worked off its apply chain.
    const idle = (s: RoomSession): Promise<void> => (s as unknown as { applyChain: Promise<void> }).applyChain;

    // connected opens a page with a live stream that has seen "lost 3" and "lost 4" at seqs 3 and 4.
    async function connected() {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
      await s.start();
      const o = streams[0]!;
      const open = async (): Promise<void> => {
        o.onOpen!();
        await idle(s);
      };
      await open();
      for (const name of ["lost 3", "lost 4"]) {
        await rename(key, fake, name);
        await s.receive(fake.events.at(-1)!);
      }
      expect([s.lastSeq, s.state.name]).toEqual([4, "lost 4"]);
      fake.mocks.getEvents.mockClear();
      fake.mocks.getSnapshot.mockClear();
      return { s, o, key, keyBytes, fake, open };
    }

    // restore replaces the log by a backup that ends at seq 2 and grew by the given card titles since.
    async function restore(key: CryptoKey, fake: ReturnType<typeof fakeApi>, titles: string[]): Promise<void> {
      fake.events.length = 2;
      for (const title of titles) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title }));
    }

    it.each([
      ["to the page's lastSeq", ["new 3", "new 4"]],
      ["past it", ["new 3", "new 4", "new 5", "new 6"]],
    ])("a reconnect loads the board again (the log grew %s)", async (_name, titles) => {
      const { s, key, fake, open } = await connected();
      await restore(key, fake, titles);
      await open();
      expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([2 + titles.length, "T", titles.at(-1)]);
      expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1);
      // The next reconnect finds the same log.
      await open();
      expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1);
      s.stop();
    });

    it("an event that was sent again and got its old seq is not the old one: others stand before it", async () => {
      const { s, key, fake, open } = await connected();
      const last = fake.events[3]!;
      await restore(key, fake, ["new 3"]);
      fake.events.push({ ...last, ts: last.ts + 1 });
      await open();
      expect([s.lastSeq, s.state.name, s.state.cards[CARD]?.title]).toEqual([4, "lost 4", "new 3"]);
      s.stop();
    });

    it.each(["a catch-up", "a load"] as const)("%s notices it too", async (how) => {
      const { s, key, fake } = await connected();
      await restore(key, fake, ["new 3", "new 4", "new 5"]);
      await (how === "a load" ? s.load() : s.retrySync());
      expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([5, "T", "new 5"]);
      s.stop();
    });

    it("an agent whose token works again is not shown as revoked, and an answer from before is not used (P2-FIX-58)", async () => {
      const AGENT = "tok_BBBBBBBBBBB";
      const { s, key, fake, open } = await connected();
      await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: AGENT, name: "Codex", kind: "agent" }));
      await s.receive(fake.events.at(-1)!);
      let active: Array<{ tokenId: string }> = [];
      const listTokens = vi.fn(async () => active);
      (fake.api as unknown as { listTokens: typeof listTokens }).listTokens = listTokens;
      await s.checkTokens();
      expect(s.isRevoked(AGENT)).toBe(true);

      // The backup is of before the token was revoked; the agent had joined by then.
      const again = async (titles: string[]): Promise<void> => {
        fake.events.length = 2;
        await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: AGENT, name: "Codex", kind: "agent" }));
        for (const title of titles) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title }));
      };
      active = [{ tokenId: "BBBBBBBBBBB" }];
      await again(["new 4", "new 5"]);
      await open();
      await flushMicrotasks();
      expect(listTokens).toHaveBeenCalledTimes(2);
      expect(s.isRevoked(AGENT)).toBe(false);

      // The next check is on its way while another backup is restored: its answer counts for nothing.
      let answer: (tokens: Array<{ tokenId: string }>) => void = () => {};
      listTokens.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const check = s.checkTokens();
      await flushMicrotasks();
      await again(["other 4", "other 5", "other 6"]);
      await open();
      answer([]);
      await check;
      await flushMicrotasks();
      expect(listTokens).toHaveBeenCalledTimes(4);
      expect(s.isRevoked(AGENT)).toBe(false);
      s.stop();
    });

    it("a reconnect costs one request for one event, a live event none", async () => {
      const { s, key, fake, open } = await connected();
      const board = s.state;
      await open();
      expect(requests(fake)).toEqual([[3, 1]]);
      expect(s.state).toBe(board); // nothing is built again
      for (let i = 5; i <= 9; i++) {
        await rename(key, fake, `r${i}`);
        await s.receive(fake.events.at(-1)!);
      }
      expect([s.lastSeq, s.state.name]).toEqual([9, "r9"]);
      expect(requests(fake)).toEqual([[3, 1]]);
      expect(fake.mocks.getSnapshot).not.toHaveBeenCalled();
      s.stop();
    });

    // The page asks for a stream after seq 4 while a reload is under way that ends at seq 2. The server
    // sends nothing up to 4, and a reset message that names a seq above 2 changes nothing.
    it.each([
      ["ends before the position of the stream", ["new 3"], 3],
      ["has reached the position of the stream", ["new 3", "new 4"], null],
      ["has grown past the position of the stream", ["new 3", "new 4", "new 5"], null],
    ])("a stream that was asked for before the reload leaves no hole (the log %s)", async (_name, titles, reset) => {
      const { s, o, key, fake } = await connected();
      fake.events.length = 2;
      expect(o.after()).toBe(4);
      await s.retrySync();
      expect(s.lastSeq).toBe(2);
      fake.mocks.getEvents.mockClear();
      await restore(key, fake, titles);
      o.onOpen!();
      if (reset !== null) o.onReset!(reset);
      else for (const env of fake.events.slice(4)) o.onEvent(env);
      await idle(s);
      expect([s.lastSeq, s.state.cards[CARD]?.title]).toEqual([2 + titles.length, titles.at(-1)]);
      // It takes the place of the check for one event, which is back with the next connect.
      expect(requests(fake)).toEqual([[1, 500]]);
      expect(o.after()).toBe(s.lastSeq);
      o.onOpen!();
      await idle(s);
      expect(requests(fake).slice(1)).toEqual([[s.lastSeq - 1, 1]]);
      s.stop();
    });

    it.each(["a reload", "a catch-up"] as const)("an answer of the old server that comes after %s does not make a missing change count as stored", async (how) => {
      const { s, key, fake, open } = await connected();
      const store = fake.mocks.postEvent.getMockImplementation()!;
      let answer: () => void = () => {};
      fake.mocks.postEvent.mockImplementationOnce(async (roomId, body) => {
        const res = await store(roomId, body);
        await new Promise<void>((resolve) => (answer = resolve));
        return res;
      });
      const sent = await s.send("card.updated", { cardId: CARD, title: "Mine" });
      await waitUntil(() => fake.events.length === 5, "the old server to store the change");
      if (how === "a reload") await restore(key, fake, ["new 3", "new 4"]);
      else fake.events.length = 4; // the backup lacks nothing but the change
      for (const title of ["new 5", "new 6"]) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title }));
      await open();
      await s.retrySync();
      expect([s.lastSeq, s.unsentCount]).toEqual([6, 1]);
      answer(); // "stored at seq 5", where the new log holds somebody else's event
      await waitUntil(() => s.unsentCount === 0, "the answer");
      await s.retrySync();
      expect([s.pendingCount, s.confirmedState.cards[CARD]?.title]).toEqual([0, "Mine"]);
      expect(fake.events.slice(6).map((e) => e.id)).toEqual([(sent as { id: string }).id]);
      s.stop();
    });

    it("a reconnect settles an answered change that only a snapshot covers", async () => {
      const { s, key, keyBytes, fake, open } = await connected();
      await s.send("card.updated", { cardId: CARD, title: "Mine" });
      await s.flush();
      const mine = fake.events.at(-1)!;
      await restore(key, fake, ["new 3"]);
      fake.events.push({ ...mine, seq: 4, ts: mine.ts + 1 });
      await rename(key, fake, "new 5");
      fake.setSnapshot(await sealSnapshot(keyBytes, 5, { raw: serializeState((await openWith(keyBytes, fake)).confirmedState) }));
      await s.retrySync(); // the board comes from the snapshot, and the change is sent again
      await waitUntil(() => s.unsentCount === 0, "the answer");
      expect([s.lastSeq, s.pendingCount, s.state.cards[CARD]?.title]).toEqual([5, 1, "Mine"]);
      fake.mocks.getEvents.mockClear();
      await open();
      expect([s.pendingCount, requests(fake)]).toEqual([0, [[4, 500]]]);
      await open();
      expect(requests(fake)).toEqual([[4, 500], [4, 1]]);
      s.stop();
    });

    it("the catch-up before waiting changes are sent is the whole check", async () => {
      const { s, o, fake } = await connected();
      await s.send("card.updated", { cardId: CARD, title: "Mine" });
      await s.flush();
      fake.mocks.postEvent.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
      await s.send("card.updated", { cardId: CARD, title: "Mine 2" });
      await waitUntil(() => fake.mocks.postEvent.mock.calls.length === 2, "the failed request");
      o.onStatus("online");
      o.onOpen!();
      await idle(s);
      expect(requests(fake)).toEqual([[3, 500]]);
      s.stop();
    });

    it("a page that only read the snapshot knows its last event", async () => {
      const first = await connected();
      const { key, keyBytes, fake } = first;
      first.s.stop();
      fake.setSnapshot(await sealSnapshot(keyBytes, 4, { raw: serializeState(first.s.confirmedState) }));
      fake.mocks.getEvents.mockClear();
      const { s, streams } = await openWithStream(keyBytes, fake);
      expect(requests(fake)).toEqual([[3, 500]]);
      expect([s.lastSeq, s.state.name]).toEqual([4, "lost 4"]);
      await s.start();
      fake.setSnapshot(null); // the backup is older than the snapshot
      await restore(key, fake, ["new 3", "new 4"]);
      streams[0]!.onOpen!();
      await idle(s);
      expect([s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual(["T", "new 4"]);
      s.stop();
    });

    it.each([
      ["the next one is still there", 5],
      ["more are gone", 7],
    ])("the last event was compacted away and %s: the board is loaded again once, not as a restored one", async (_name, from) => {
      const { s, o, key, keyBytes, fake, open } = await connected();
      await s.send("card.updated", { cardId: CARD, title: "Mine" }); // seq 5, answered but not seen
      await s.flush();
      for (const name of ["r6", "r7", "r8"]) await rename(key, fake, name);
      const other = await openWith(keyBytes, fake);
      fake.setSnapshot(await sealSnapshot(keyBytes, 8, { raw: serializeState(other.confirmedState) }));
      fake.events.splice(0, from - 1);
      fake.mocks.getSnapshot.mockClear();
      await open();
      expect([s.lastSeq, s.state.name, s.state.cards[CARD]?.title, s.pendingCount]).toEqual([8, "r8", "Mine", 0]);
      await open();
      await s.retrySync();
      expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1);
      expect(fake.posted).toHaveLength(1);
      await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r9" }), { seq: 9, actor: "link:owner" });
      o.onEvent(fake.events.at(-1)!);
      await idle(s);
      expect([s.lastSeq, s.state.name, s.syncError]).toEqual([9, "r9", null]);
      s.stop();
    });

    it("an empty board (lastSeq 0) has nothing to compare", async () => {
      const keyBytes = newKey();
      const key = await importKey(keyBytes);
      const fake = fakeApi("edit");
      const { s, streams } = await openWithStream(keyBytes, fake);
      await s.start();
      streams[0]!.onOpen!();
      await idle(s);
      await pushN(key, fake.events, 2);
      for (const env of fake.events) streams[0]!.onEvent(env);
      await idle(s);
      streams[0]!.onOpen!();
      await idle(s);
      expect([s.lastSeq, s.state.name, s.syncError]).toEqual([2, "r", null]);
      expect(requests(fake)).toEqual([[0, 500], [0, 1], [1, 1]]);
      expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1); // the first load
      s.stop();
    });

    it("a catch-up over several full pages applies every event once, the overlapping one included", async () => {
      const { s, key, fake } = await connected();
      const wrongKey = await importKey(newKey());
      const unreadable = await remoteEnv(wrongKey, 5, payload("room.renamed", MEMBER, { name: "x" }));
      fake.events.push(unreadable);
      await s.receive(unreadable);
      await pushN(key, fake.events, 1100, 6);
      await s.retrySync();
      expect([s.lastSeq, s.unreadable]).toEqual([1105, 1]);
      expect(requests(fake)).toEqual([[4, 500], [503, 500], [1002, 500]]);
      const audit = s.confirmedState.audit.map((a) => a.seq);
      expect(new Set(audit).size).toBe(audit.length);
      s.stop();
    });

    it("a page that holds only the overlapping event is followed by the next one", async () => {
      const { s, key, fake } = await connected();
      for (const name of ["r5", "r6"]) await rename(key, fake, name);
      fake.mocks.getEvents.mockImplementation(async (_r: string, after: number) => ({ events: fake.events.filter((e) => e.seq > after).slice(0, 1), lastSeq: 6 }));
      await s.retrySync();
      expect([s.lastSeq, s.state.name]).toEqual([6, "r6"]);
      s.stop();
    });

    it("events that arrive while the check runs are applied to the new board", async () => {
      const { s, o, key, fake } = await connected();
      await restore(key, fake, ["new 3", "new 4"]);
      const load = fake.mocks.getEvents.getMockImplementation()!;
      let answer: () => void = () => {};
      fake.mocks.getEvents.mockImplementationOnce(async (r, after, limit) => {
        const page = await load(r, after, limit);
        await new Promise<void>((resolve) => (answer = resolve));
        return page;
      });
      o.onOpen!();
      await waitUntil(() => fake.mocks.getEvents.mock.calls.length === 1, "the check");
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "new 5" }));
      o.onEvent(fake.events[4]!);
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "new 6" }));
      o.onEvent(fake.events[5]!);
      answer();
      await idle(s);
      expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([6, "T", "new 6"]);
      s.stop();
    });

    it("an event of the old connection is not applied to the new board", async () => {
      const { s, o, key, fake } = await connected();
      const old = await remoteEnv(key, 5, payload("room.renamed", MEMBER, { name: "lost 5" }));
      let answer: () => void = () => {};
      fake.mocks.getEvents.mockImplementationOnce(async () => {
        const page = { events: fake.events.slice(3), lastSeq: 4 };
        await new Promise<void>((resolve) => (answer = resolve));
        return page;
      });
      void s.retrySync(); // the old server still answers this one
      void s.retrySync(); // this one waits, and asks the new server
      o.onEvent(old);
      await waitUntil(() => fake.mocks.getEvents.mock.calls.length === 1, "the first request");
      await restore(key, fake, ["new 3", "new 4"]);
      o.onOpen!();
      answer();
      await idle(s);
      expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([4, "T", "new 4"]);
      s.stop();
    });

    it("while the check fails no event is applied; its retry finds the other log", async () => {
      vi.useFakeTimers();
      try {
        const { s, o, key, fake } = await connected();
        await restore(key, fake, ["new 3", "new 4", "new 5"]);
        fake.mocks.getEvents.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
        o.onOpen!();
        o.onEvent(fake.events[4]!); // it would give the page an event of the new log
        await waitUntil(() => s.syncError === "network", "the failed check");
        await idle(s);
        expect([s.lastSeq, s.state.name, fake.mocks.getEvents.mock.calls.length]).toEqual([4, "lost 4", 1]);
        await vi.advanceTimersByTimeAsync(1250);
        await waitUntil(() => s.syncError === null, "the retry");
        expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([5, "T", "new 5"]);
        s.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("own changes that wait are sent again exactly once", async () => {
      const { s, o, key, fake, open } = await connected();
      const ids: string[] = [];
      const send = async (data: Record<string, unknown>): Promise<void> => {
        ids.push(((await s.send("card.updated", { cardId: CARD, ...data })) as { id: string }).id);
      };
      await send({ description: "answered" }); // seq 5, not seen on the stream
      await s.flush();
      const store = fake.mocks.postEvent.getMockImplementation()!;
      fake.mocks.postEvent.mockRejectedValue(new ApiError(0, "network", "network request failed"));
      await send({ priority: "high" });
      await waitUntil(() => fake.mocks.postEvent.mock.calls.length === 2, "the failed request");
      await restore(key, fake, ["new 3", "new 4", "new 5", "new 6"]);
      fake.mocks.postEvent.mockImplementation(store);
      o.onStatus("offline");
      o.onStatus("online");
      await open();
      await waitUntil(() => s.unsentCount === 0, "both changes to be stored");
      await s.retrySync();
      await open();
      expect(fake.events.slice(6).map((e) => e.id)).toEqual(ids);
      expect(fake.posted.map((p) => p.id)).toEqual([ids[0], ...ids]);
      expect(s.pendingCount).toBe(0);
      expect(s.confirmedState.cards[CARD]).toMatchObject({ title: "new 6", description: "answered", priority: "high" });
      s.stop();
    });

    it("a log that ends before the page: the check loads the board again, the reset message after it does not", async () => {
      const { s, o, key, fake } = await connected();
      const store = fake.mocks.postEvent.getMockImplementation()!;
      for (const title of ["Mine", "Mine 2"]) {
        fake.mocks.postEvent.mockRejectedValue(new ApiError(0, "network", "network request failed"));
        const failed = fake.mocks.postEvent.mock.calls.length + 1;
        await s.send("card.updated", { cardId: CARD, title });
        await waitUntil(() => fake.mocks.postEvent.mock.calls.length === failed, "the failed request");
        await restore(key, fake, []);
        fake.mocks.postEvent.mockImplementation(store);
        fake.mocks.getEvents.mockClear();
        fake.mocks.getSnapshot.mockClear();
        o.onStatus("offline");
        o.onStatus("online"); // sends the change that waits: it takes seq 3 before the board is loaded
        o.onOpen!();
        o.onReset!(2);
        await idle(s);
        expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title, s.pendingCount]).toEqual([3, "T", title, 0]);
        expect(requests(fake).slice(1)).toEqual([[0, 500]]);
        expect(fake.mocks.getSnapshot).toHaveBeenCalledTimes(1);
        await rename(key, fake, "lost 4"); // the next round restores the backup once more
        await s.receive(fake.events[3]!);
      }
      expect(fake.posted).toHaveLength(2);
      s.stop();
    });

    it("a reset message still counts after a reload that read the old log and did not see its last event", async () => {
      const { s, o, key, keyBytes, fake } = await connected();
      await pushN(key, fake.events, 4, 5);
      fake.setSnapshot(await sealSnapshot(keyBytes, 8, { raw: serializeState((await openWith(keyBytes, fake)).confirmedState) }));
      const backup = fake.events.splice(0).slice(0, 2); // everything is compacted away
      fake.mocks.getEvents.mockClear();
      const load = fake.mocks.getEvents.getMockImplementation()!;
      let answer: () => void = () => {};
      fake.mocks.getEvents.mockImplementationOnce(load).mockImplementationOnce(async (r, after, limit) => {
        const page = await load(r, after, limit);
        await new Promise<void>((resolve) => (answer = resolve));
        return page;
      });
      void s.retrySync();
      await waitUntil(() => fake.mocks.getEvents.mock.calls.length === 2, "the events after the snapshot");
      fake.setSnapshot(null);
      fake.events.push(...backup);
      o.onOpen!();
      o.onReset!(2);
      await restore(key, fake, ["new 3", "new 4", "new 5", "new 6", "new 7", "new 8"]);
      answer();
      await idle(s);
      expect([s.lastSeq, s.confirmedState.name, s.state.cards[CARD]?.title]).toEqual([8, "T", "new 8"]);
      s.stop();
    });

    // hold answers the nth getEvents call from now with the log of the moment it was asked, but late.
    function hold(fake: ReturnType<typeof fakeApi>, nth: number, limit?: number): () => void {
      const load = fake.mocks.getEvents.getMockImplementation()!;
      let answer: () => void = () => {};
      for (let i = 1; i < nth; i++) fake.mocks.getEvents.mockImplementationOnce(load);
      fake.mocks.getEvents.mockImplementationOnce(async (r, after, n) => {
        const page = await load(r, after, limit ?? n);
        await new Promise<void>((resolve) => (answer = resolve));
        return page;
      });
      return () => answer();
    }

    it("a stream that connects again while the backup is loaded: the page gets what was stored meanwhile", async () => {
      const { s, o, key, fake } = await connected(); // page at 4
      await restore(key, fake, ["new 3"]); // log 3
      const answer = hold(fake, 2);
      o.onOpen!(); // after=4, log 3: reset
      o.onReset!(2);
      await waitUntil(() => fake.mocks.getEvents.mock.calls.length === 2, "the reload");
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "new 4" }));
      expect(o.after()).toBe(4); // the stream drops and connects again: after=4, log 4: no reset, no event
      o.onOpen!();
      answer();
      await idle(s);
      await idle(s);
      expect([s.lastSeq, s.state.cards[CARD]?.title, s.syncError]).toEqual([4, "new 4", null]);
      s.stop();
    });

    it("a restore during the catch-up for a gap: the event that showed the gap is gone too", async () => {
      const { s, o, key, fake } = await connected(); // page at 4
      const lost = [5, 6, 7, 8];
      for (const n of lost) await rename(key, fake, `lost ${n}`);
      const gap = fake.events[7]!; // 8 while the page is at 4: a gap
      await restore(key, fake, []);
      const answer = hold(fake, 1);
      o.onEvent(gap); // arrived before the restart, its catch-up is answered by the restored log
      await waitUntil(() => fake.mocks.getEvents.mock.calls.length === 1, "the catch-up");
      o.onOpen!(); // after=4, log 2
      o.onReset!(2);
      answer();
      await idle(s);
      await idle(s);
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "new 3" }));
      o.onEvent(fake.events[2]!);
      await idle(s);
      expect([s.lastSeq, s.state.name, s.state.cards[CARD]?.title]).toEqual([3, "T", "new 3"]);
      s.stop();
    });

    it("a page that wakes up long after its last check writes no snapshot of its old board", async () => {
      const { s, o, key, fake, open } = await connected();
      await pushN(key, fake.events, 495, 5);
      await s.retrySync();
      expect(s.lastSeq).toBe(499);
      const last = await remoteEnv(key, 500, payload("room.renamed", MEMBER, { name: "lost 500" }));
      await restore(key, fake, []);
      await pushN(key, fake.events, 600, 3);
      o.onEvent(last); // received before the page went to sleep, handled after
      await idle(s);
      await s.pendingSnapshot;
      expect(s.lastSeq).toBe(500);
      expect(fake.putSnapshotCalls).toHaveLength(0);
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      try {
        await open();
        await s.pendingSnapshot;
      } finally {
        later.mockRestore();
      }
      expect(fake.putSnapshotCalls.map((c) => c.upToSeq)).toEqual([602]);
      expect(s.state.cards).toEqual((await openWith(s.link.key, fake)).state.cards);
      s.stop();
    });

    it("a log that is replaced between two requests of a load is read from the start again", async () => {
      const keyBytes = newKey();
      const key = await importKey(keyBytes);
      const fake = fakeApi("view");
      await pushN(key, fake.events, 600);
      const load = fake.mocks.getEvents.getMockImplementation()!;
      fake.mocks.getEvents.mockImplementationOnce(async (r, after, limit) => {
        const page = await load(r, after, limit);
        fake.events.length = 1;
        for (let i = 0; i < 700; i++) fake.events.push({ ...page.events[1]!, seq: i + 2, id: newId(16) });
        return page;
      });
      const s = await openWith(keyBytes, fake);
      expect(s.lastSeq).toBe(701);
      expect(requests(fake)).toEqual([[0, 500], [499, 500], [0, 500], [499, 500]]);
      s.stop();
    });
  });

  it("a page the server cut short is followed until lastSeq", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const key = await importKey(keyBytes);
    await pushN(key, fake.events, 8);
    // The server ends a page after 1 MiB, long before the limit the page asked for (PROTOCOL.md §6.1).
    const cut = (after: number) =>
      Promise.resolve({ events: fake.events.filter((e) => e.seq > after).slice(0, 3), lastSeq: fake.events.length });
    fake.mocks.getEvents.mockImplementation(async (_r: string, after: number) => cut(after));
    const s = await openWith(keyBytes, fake);
    await s.load();
    expect(s.lastSeq).toBe(8);
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "x9" }), { actor: "link:owner" });
    for (let i = 10; i <= 16; i++) await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: `x${i}` }), { actor: "link:owner" });
    await s.receive(fake.events[15]!); // a gap: the catch-up reads three pages
    expect(s.lastSeq).toBe(16);
    expect(s.state.name).toBe("x16");
  });

  it("duplicate envelope (seq <= lastSeq) is ignored", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    const before = s.state;
    await s.receive(await remoteEnv(key, 2, payload("card.updated", MEMBER, { cardId: CARD, title: "dup" })));
    expect(s.lastSeq).toBe(2);
    expect(s.state).toBe(before);
  });

  // told opens a room with one card and notes the title of that card with every "state".
  async function told() {
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(newKey(), fake);
    const titles: (string | undefined)[] = [];
    s.subscribe((e) => {
      if (e.kind === "state") titles.push(s.state.cards[CARD]?.title);
    });
    const rename = (seq: number): Promise<Envelope> => remoteEnv(key, seq, payload("card.updated", MEMBER, { cardId: CARD, title: `T${seq}` }));
    return { fake, s, titles, rename };
  }

  it("many events at once are told once, also when the last one is a duplicate or fails (P3-FIX-13)", async () => {
    const { fake, s, titles, rename } = await told();
    const envs = await Promise.all([3, 4, 5, 6, 7, 8].map(rename));
    await Promise.all(envs.slice(0, 3).map((env) => s.receive(env)));
    expect(titles).toEqual(["T5"]);
    // 5 is there already.
    await Promise.all([envs[3]!, envs[2]!].map((env) => s.receive(env)));
    expect(titles).toEqual(["T5", "T6"]);
    // 9 has a gap before it, and the server cannot be asked for 8.
    fake.mocks.getEvents.mockRejectedValueOnce(new ApiError(0, "network", "x"));
    const results = await Promise.allSettled([envs[4]!, await rename(9)].map((env) => s.receive(env)));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(titles).toEqual(["T5", "T6", "T7"]);
    await s.receive(envs[4]!); // a duplicate alone tells nothing
    expect(titles).toHaveLength(3);
    s.stop();
  });

  it("an own change that arrives among many events is told at once", async () => {
    const { fake, s, titles, rename } = await told();
    fake.events.push(await rename(3));
    await s.send("comment.added", { cardId: CARD, commentId: "KKKKKKKKKKK", text: "mine" }); // stored as 4
    const counts: number[] = [];
    s.subscribe(() => counts.push(s.pendingCount));
    titles.length = 0;
    await Promise.all([...fake.events.slice(2), await rename(5), await rename(6)].map((env) => s.receive(env)));
    expect(titles).toEqual(["T3", "T6"]);
    expect(counts).toEqual([0, 0]); // it does not wait as "Saving…"
    s.stop();
  });

  it("gap (seq lastSeq+3) triggers catchUp with after=lastSeq-1 and applies all in order", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r4" }), { seq: 4, actor: "link:owner" });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r5" }), { seq: 5, actor: "link:owner" });
    await s.receive(await remoteEnv(key, 5, payload("room.renamed", MEMBER, { name: "r5" }), undefined));
    expect(s.lastSeq).toBe(5);
    expect(s.state.name).toBe("r5");
    const afterArgs = fake.mocks.getEvents.mock.calls.map((c) => c[1]);
    expect(afterArgs).toEqual([0, 1, 0]); // the load, the catch-up with after = lastSeq - 1, the reload (event 3 is missing)
  });

  it("compaction gap on receive reloads from the snapshot like the first load", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 2); // seqs 1..2
    const s1 = await openWith(keyBytes, fake);
    const snap = await sealSnapshot(keyBytes, 2, { raw: serializeState(s1.confirmedState) });
    fake.setSnapshot(snap);
    // Events 3..15 compacted away; the stored log continues at 16, 17, 20.
    fake.events.length = 0;
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r16" }), { seq: 16, actor: "link:owner" });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r17" }), { seq: 17, actor: "link:owner" });
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r20" }), { seq: 20, actor: "link:owner" });
    // A fresh open: the snapshot covers 1..2, the event log starts at 16 (gap recorded).
    const s2 = await openWith(keyBytes, fake);
    expect(s2.historyGapFrom).toBe(16);
    expect(s2.lastSeq).toBe(20);
    const snapCallsBefore = fake.mocks.getSnapshot.mock.calls.length;
    // A gap on receive (seq 22 with 21 compacted too) triggers the snapshot reload path.
    fake.events.length = 0;
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r22" }), { seq: 22, actor: "link:owner" });
    await s2.receive(await remoteEnv(key, 22, payload("room.renamed", MEMBER, { name: "r22" })));
    expect(fake.mocks.getSnapshot.mock.calls.length).toBeGreaterThan(snapCallsBefore); // reloaded via snapshot
    expect(s2.lastSeq).toBe(22);
    expect(s2.state.name).toBe("r22");
  });

  it("undecryptable remote event: lastSeq advances, unreadable counts, no throw", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    const bad = await remoteEnv(key, 3, payload("room.renamed", MEMBER, { name: "x" }));
    const wrongKeyBlob = await encryptPayload(await importKey(newKey()), ROOM, payload("room.renamed", MEMBER, { name: "x" }));
    await s.receive({ ...bad, blob: wrongKeyBlob });
    expect(s.unreadable).toBe(1);
    expect(s.lastSeq).toBe(3);
  });

  it("rejected outcome (400): item gone from display, one rejected event", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    fake.mocks.postEvent.mockRejectedValue(new ApiError(400, "bad_request", "no"));
    const res = await s.send("card.created", { cardId: "DDDDDDDDDDD", columnId: COL, title: "New", after: null });
    expect(res.ok).toBe(true); // accepted into the queue
    await waitUntil(() => s.pendingCount === 0, "an empty queue");
    expect(s.state.cards["DDDDDDDDDDD"]).toBeUndefined();
    expect(events.slice(-2).map((e) => e.kind)).toEqual(["state", "rejected"]);
    const rejected = events.filter((e) => e.kind === "rejected");
    expect(rejected.length).toBe(1);
    expect((rejected[0] as { message: string }).message).toBe("The server did not accept this request.");
    // The change comes with it, so the view can give the typed text back.
    expect((rejected[0] as { change?: unknown }).change).toEqual({
      type: "card.created",
      data: { cardId: "DDDDDDDDDDD", columnId: COL, title: "New", after: null },
    });
  });

  it("a refused change says which stored text its author knew, not the one that came while it waited", async () => {
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(newKey(), fake);
    const before = s.state.cards[CARD]?.title ?? "";
    const changes: unknown[] = [];
    s.subscribe((e) => {
      if (e.kind === "rejected") changes.push(e.change?.seen);
    });
    let refuse: () => void = () => {};
    fake.mocks.postEvent.mockImplementation(async () => {
      await new Promise<void>((resolve) => (refuse = resolve));
      throw new ApiError(507, "room_full", "This room is full (50 MB).");
    });
    await s.send("card.updated", { cardId: CARD, title: "Mine" });
    await s.receive(await remoteEnv(key, 3, payload("card.updated", MEMBER, { cardId: CARD, title: "Hers" })));
    expect(s.state.cards[CARD]?.title).toBe("Mine"); // the waiting change covers it
    await s.send("card.updated", { cardId: CARD, title: "Mine 2" });
    refuse();
    await waitUntil(() => fake.mocks.postEvent.mock.calls.length === 2, "the second request");
    refuse();
    await waitUntil(() => changes.length === 2, "both refusals");
    expect(changes).toEqual([{ title: [before] }, { title: ["Mine", before] }]);
    expect(s.state.cards[CARD]?.title).toBe("Hers");
    s.stop();
  });

  it("30 saves of one field are all taken while the server answers none of them", async () => {
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(newKey(), fake);
    fake.mocks.postEvent.mockImplementation(() => new Promise(() => {}));
    for (let i = 1; i <= 30; i++) {
      expect((await s.send("card.updated", { cardId: CARD, title: `Title ${i}` })).ok).toBe(true);
    }
    expect(s.pendingCount).toBe(30);
    expect(s.state.cards[CARD]?.title).toBe("Title 30");
    s.stop();
  });

  it("a change by someone else that arrives while an own one is encrypted counts as not seen", async () => {
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(newKey(), fake);
    const before = s.state.cards[CARD]?.title ?? "";
    const seen: unknown[] = [];
    s.subscribe((e) => {
      if (e.kind === "rejected") seen.push(e.change?.seen);
    });
    fake.mocks.postEvent.mockRejectedValue(new ApiError(507, "room_full", "full"));
    const hers = s.receive(await remoteEnv(key, 3, payload("card.updated", MEMBER, { cardId: CARD, title: "Hers" })));
    const mine = s.send("card.updated", { cardId: CARD, title: "Mine" });
    await Promise.all([hers, mine]);
    await waitUntil(() => seen.length === 1, "the refusal");
    expect(seen).toEqual([{ title: [before] }]);
    s.stop();
  });

  // race lets the server hold own changes, stores the change of somebody else first or last, and then
  // shows this page the log. It returns what the page says about replaced texts.
  describe("two people save the same text at the same moment", () => {
    const replacedBy = (events: SessionEvent[]): unknown[] => events.flatMap((e) => (e.kind === "replaced" ? [e.change] : []));

    async function race(
      mine: Record<string, unknown>[],
      hers: Record<string, unknown>,
      o: { hersAt?: number; by?: "stream" | "catch-up" } = {},
    ): Promise<{ events: SessionEvent[]; s: RoomSession; fake: ReturnType<typeof fakeApi>; key: CryptoKey }> {
      const fake = fakeApi("edit");
      const { s, key } = await openRoomWithCard(newKey(), fake);
      const events: SessionEvent[] = [];
      s.subscribe((e) => events.push(e));
      const base = fake.events.length;
      const at = o.hersAt ?? 0;
      let stored: () => void = () => {};
      const go = new Promise<void>((resolve) => (stored = resolve));
      const store = fake.mocks.postEvent.getMockImplementation()!;
      fake.mocks.postEvent.mockImplementation(async (r: string, body: { id: string; blob: string }) => {
        await go;
        if (fake.events.length === base + at) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, ...hers }), { seq: base + at + 1 });
        return store(r, body);
      });
      const send = async (data: Record<string, unknown>): Promise<void> => {
        expect((await s.send("card.updated", { cardId: CARD, ...data })).ok).toBe(true);
      };
      for (const data of mine) await send(data);
      stored();
      await waitUntil(() => s.unsentCount === 0, "the answers");
      if (at === mine.length) await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, ...hers }));
      if (o.by === "catch-up") await s.retrySync();
      else for (const env of [...fake.events].slice(base)) await s.receive(env);
      await waitUntil(() => s.pendingCount === 0, "the confirmed changes");
      return { events, s, fake, key };
    }

    it.each(["stream", "catch-up"] as const)("the one whose change replaced a text they had not seen gets that text (%s)", async (by) => {
      const { events, s } = await race([{ description: "Mine" }], { description: "Hers" }, { by });
      expect(s.state.cards[CARD]?.description).toBe("Mine");
      expect(replacedBy(events)).toEqual([{ type: "card.updated", data: { cardId: CARD, description: "Hers" } }]);
      s.stop();
    });

    it("the one whose text was replaced later hears nothing: whether its author had seen it is not in the log", async () => {
      const { events, s } = await race([{ description: "Mine" }], { description: "Hers" }, { hersAt: 1 });
      expect(s.state.cards[CARD]?.description).toBe("Hers");
      expect(replacedBy(events)).toEqual([]);
      s.stop();
    });

    it("of two own changes in a row the first one says it, and the second one replaces only the own text", async () => {
      const { events, s } = await race([{ description: "Mine" }, { description: "Mine 2" }], { description: "Hers" });
      expect(replacedBy(events)).toHaveLength(1);
      s.stop();
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ["another field", { description: "Mine" }, { title: "Hers" }],
      ["the same words", { description: "Same" }, { description: "Same" }],
      ["an emptied text", { description: "Mine" }, { description: "" }],
      ["the text as it was before", { title: "Mine" }, { title: "First" }],
    ])("no false alarm: %s", async (_what, mine, hers) => {
      const { events, s, fake } = await race([mine], hers);
      expect(fake.events).toHaveLength(4);
      expect(replacedBy(events)).toEqual([]);
      s.stop();
    });

    it("no false alarm for a text that was on the board when the person saved (they agreed to replace it)", async () => {
      const fake = fakeApi("edit");
      const { s, key } = await openRoomWithCard(newKey(), fake);
      const events: SessionEvent[] = [];
      s.subscribe((e) => events.push(e));
      await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, description: "Hers" }));
      await s.receive(fake.events.at(-1)!);
      await s.send("card.updated", { cardId: CARD, description: "Mine" });
      await s.flush();
      await s.retrySync();
      expect([s.pendingCount, s.state.cards[CARD]?.description]).toEqual([0, "Mine"]);
      // The same log read again, by this page and by one that opens now, says nothing about old changes.
      const again = await RoomSession.open(s.link, { api: fake.api });
      again.subscribe((e) => events.push(e));
      await again.load();
      expect(replacedBy(events)).toEqual([]);
      s.stop();
      again.stop();
    });
  });

  // An own change that the server stored after a change that made it impossible (PROTOCOL.md §4.5).
  async function lostRace(type: string, data: Record<string, unknown>, by: "stream" | "catch-up" | "reload"): Promise<SessionEvent[]> {
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(newKey(), fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    let release: () => void = () => {};
    fake.mocks.postEvent.mockImplementationOnce(async (_r: string, body: { id: string; blob: string }) => {
      await new Promise<void>((resolve) => (release = resolve));
      fake.events.push({ seq: 4, id: body.id, actor: "link:edit", ts: 4, blob: body.blob });
      return { seq: 4, ts: 4, existed: false };
    });
    expect((await s.send(type, data)).ok).toBe(true);
    await waitUntil(() => fake.mocks.postEvent.mock.calls.length === 1, "the request");
    await pushEvent(key, fake.events, payload("card.deleted", MEMBER, { cardId: CARD }), { seq: 3 });
    if (by === "stream") await s.receive(fake.events[2] as Envelope);
    release();
    await waitUntil(() => fake.events.length === 4 && s.unsentCount === 0, "the stored change");
    if (by === "reload") await s.load();
    else await s.receive(fake.events[3] as Envelope); // with a gap this is a catch-up
    await waitUntil(() => s.pendingCount === 0, "the confirmed change");
    expect(s.state.cards[CARD]).toBeUndefined();
    s.stop();
    return events;
  }

  it.each(["stream", "catch-up", "reload"] as const)("an own change the board ignored is reported, not taken for saved (%s)", async (by) => {
    const data = { cardId: CARD, commentId: "DDDDDDDDDDD", text: "typed text" };
    const events = await lostRace("comment.added", data, by);
    const at = events.findIndex((e) => e.kind === "rejected");
    expect(events[at]).toMatchObject({ kind: "rejected", code: "not_applied", change: { type: "comment.added", data } });
    expect(events[at - 1]).toEqual({ kind: "state", rollback: true });
    expect(events.filter((e) => e.kind === "rejected")).toHaveLength(1);
  });

  it("a change that somebody else already made is no refusal", async () => {
    const events = await lostRace("card.deleted", { cardId: CARD }, "stream");
    expect(events.filter((e) => e.kind === "rejected")).toHaveLength(0);
  });

  it("a throwing listener does not stop the next listener", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    const second = vi.fn();
    s.subscribe(() => {
      throw new Error("boom");
    });
    s.subscribe(second);
    await s.send("card.updated", { cardId: CARD, title: "x" });
    expect(second).toHaveBeenCalled();
  });
});

// --- P2-17: encrypted presence (FR-LINK-06, FR-E2E-02) ---

// fakeDoc is the slice of Document the presence sender watches: always visible here (the hidden
// tab behaviour is covered in sync/presence.test.ts).
function fakeDoc(): PresenceDoc {
  return {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

// openWithStream opens a session with a fake stream (no SSE, no window) and the visible fake
// document, so the presence wiring can be driven from the test. withMember = false leaves the
// session without a member id (a fresh room, where the id arrives after the join).
async function openWithStream(keyBytes: Uint8Array, fake: ReturnType<typeof fakeApi>, withMember = true) {
  const streams: EventStreamOptions[] = [];
  const s = await RoomSession.open(makeLink(keyBytes, newSecret()), {
    api: fake.api,
    now: () => 4242,
    stream: (o) => {
      streams.push(o);
      return { start: vi.fn(), stop: vi.fn() };
    },
    doc: fakeDoc(),
  });
  if (withMember) s.setMemberId(MEMBER);
  return { s, streams };
}
// waitForPosts polls until the sender has posted n blobs (WebCrypto resolves off the microtask
// queue, so a plain await is not enough). Real timers here: the 20 s interval is covered with fake
// timers in sync/presence.test.ts, and these tests drive sends through setMemberId instead.
async function waitForPosts(fake: ReturnType<typeof fakeApi>, n: number): Promise<void> {
  await waitUntil(() => fake.presencePosts.length === n, `${n} presence posts`);
}

// settleMs waits a short real interval before a check that something did NOT happen (a post, a
// second announcement, a retried write). Nothing becomes visible to wait for, and a busy machine
// can only make such a check pass, never fail it; every wait for a result uses waitUntil.
function settleMs(ms = 50): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("RoomSession presence (P2-17)", () => {
  it("relays a stream presence message as a presence session event", async () => {
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(newKey(), fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    await s.start();
    streams[0]!.onPresence({ actor: "link:edit", blob: "BLOB" });
    expect(events.filter((e) => e.kind === "presence")).toEqual([
      { kind: "presence", actor: "link:edit", blob: "BLOB" },
    ]);
    s.stop();
  });

  it("setLinkVersions changes only the link versions of the room info", async () => {
    const s = await openWith(newKey(), fakeApi("owner"));
    const before = s.info;
    s.setLinkVersions({ view: 1, edit: 3 });
    expect(s.info).toEqual({ ...before, linkVersions: { view: 1, edit: 3 } });
    s.stop();
  });

  it("a stream room message updates the room info and emits a room session event (P3-02)", async () => {
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(newKey(), fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    await s.start();
    expect(s.info.webConnectorActive).toBe(false);
    streams[0]!.onRoom?.({ expiresAt: 777, inactivityDays: 7, webConnectorActive: true, webConnectorSince: 120 });
    expect(s.info.webConnectorActive).toBe(true);
    expect(s.info.webConnectorSince).toBe(120);
    expect(s.info.expiresAt).toBe(777);
    expect(s.info.inactivityDays).toBe(7);
    expect(s.info.role).toBe("edit"); // the other fields of the room info stay
    expect(events.filter((e) => e.kind === "room")).toEqual([{ kind: "room" }]);
    streams[0]!.onRoom?.({ expiresAt: 778, inactivityDays: 7, webConnectorActive: false, webConnectorSince: 120 });
    expect(s.info.webConnectorActive).toBe(false);
    expect(s.info.webConnectorSince).toBe(120);
    expect(events.filter((e) => e.kind === "room")).toHaveLength(2);
    s.stop();
  });

  it("posts one encrypted presence blob at start with the member id and this page's clock", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openWithStream(keyBytes, fake);
    await s.start();
    await waitForPosts(fake, 1);
    const key = await importKey(keyBytes);
    const p = await decodePresence(key, ROOM, fake.presencePosts[0]!);
    expect(p).toEqual({ v: 1, memberId: MEMBER, name: "", at: 4242 }); // no device name in this test
    expect(fake.events).toHaveLength(0); // presence never becomes a stored event
    s.stop();
  });

  it("posts as soon as the member id arrives; nothing is sent without one", async () => {
    const fake = fakeApi("edit");
    const { s } = await openWithStream(newKey(), fake, false);
    await s.start();
    await settleMs();
    expect(fake.presencePosts).toHaveLength(0); // no member id: nothing to announce yet
    s.setMemberId(MEMBER);
    await waitForPosts(fake, 1);
    s.stop();
  });

  it("stop() ends the sender: a later send attempt posts nothing", async () => {
    const fake = fakeApi("edit");
    const { s } = await openWithStream(newKey(), fake);
    await s.start();
    await waitForPosts(fake, 1);
    s.stop();
    s.setMemberId(MEMBER); // the sender is gone, so even an immediate send does nothing
    await settleMs();
    expect(fake.presencePosts).toHaveLength(1);
  });

  it("a fatal stream error stops the sender and reports the failure", async () => {
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(newKey(), fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    await s.start();
    await waitForPosts(fake, 1);
    streams[0]!.onFatal("unauthorized");
    s.setMemberId(MEMBER);
    await settleMs();
    expect(fake.presencePosts).toHaveLength(1);
    expect(events.some((e) => e.kind === "fatal")).toBe(true);
  });

  it("no presence is posted while the stream is offline; it resumes when back online", async () => {
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(newKey(), fake);
    await s.start();
    await waitForPosts(fake, 1);

    streams[0]!.onStatus("offline");
    s.setMemberId(MEMBER); // would post at once when online
    await settleMs();
    expect(fake.presencePosts).toHaveLength(1); // skipped, not queued

    streams[0]!.onStatus("online");
    s.setMemberId(MEMBER);
    await waitForPosts(fake, 2);
    s.stop();
  });
});

describe("RoomSession room limits (P2-FIX-02)", () => {
  // The room's own card limit (2), not the default 1000.
  const limitedRoom: RoomInfo = {
    ...roomInfo("edit"),
    limits: { maxCardsPerRoom: 2, maxColumnsPerBoard: 20, maxRoomSize: 52428800 },
  };
  const createdRoom = { name: "T", columns: [{ columnId: MEMBER, title: "Todo", done: false }] };
  const cardId = (i: number): string => `card000000${i}`;
  const cardEvent = (i: number): Payload =>
    payload("card.created", MEMBER, { cardId: cardId(i), columnId: MEMBER, title: `C${i}`, after: null });
  const unreadableColumn = (): Payload =>
    payload("column.created", MEMBER, { columnId: "BBBBBBBBBBB", title: "X", after: null });

  it("defaults to 1000 cards and 20 columns when room info lacks limits", async () => {
    const info = roomInfo("edit");
    delete info.limits;
    const fake = fakeApi("edit");
    fake.mocks.getRoom.mockResolvedValue(info);
    const s = await openWith(newKey(), fake);
    expect(s.limits).toEqual({ maxCardsPerRoom: 1000, maxColumnsPerBoard: 20 });
    s.stop();
  });

  it("uses room info and allows only one of two simultaneous creates for the last slot", async () => {
    const fake = fakeApi("edit");
    fake.mocks.getRoom.mockResolvedValue({
      ...limitedRoom,
      limits: { maxCardsPerRoom: 2, maxColumnsPerBoard: 2, maxRoomSize: 52428800 },
    });
    const { s } = await openRoomWithCard(newKey(), fake);
    expect(s.limits).toMatchObject({ maxCardsPerRoom: 2, maxColumnsPerBoard: 2 });
    const [first, second, third, fourth] = await Promise.all([
      s.send("card.created", { cardId: cardId(1), columnId: COL, title: "A", after: null }),
      s.send("card.created", { cardId: cardId(2), columnId: COL, title: "B", after: null }),
      s.send("column.created", { columnId: "colTodo0001", title: "C", after: null }),
      s.send("column.created", { columnId: "colTodo0002", title: "D", after: null }),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toEqual({
      ok: false, code: "card_limit",
      message: "This board has reached its limit of 2 cards (archived cards count too). Delete cards you no longer need to add new ones.",
    });
    expect(third.ok).toBe(true);
    expect(fourth).toEqual({
      ok: false, code: "column_limit",
      message: "This board has reached its limit of 2 columns. Delete a column to add a new one.",
    });
    expect(fake.posted).toHaveLength(2);
    expect(s.pendingCount).toBe(2);
    s.stop();
  });

  // The limits live on the state as a hidden symbol; an unreadable event only moves lastSeq
  // forward, so the limit must still be the room's own and not the default.
  it("a non-default card limit survives an unreadable event", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    fake.mocks.getRoom.mockResolvedValue(limitedRoom);
    await pushEvent(key, fake.events, payload("room.created", MEMBER, createdRoom), { seq: 1 });
    await pushEvent(key, fake.events, unreadableColumn(), { seq: 2, wrongKey: true });
    for (let i = 1; i <= 3; i++) await pushEvent(key, fake.events, cardEvent(i), { seq: 2 + i });

    const s = await openWith(keyBytes, fake);
    expect(s.unreadable).toBe(1); // an undecryptable event is unreadable, not ignored
    expect(s.state.lastSeq).toBe(5);
    // Every card stays: the reducer never hides a card (OQ-21 option C, P2-FIX-11). The room's
    // limit is what the sending app uses to refuse a new card.
    expect(Object.keys(s.state.cards).length).toBe(3);
    expect(limitsOf(s.state)).toEqual({ maxCardsPerRoom: 2, maxColumnsPerBoard: 20 });
  });

  it("a non-default card limit survives an unreadable envelope on the stream", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    fake.mocks.getRoom.mockResolvedValue(limitedRoom);
    await pushEvent(key, fake.events, payload("room.created", MEMBER, createdRoom), { seq: 1 });

    const s = await openWith(keyBytes, fake);
    expect(limitsOf(s.state).maxCardsPerRoom).toBe(2);
    const otherKey = await importKey(newKey());
    await s.receive(await remoteEnv(otherKey, 2, unreadableColumn()));
    expect(s.unreadable).toBe(1);
    expect(s.lastSeq).toBe(2); // the unreadable envelope still moved lastSeq forward
    expect(limitsOf(s.state)).toEqual({ maxCardsPerRoom: 2, maxColumnsPerBoard: 20 });
    for (let i = 1; i <= 3; i++) await s.receive(await remoteEnv(key, 2 + i, cardEvent(i)));
    expect(s.lastSeq).toBe(5);
    expect(Object.keys(s.state.cards).length).toBe(3);
    expect(limitsOf(s.state)).toEqual({ maxCardsPerRoom: 2, maxColumnsPerBoard: 20 });
  });
});

// --- P2-FIX-03a: one serial apply chain, confirm by seq, sync recovery ---

// flushMicrotasks lets chained promise work run while fake timers are installed.
async function flushMicrotasks(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// openStreamWithCard opens a session with a fake stream on a room that already has one column and
// one card (seqs 1 and 2), so a catch-up or reload has a board to keep.
async function openStreamWithCard(keyBytes: Uint8Array, fake: ReturnType<typeof fakeApi>) {
  const key = await importKey(keyBytes);
  await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: COL, title: "Todo", done: false }] }), { seq: 1 });
  await pushEvent(key, fake.events, payload("card.created", MEMBER, { cardId: CARD, columnId: COL, title: "First", after: null }), { seq: 2 });
  const opened = await openWithStream(keyBytes, fake);
  return { ...opened, key };
}

describe("RoomSession serial apply and sync recovery (P2-FIX-03a)", () => {
  it("concurrent receives apply in seq order without a catch-up", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    fake.mocks.getEvents.mockClear();
    const wrongKey = await importKey(newKey());
    const bad3: Envelope = {
      seq: 3,
      id: newId(16),
      actor: "link:edit",
      ts: 103,
      blob: await encryptPayload(wrongKey, ROOM, payload("card.updated", MEMBER, { cardId: CARD, title: "x" })),
    };
    const good4 = await remoteEnv(key, 4, payload("card.updated", MEMBER, { cardId: CARD, title: "Latest" }));
    // Started together, applied in one chain: seq 4 never sees a gap, so no catch-up runs.
    await Promise.all([s.receive(bad3), s.receive(good4)]);
    expect(s.lastSeq).toBe(4);
    expect(s.unreadable).toBe(1);
    expect(fake.mocks.getEvents).not.toHaveBeenCalled();
    expect(s.state.cards[CARD]?.title).toBe("Latest");
  });

  it("a pending item covered by a reload is confirmed", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    const res = await s.send("card.updated", { cardId: CARD, title: "Mine" });
    expect(res.ok).toBe(true);
    await s.flush(); // the server stored it at seq 3; the stream stays silent
    expect(s.pendingCount).toBe(1);
    expect(fake.events[fake.events.length - 1]?.seq).toBe(3);
    // A compaction gap on the next receive: the reload's snapshot covers our own event.
    fake.setSnapshot(await sealSnapshot(keyBytes, 3, { raw: serializeState(s.state) }));
    fake.events.length = 0;
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "after" }), { seq: 16, actor: "link:owner" });
    await s.receive(await remoteEnv(key, 16, payload("room.renamed", MEMBER, { name: "after" })));
    expect(s.pendingCount).toBe(0);
    expect(s.state).toEqual(s.confirmedState);
    expect(s.state.cards[CARD]?.title).toBe("Mine");
    expect(s.state.name).toBe("after");
  });

  it("a pending item fetched by load is confirmed", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    await s.send("card.updated", { cardId: CARD, title: "Mine" });
    await s.flush();
    expect(s.pendingCount).toBe(1);
    await s.load(); // picks up our own stored event at seq 3
    expect(s.pendingCount).toBe(0);
    expect(s.state).toEqual(s.confirmedState);
    expect(s.state.cards[CARD]?.title).toBe("Mine");
  });

  it("a failed reload keeps the board, shows a sync error, and a retry clears it", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    await s.start();
    // A usable snapshot of the current board, so the retry can succeed.
    fake.setSnapshot(await sealSnapshot(keyBytes, 2, { raw: serializeState(s.confirmedState) }));
    fake.events.length = 0;
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "after" }), { seq: 16, actor: "link:owner" });
    fake.mocks.getSnapshot.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
    streams[0]!.onEvent(await remoteEnv(key, 16, payload("room.renamed", MEMBER, { name: "after" })));
    await waitUntil(() => s.syncError !== null, "a sync error");
    expect(s.state.name).toBe("T"); // the old board stays, not an empty one
    expect(s.state.cards[CARD]?.title).toBe("First");
    expect(s.syncError).toBe("network");
    expect(events.filter((e) => e.kind === "sync").length).toBe(1);
    await s.retrySync();
    expect(s.syncError).toBeNull();
    expect(s.lastSeq).toBe(16);
    expect(s.state.name).toBe("after");
    s.stop();
  });

  it("a failed catch-up from the stream sets syncError and retries by itself", async () => {
    // Fake clock for the backoff timer; the retry decrypts, and WebCrypto is off-thread (see
    // CONVENTIONS §Gotchas), so waitUntil polls for its end on the real clock (P2-FIX-26).
    vi.useFakeTimers();
    try {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
      const events: SessionEvent[] = [];
      s.subscribe((e) => events.push(e));
      await s.start();
      // Missed events 3 and 4 sit on the server; the stream announces 4, so a gap is caught up.
      await pushEvent(key, fake.events, payload("column.created", MEMBER, { columnId: "BBBBBBBBBBB", title: "Done", after: COL }), { seq: 3 });
      await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r4" }), { seq: 4, actor: "link:owner" });
      fake.mocks.getEvents.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
      streams[0]!.onEvent(await remoteEnv(key, 4, payload("room.renamed", MEMBER, { name: "r4" })));
      await waitUntil(() => s.syncError === "network", "the network error");
      expect(events.filter((e) => e.kind === "sync").length).toBe(1);
      // The first backoff is 1000–1250 ms; nobody calls retrySync, the timer does.
      await vi.advanceTimersByTimeAsync(1250);
      await waitUntil(() => s.syncError === null, "the cleared sync error");
      expect(s.lastSeq).toBe(4);
      expect(s.state.name).toBe("r4");
      expect(s.state.columns.map((c) => c.title)).toEqual(["Todo", "Done"]);
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a room that ends among many events tells first what came (P3-FIX-13)", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(keyBytes, fake);
    const key = await importKey(keyBytes);
    await s.start();
    const order: string[] = [];
    s.subscribe((e) => {
      if (e.kind === "state" || e.kind === "fatal") order.push(e.kind);
    });
    const at = s.lastSeq;
    // The second one has a gap before it, so it is still on its way when the link stops working.
    const [next, later] = await Promise.all([1, 3].map((n) => remoteEnv(key, at + n, payload("room.renamed", MEMBER, { name: `r${n}` }))));
    fake.mocks.getEvents.mockReturnValueOnce(new Promise(() => {}));
    streams[0]!.onEvent(next!);
    streams[0]!.onEvent(later!);
    await waitUntil(() => s.lastSeq === at + 1, "the first event");
    expect(order).toEqual([]);
    streams[0]!.onFatal("unauthorized");
    expect(order).toEqual(["state", "fatal"]);
  });

  it("401 during a catch-up is fatal and schedules no retry", async () => {
    vi.useFakeTimers();
    try {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s, streams } = await openWithStream(keyBytes, fake);
      const key = await importKey(keyBytes);
      const events: SessionEvent[] = [];
      s.subscribe((e) => events.push(e));
      await s.start();
      await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "r4" }), { seq: 4, actor: "link:owner" });
      fake.mocks.getEvents.mockRejectedValueOnce(new ApiError(401, "unauthorized", "x"));
      streams[0]!.onEvent(await remoteEnv(key, 4, payload("room.renamed", MEMBER, { name: "r4" })));
      await flushMicrotasks();
      expect(events.filter((e) => e.kind === "fatal")).toEqual([{ kind: "fatal", code: "unauthorized" }]);
      expect(s.syncError).toBeNull();
      const calls = fake.mocks.getEvents.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.mocks.getEvents.mock.calls.length).toBe(calls); // no retry was scheduled
    } finally {
      vi.useRealTimers();
    }
  });

  it("a change that waits in the backoff is sent as soon as the stream is online again", async () => {
    vi.useFakeTimers();
    try {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s, streams } = await openStreamWithCard(keyBytes, fake);
      await s.start();
      fake.mocks.postEvent.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
      await s.send("card.updated", { cardId: CARD, title: "Kept" });
      const posts = (): number => fake.mocks.postEvent.mock.calls.length;
      await waitUntil(() => posts() === 1, "the first post");
      await flushMicrotasks();
      expect(s.unsentCount).toBe(1);
      streams[0]!.onStatus("offline");
      expect(posts()).toBe(1);
      streams[0]!.onStatus("online"); // no timer runs in between
      await flushMicrotasks();
      expect(posts()).toBe(2);
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["bad_response", false],
    ["room_not_found", true],
  ])("a 404 with code %s during a catch-up: fatal %s", async (code, fatal) => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams } = await openWithStream(keyBytes, fake);
    const key = await importKey(keyBytes);
    const fatals: string[] = [];
    s.subscribe((e) => {
      if (e.kind === "fatal") fatals.push(e.code);
    });
    await s.start();
    fake.mocks.getEvents.mockRejectedValueOnce(new ApiError(404, code, "x"));
    streams[0]!.onEvent(await remoteEnv(key, 4, payload("room.renamed", MEMBER, { name: "r4" })));
    await waitUntil(() => fatals.length > 0 || s.syncError !== null, "the end of the catch-up");
    expect(fatals).toEqual(fatal ? ["room_not_found"] : []);
    expect(s.syncError).toBe(fatal ? null : "bad_response"); // retried with backoff
    s.stop();
  });

  it("after a permanent failure send refuses with its code and queues nothing", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams } = await openStreamWithCard(keyBytes, fake);
    await s.start();
    expect(s.fatalCode).toBeNull();
    streams[0]!.onFatal("unauthorized");
    expect(s.fatalCode).toBe("unauthorized");
    const res = await s.send("card.updated", { cardId: CARD, title: "Lost?" });
    expect(res).toEqual({ ok: false, code: "unauthorized", message: "This link is not valid for this room." });
    expect(s.pendingCount).toBe(0);
    expect(s.state.cards[CARD]?.title).toBe("First");
  });

  it("a session that was closed refuses a send too", async () => {
    const fake = fakeApi("edit");
    const { s } = await openStreamWithCard(newKey(), fake);
    s.stop();
    expect(await s.send("card.updated", { cardId: CARD, title: "x" })).toMatchObject({ ok: false, code: "closed" });
    expect(s.pendingCount).toBe(0);
  });

  it("an undecryptable event below lastSeq changes nothing", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    const before = s.state;
    const wrongKey = await importKey(newKey());
    const stale: Envelope = {
      seq: 2,
      id: newId(16),
      actor: "link:edit",
      ts: 102,
      blob: await encryptPayload(wrongKey, ROOM, payload("card.updated", MEMBER, { cardId: CARD, title: "x" })),
    };
    await s.receive(stale);
    expect(s.lastSeq).toBe(2);
    expect(s.unreadable).toBe(0);
    expect(s.state).toBe(before);
    expect(s.syncError).toBeNull();
  });

  it("keeps a rate-limited save pending and emits the countdown until it retries", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeApi("edit");
      const { s } = await openRoomWithCard(newKey(), fake);
      fake.mocks.postEvent.mockRejectedValueOnce(new ApiError(429, "rate_limited", "wait", 3));
      const notices: (string | null)[] = [];
      s.subscribe((e) => {
        if (e.kind === "sync") notices.push(s.rateLimitMessage);
      });
      await s.send("card.updated", { cardId: CARD, title: "Mine" });
      await vi.advanceTimersByTimeAsync(0);
      expect(notices[0]).toBe("Too many changes at once. Saving again in 3 s.");
      expect(s.unsentCount).toBe(1);
      s.retryPending();
      await vi.advanceTimersByTimeAsync(2999);
      expect(fake.mocks.postEvent).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.mocks.postEvent).toHaveBeenCalledTimes(2);
      expect(s.unsentCount).toBe(0);
      expect(notices.at(-1)).toBeNull();
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retryPending posts a queued event at once", async () => {
    // Fake clock: the backoff timer never fires here, so the second post can only come from
    // retryPending, however slow the machine is (P2-FIX-26).
    vi.useFakeTimers();
    try {
      const keyBytes = newKey();
      const fake = fakeApi("edit");
      const { s } = await openRoomWithCard(keyBytes, fake);
      let calls = 0;
      fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
        calls += 1;
        fake.posted.push(body);
        if (calls === 1) throw new ApiError(0, "network", "network request failed");
        const seq = fake.events.length + 1;
        fake.events.push({ seq, id: body.id, actor: "link:edit", ts: seq, blob: body.blob });
        return { seq, ts: seq, existed: false };
      });
      const res = await s.send("card.updated", { cardId: CARD, title: "Mine" });
      expect(res.ok).toBe(true);
      await waitUntil(() => fake.posted.length === 1 && s.unsentCount === 1, "the first failed post");
      s.retryPending(); // the backoff wait is at least 1000 ms: this has to beat it
      await waitUntil(() => fake.posted.length === 2, "the second post");
      expect(s.unsentCount).toBe(0);
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unsentCount counts unsent items only", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    let calls = 0;
    fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
      calls += 1;
      fake.posted.push(body);
      if (calls === 1) {
        const seq = fake.events.length + 1;
        fake.events.push({ seq, id: body.id, actor: "link:edit", ts: seq, blob: body.blob });
        return { seq, ts: seq, existed: false };
      }
      return new Promise<{ seq: number; ts: number; existed: boolean }>(() => {});
    });
    await s.send("card.updated", { cardId: CARD, title: "one" });
    await s.send("card.updated", { cardId: CARD, title: "two" });
    await waitUntil(() => s.pendingCount === 2 && s.unsentCount === 1, "two pending, one unsent");
    expect(s.unsentCount).toBe(1); // the first has a server answer, the second is in flight
    s.stop();
  });
});

// pushFutureEvent stores an event this app cannot understand: its payload decrypts, but its type
// is unknown or its v is not 1. encryptPayload refuses such a payload, so it is sealed here.
async function pushFutureEvent(
  key: CryptoKey,
  events: Envelope[],
  opts: { v?: number; type?: string } = {},
): Promise<void> {
  const body = { v: opts.v ?? 1, type: opts.type ?? "card.invented", by: MEMBER, at: 1000, data: {} };
  const blob = await seal(key, ROOM, "event", new TextEncoder().encode(JSON.stringify(body)));
  events.push({ seq: events.length + 1, id: newId(16), actor: "link:edit", ts: 50, blob });
}

// roomInfoDone waits until n GET room info requests (the open, then each format check) have
// finished, resolved or rejected: the format check's outcome is set in the same step (P2-FIX-26).
function roomInfoDone(fake: ReturnType<typeof fakeApi>, n: number): Promise<void> {
  return waitUntil(() => fake.mocks.getRoom.mock.settledResults.length >= n, `${n} room info answers`);
}

describe("RoomSession format version (P2-FIX-09b)", () => {
  it("an unknown event from a newer server marks the page outdated once and stops snapshots", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    const s = await openWith(keyBytes, fake);
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    fake.setServerFormat(2);

    await pushFutureEvent(key, fake.events); // seq 4
    await s.load();
    await waitUntil(() => s.outdated, "the outdated mark");
    expect(s.outdated).toBe(true);
    expect(events.filter((e) => e.kind === "outdated").length).toBe(1);
    expect(s.unreadable).toBe(1); // the counter still works

    // A second unknown event does not announce again.
    await pushFutureEvent(key, fake.events);
    await s.load();
    await roomInfoDone(fake, 3); // its format check answered
    expect(events.filter((e) => e.kind === "outdated").length).toBe(1);

    // More than the write threshold ahead, but this page writes no snapshot any more.
    await pushN(key, fake.events, 500, 6);
    await s.load();
    await settleMs(50);
    expect(fake.putSnapshotCalls.length).toBe(0);
    expect(s.pendingSnapshot).toBeNull();
  });

  it("the same unknown event from an equal server is junk: snapshots resume", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    const s = await openWith(keyBytes, fake);
    fake.setServerFormat(1);

    await pushFutureEvent(key, fake.events);
    await s.load();
    await roomInfoDone(fake, 2); // the format check (GET room info) answered
    expect(s.outdated).toBe(false);

    await pushN(key, fake.events, 500, 5);
    await s.load();
    await s.pendingSnapshot;
    expect(fake.putSnapshotCalls.length).toBe(1);
    expect(fake.putSnapshotCalls[0]?.formatVersion).toBe(1);
  });

  it("a failed format check keeps snapshots stopped, and a later unknown event checks again", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    const s = await openWith(keyBytes, fake); // getRoom call 1
    fake.setServerFormat(1);
    fake.mocks.getRoom.mockRejectedValueOnce(new ApiError(0, "network", "offline")); // call 2 fails

    await pushFutureEvent(key, fake.events);
    await s.load();
    await roomInfoDone(fake, 2); // the failed format check
    await pushN(key, fake.events, 500, 5);
    await s.load();
    await settleMs(50);
    expect(fake.putSnapshotCalls.length).toBe(0); // still no format answer
    expect(s.outdated).toBe(false);

    // The next unknown event checks again and succeeds, so snapshots resume.
    await pushFutureEvent(key, fake.events);
    await s.load();
    await roomInfoDone(fake, 3);
    await pushN(key, fake.events, 500, 506);
    await s.load();
    await s.pendingSnapshot;
    expect(fake.mocks.getRoom.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fake.putSnapshotCalls.length).toBeGreaterThanOrEqual(1);
    expect(fake.putSnapshotCalls[0]?.formatVersion).toBe(1);
    expect(s.outdated).toBe(false);
  });

  it("an event that does not decrypt never stops snapshots", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: "x" }), {
      seq: 4,
      wrongKey: true,
      actor: "link:owner",
    });
    await pushN(key, fake.events, 500, 5);
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot;
    expect(s.unreadable).toBe(1);
    expect(s.outdated).toBe(false);
    expect(fake.putSnapshotCalls.length).toBe(1);
  });

  it("a 409 outdated_client marks the page outdated and stops further writes", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 500);
    fake.setPutSnapshotImpl(async () => {
      throw new ApiError(409, "outdated_client", "This page is out of date. Reload to continue.");
    });
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot;
    expect(s.outdated).toBe(true);

    await pushN(key, fake.events, 500, 501);
    await s.load();
    await settleMs(50);
    expect(fake.putSnapshotCalls.length).toBe(1); // the refused write is not retried
  });

  it("a 409 conflict still just gives up on that one write", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 500);
    fake.setPutSnapshotImpl(async () => {
      throw new ApiError(409, "conflict", "snapshot is older than the stored one or ahead of the log");
    });
    const s = await openWith(keyBytes, fake);
    await s.pendingSnapshot;
    expect(s.outdated).toBe(false);
    await s.load();
    await settleMs(50);
    expect(fake.putSnapshotCalls.length).toBe(1);
  });

  it("an unreadable newest snapshot is replaced by the one behind it", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    // A state of this room with lastSeq 2, for the older snapshot (the §6.3 rules accept it).
    const probe = fakeApi("edit");
    await pushN(key, probe.events, 2);
    const at2 = (await openWith(keyBytes, probe)).confirmedState;
    const older = await sealSnapshot(keyBytes, 2, { raw: serializeState(at2) });

    const fake = fakeApi("edit");
    await pushN(key, fake.events, 4);
    const broken = await sealSnapshot(keyBytes, 4, { wrongKey: true, raw: "anything" });
    fake.addSnapshot({ upToSeq: 2, blob: older.blob });
    fake.addSnapshot({ upToSeq: 4, blob: broken.blob });

    const s = await openWith(keyBytes, fake);
    expect(fake.mocks.getSnapshot.mock.calls.length).toBe(2);
    expect(fake.mocks.getSnapshot.mock.calls[1]).toEqual([ROOM, 4]); // the one behind it
    expect(s.lastSeq).toBe(4);
    expect(s.historyGapFrom).toBeNull();
    expect(fake.mocks.getEvents.mock.calls[0]?.[1]).toBe(1); // from the last event of the usable snapshot on
  });

  it("with both snapshots unreadable the board loads from the events", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 4);
    const broken1 = await sealSnapshot(keyBytes, 4, { wrongKey: true, raw: "anything" });
    const broken2 = await sealSnapshot(keyBytes, 2, { wrongKey: true, raw: "anything" });
    fake.addSnapshot({ upToSeq: 2, blob: broken2.blob });
    fake.addSnapshot({ upToSeq: 4, blob: broken1.blob });

    const s = await openWith(keyBytes, fake);
    expect(fake.mocks.getSnapshot.mock.calls.length).toBe(2);
    expect(fake.mocks.getEvents.mock.calls[0]?.[1]).toBe(0); // from the first event
    expect(s.lastSeq).toBe(4);
  });

  it("a snapshot written by a newer format is not applied and marks the page outdated", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const probe = fakeApi("edit");
    await pushN(key, probe.events, 3);
    const base = (await openWith(keyBytes, probe)).confirmedState;
    const renamed = { ...base, name: "from snapshot" };
    const future = await sealSnapshot(keyBytes, 3, { raw: serializeState(renamed) });

    const fake = fakeApi("edit");
    await pushN(key, fake.events, 3);
    fake.addSnapshot({ upToSeq: 3, blob: future.blob, formatVersion: 2 });

    const s = await openWith(keyBytes, fake);
    expect(s.outdated).toBe(true);
    expect(s.state.name).toBe("r"); // the events, not the snapshot
    expect(fake.mocks.getSnapshot.mock.calls.length).toBe(1); // no older one is tried
  });

  it("a newer server format at open marks the page outdated at once and writes nothing", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, 500);
    fake.setServerFormat(2);
    const s = await openWith(keyBytes, fake);
    expect(s.outdated).toBe(true);
    await settleMs(50);
    expect(s.pendingSnapshot).toBeNull();
    expect(fake.putSnapshotCalls.length).toBe(0);
  });
});

// --- flush (P2-REVIEW): the room creator waits for the queue, and the wait must leave no timer ---

describe("RoomSession.flush", () => {
  it("resolves true and clears its 15 s timeout once the queue drained", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s } = await openRoomWithCard(keyBytes, fake);
    vi.useFakeTimers();
    try {
      expect(vi.getTimerCount()).toBe(0);
      // The queue is empty, so drained() resolves at once; the timeout timer must not stay armed.
      expect(await s.flush()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      s.stop();
    }
  });
});

describe("RoomSession event details (P2-FIX-25)", () => {
  it("load records what an event says beyond its entry; an event that needs nothing has none", async () => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: COL, title: "Todo", done: false }] }), { seq: 1 });
    await pushEvent(key, fake.events, payload("card.created", MEMBER, { cardId: CARD, columnId: COL, title: "First", after: null }), { seq: 2 });
    await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "Second", dueDate: null }), { seq: 3 });
    const s = await openWith(keyBytes, fake);
    expect(s.entryDetail(3)).toEqual({ fields: ["title", "dueDate"] });
    expect(s.entryDetail(2)).toBeUndefined();
    expect(s.entryDetail(99)).toBeUndefined();
  });

  it("a live event and a pending own event get their detail too", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, key } = await openRoomWithCard(keyBytes, fake);
    await s.receive(await remoteEnv(key, 3, payload("column.updated", MEMBER, { columnId: COL, limit: 2 })));
    expect(s.entryDetail(3)).toEqual({ limit: 2 });

    fake.mocks.postEvent.mockImplementation(async (_r: string, body: { id: string; blob: string }) => {
      fake.posted.push(body);
      return new Promise(() => {}); // never confirmed: the event stays pending
    });
    const res = await s.send("card.updated", { cardId: CARD, description: "Steps" });
    expect(res.ok).toBe(true);
    expect(s.pendingCount).toBe(1);
    expect(s.entryDetail(4)).toEqual({ fields: ["description"] }); // pending seq = lastSeq + 1
  });

  it("an event covered by the snapshot the board loaded from has no detail; later ones do", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s: s1, key } = await openRoomWithCard(keyBytes, fake);
    await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, title: "Second" }), { seq: 3 });
    await s1.load();
    expect(s1.entryDetail(3)).toEqual({ fields: ["title"] });
    fake.setSnapshot(await sealSnapshot(keyBytes, 3, { raw: serializeState(s1.state) }));
    await pushEvent(key, fake.events, payload("card.updated", MEMBER, { cardId: CARD, priority: "high" }), { seq: 4 });
    const s2 = await openWith(keyBytes, fake);
    expect(s2.state.lastSeq).toBe(4);
    expect(s2.entryDetail(3)).toBeUndefined();
    expect(s2.entryDetail(4)).toEqual({ fields: ["priority"] });
  });
});

describe("P2-FIX-36 — agents whose API token was revoked", () => {
  const GONE = "tok_BBBBBBBBBBB";
  const ACTIVE = "tok_CCCCCCCCCCC";
  const token = (tokenId: string) => ({ tokenId, kind: "local", rights: "edit", nameBlob: "x", createdAt: 1, lastUsedAt: null });

  // roomWithAgents opens a room with two agent members; listTokens answers with `active`.
  async function roomWithAgents(role: RoomInfo["role"], active: string[]) {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi(role);
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }));
    await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: MEMBER, name: "Ana", kind: "human" }));
    await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: GONE, name: "Claude local", kind: "agent" }));
    await pushEvent(key, fake.events, payload("member.joined", MEMBER, { memberId: ACTIVE, name: "Claude web", kind: "agent" }));
    const listTokens = vi.fn(async () => active.map(token));
    (fake.api as unknown as { listTokens: typeof listTokens }).listTokens = listTokens;
    const s = await openWith(keyBytes, fake);
    expect(Object.keys(s.state.members).sort()).toEqual([MEMBER, GONE, ACTIVE].sort());
    return { s, key, fake, listTokens };
  }

  it("marks the agent whose token is not in the list and tells the subscribers once", async () => {
    const { s, listTokens } = await roomWithAgents("edit", ["CCCCCCCCCCC"]);
    const seen: string[] = [];
    s.subscribe((e) => seen.push(e.kind));
    expect(s.isRevoked(GONE)).toBe(false); // nothing is known before the first check
    await s.checkTokens();
    expect(listTokens).toHaveBeenCalledTimes(1);
    expect(listTokens).toHaveBeenCalledWith(ROOM);
    expect(s.isRevoked(GONE)).toBe(true);
    expect(s.isRevoked(ACTIVE)).toBe(false);
    expect(s.isRevoked(MEMBER)).toBe(false);
    expect(seen).toEqual(["state"]);
    // Nothing new the second time: no second event.
    await s.checkTokens();
    expect(seen).toEqual(["state"]);
  });

  it("a revoke of this page marks the agent at once, whatever a check that is on its way answers (P5-FIX-06)", async () => {
    const { s, listTokens } = await roomWithAgents("edit", ["CCCCCCCCCCC"]);
    let answer = (): void => {};
    listTokens.mockImplementationOnce(() => new Promise((done) => (answer = () => done(["BBBBBBBBBBB", "CCCCCCCCCCC"].map(token)))));
    const seen: string[] = [];
    s.subscribe((e) => seen.push(e.kind));
    const check = s.checkTokens();
    s.tokenRevoked(GONE.slice(4));
    s.tokenRevoked("DDDDDDDDDDD"); // its agent never joined the board
    expect(seen).toEqual(["state", "state"]);
    await vi.waitFor(() => expect(listTokens).toHaveBeenCalledTimes(1));
    answer();
    await check;
    expect([GONE, "tok_DDDDDDDDDDD", ACTIVE].map(s.isRevoked)).toEqual([true, true, false]);
  });

  it("knows the token of an agent, and tells it once (P3-FIX-10)", async () => {
    const { s } = await roomWithAgents("edit", ["BBBBBBBBBBB", "CCCCCCCCCCC"]);
    const seen: string[] = [];
    s.subscribe((e) => seen.push(e.kind));
    expect(s.tokenOf.get(ACTIVE)).toBeUndefined();
    await s.checkTokens();
    await s.checkTokens();
    expect(s.tokenOf.get(ACTIVE)).toMatchObject({ kind: "local", createdAt: 1 });
    expect(s.tokenOf.has(MEMBER)).toBe(false);
    expect(seen).toEqual(["state"]);
  });

  it("asks nothing once every agent is known to be revoked, and nothing in a room without agents", async () => {
    const { s, listTokens } = await roomWithAgents("owner", []);
    await s.checkTokens();
    expect(s.isRevoked(GONE)).toBe(true);
    expect(s.isRevoked(ACTIVE)).toBe(true);
    await s.checkTokens();
    expect(listTokens).toHaveBeenCalledTimes(1);

    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "Test room", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }));
    const none = vi.fn(async () => []);
    (fake.api as unknown as { listTokens: typeof none }).listTokens = none;
    const plain = await openWith(keyBytes, fake);
    await plain.checkTokens();
    expect(none).not.toHaveBeenCalled();
  });

  it("a view link never asks: the server gives the list to edit and owner links only", async () => {
    const { s, listTokens } = await roomWithAgents("view", []);
    await s.checkTokens();
    expect(listTokens).not.toHaveBeenCalled();
    expect(s.isRevoked(GONE)).toBe(false);
  });

  it("a failed request marks nobody, tells nobody, and the next check asks again", async () => {
    const { s, listTokens } = await roomWithAgents("edit", []);
    const seen: string[] = [];
    s.subscribe((e) => seen.push(e.kind));
    listTokens.mockRejectedValueOnce(new ApiError(0, "network", "offline"));
    await s.checkTokens();
    expect(s.isRevoked(GONE)).toBe(false);
    expect(seen).toEqual([]);
    await s.checkTokens();
    expect(listTokens).toHaveBeenCalledTimes(2);
    expect(s.isRevoked(GONE)).toBe(true);
  });

  it("an agent that joins while the list is on its way is not taken for revoked", async () => {
    const { s, key, listTokens } = await roomWithAgents("edit", []);
    let answer: (tokens: ReturnType<typeof token>[]) => void = () => {};
    listTokens.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const first = s.checkTokens();
    const second = s.checkTokens(); // overlaps: the same request
    await flushMicrotasks();
    expect(listTokens).toHaveBeenCalledTimes(1);
    // A new token's agent joins now. The list that is on its way was made before its token.
    const NEW = "tok_DDDDDDDDDDD";
    await s.receive(await remoteEnv(key, 5, payload("member.joined", MEMBER, { memberId: NEW, name: "Codex", kind: "agent" })));
    answer([token("CCCCCCCCCCC")]);
    await Promise.all([first, second]);
    expect(s.isRevoked(GONE)).toBe(true);
    expect(s.isRevoked(ACTIVE)).toBe(false);
    expect(s.isRevoked(NEW)).toBe(false);
  });

  it("a room message checks the tokens; one comes each time the stream opens", async () => {
    const { s, listTokens } = await roomWithAgents("edit", ["BBBBBBBBBBB", "CCCCCCCCCCC"]);
    s.handleRoom({ expiresAt: 1, inactivityDays: 30, webConnectorActive: false, webConnectorSince: null } as never);
    await flushMicrotasks();
    expect(listTokens).toHaveBeenCalledTimes(1);
    listTokens.mockResolvedValue([token("CCCCCCCCCCC")]);
    s.handleRoom({ expiresAt: 1, inactivityDays: 30, webConnectorActive: false, webConnectorSince: null } as never);
    await flushMicrotasks();
    expect(s.isRevoked(GONE)).toBe(true);
    s.stop();
    await s.checkTokens(); // a stopped session asks nothing
    expect(listTokens).toHaveBeenCalledTimes(2);
  });
});

describe("the timer of the room (P4-02)", () => {
  const T0 = 1_800_000_000_000; // the server's clock when the room is opened
  const DAY = 86_400_000;

  // roomAt opens a room with n stored events on a device whose clock is off by skew. The answer to GET is made as the
  // server makes it: the request itself was activity at T0.
  async function roomAt(n: number, o: { days?: number; skew?: number } = {}) {
    const { days = 30, skew = 0 } = o;
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("owner");
    const info = (at: number, d: number, seq: number): RoomInfo =>
      ({ ...roomInfo("owner"), lastActivityAt: at, inactivityDays: d, expiresAt: at + (seq <= 2 ? DAY : d * DAY) });
    fake.mocks.getRoom.mockImplementation(async () => info(T0, days, n));
    const add = async (ts: number): Promise<Envelope> => {
      await pushEvent(key, fake.events, payload("room.renamed", MEMBER, { name: `Name ${fake.events.length}` }));
      const env = fake.events[fake.events.length - 1]!;
      env.ts = ts;
      return env;
    };
    await pushEvent(key, fake.events, payload("room.created", MEMBER, { name: "T", columns: [{ columnId: "AAAAAAAAAAA", title: "Todo", done: false }] }));
    while (fake.events.length < n) await add(T0 - 20 * DAY);
    const clock = { ms: T0 + skew };
    const patchRoom = vi.fn(async (_id: string, d: number) => info(clock.ms - skew, d, fake.events.length));
    Object.assign(fake.api, { patchRoom });
    const s = await RoomSession.open(makeLink(keyBytes, newSecret()), { api: fake.api, now: () => clock.ms });
    const left = (): number => (s.expiresAt - s.serverNow()) / DAY;
    return { s, fake, clock, add, left, patchRoom, info };
  }
  const room = (expiresAt: number, inactivityDays: number) =>
    ({ expiresAt, inactivityDays, webConnectorActive: false, webConnectorSince: null });

  it("counts from the visit, then from the time of the newest change, whoever made it", async () => {
    const { s, clock, add, left } = await roomAt(3);
    expect(left()).toBe(30);
    clock.ms += 25 * DAY;
    expect(left()).toBe(5);
    await s.receive(await add(T0 + 24 * DAY));
    expect(s.expiresAt).toBe(T0 + 54 * DAY);
    expect(left()).toBe(29);
  });

  it.each([-400 * DAY, 400 * DAY])("a device clock that is wrong by %d ms changes nothing", async (skew) => {
    const { clock, left, s } = await roomAt(3, { skew });
    expect(left()).toBe(30);
    clock.ms += 10 * DAY;
    expect(left()).toBe(20);
    expect(s.expiresAt).toBe(T0 + 30 * DAY);
  });

  it("a change the server stored a moment later than this page counts never shows more than the limit", async () => {
    const { s, add, left } = await roomAt(3);
    await s.receive(await add(T0 + 40)); // the answer to GET came with a delay
    expect(left()).toBe(30);
    s.handleRoom(room(T0 + 90 + 7 * DAY, 7));
    expect(left()).toBe(7); // not 8 days after rounding up
  });

  it("a shorter limit from a room message counts at once, and later changes count with it", async () => {
    const { s, clock, add, left } = await roomAt(3, { days: 90 });
    await s.receive(await add(T0 + DAY));
    clock.ms += 2 * DAY;
    s.handleRoom(room(T0 + 2 * DAY + 7 * DAY, 7));
    expect(left()).toBe(7);
    clock.ms += 3 * DAY;
    await s.receive(await add(T0 + 5 * DAY));
    expect(left()).toBe(7);
  });

  it("an unused room keeps the server's short time until the first change after the setup", async () => {
    const { s, add, left } = await roomAt(2);
    expect(s.isUnused).toBe(true);
    expect(left()).toBe(1); // not the 30 days of its limit
    await s.receive(await add(T0));
    expect(s.isUnused).toBe(false);
    expect(left()).toBe(30);
  });

  it("keepFor sends the limit, takes the answer and tells the subscribers; a refusal changes nothing", async () => {
    const { s, clock, left, patchRoom } = await roomAt(3);
    const kinds: string[] = [];
    s.subscribe((e) => kinds.push(e.kind));
    clock.ms += 25 * DAY;
    await s.keepFor(180);
    expect(patchRoom).toHaveBeenCalledWith(ROOM, 180);
    expect(s.info.inactivityDays).toBe(180);
    expect(left()).toBe(180);
    expect(kinds).toEqual(["room"]);
    patchRoom.mockRejectedValueOnce(new ApiError(403, "forbidden", ""));
    await expect(s.keepFor(7)).rejects.toMatchObject({ code: "forbidden" });
    expect(left()).toBe(180);
    expect(kinds).toEqual(["room"]);
  });

  it.each([
    ["keepFor", 3],
    ["keepFor", 2], // an unused room: the time does not depend on the limit
    ["refreshInfo", 3],
  ] as const)("a slow answer to %s with %d events leaves what a newer room message said", async (request, n) => {
    const { s, fake, clock, patchRoom, info } = await roomAt(n);
    const end = (at: number, days: number): number => at + (n <= 2 ? 1 : days) * DAY;
    clock.ms += 2 * DAY;
    let answer!: (i: RoomInfo) => void;
    const slow = new Promise<RoomInfo>((resolve) => (answer = resolve));
    patchRoom.mockReturnValueOnce(slow);
    fake.mocks.getRoom.mockReturnValueOnce(slow);
    const sent = request === "keepFor" ? s.keepFor(180) : s.refreshInfo();
    // Another page of the owner chose 7 days after the server had answered this one.
    s.handleRoom({ ...room(end(clock.ms + 500, 7), 7), webConnectorActive: true, webConnectorSince: 5 });
    answer({ ...info(clock.ms, 180, n), sizeBytes: 4321 });
    await sent;
    expect(s.expiresAt).toBe(end(clock.ms + 500, 7));
    expect(s.info).toMatchObject({ inactivityDays: 7, webConnectorActive: true, webConnectorSince: 5, sizeBytes: 4321 });
  });

  it.each([3, 2])("an answer that is newer than the room message counts, with %d events", async (n) => {
    const { s, clock, patchRoom, info } = await roomAt(n, { days: 7 });
    clock.ms += 2 * DAY;
    let answer!: (i: RoomInfo) => void;
    patchRoom.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const sent = s.keepFor(180);
    // What a stream says that opens meanwhile: the room as it was before the request.
    s.handleRoom(room(T0 + (n <= 2 ? 1 : 7) * DAY, 7));
    answer(info(clock.ms, 180, n));
    await sent;
    expect(s.info.inactivityDays).toBe(180);
    expect(s.expiresAt).toBe(clock.ms + (n <= 2 ? 1 : 180) * DAY);
  });

  it("refreshInfo takes the new room info and says whether it came", async () => {
    const { s, fake, clock, left, info } = await roomAt(3);
    const kinds: string[] = [];
    s.subscribe((e) => kinds.push(e.kind));
    clock.ms += 25 * DAY;
    fake.mocks.getRoom.mockRejectedValueOnce(new Error("offline"));
    expect(await s.refreshInfo()).toBe(false);
    expect(left()).toBe(5);
    fake.mocks.getRoom.mockResolvedValueOnce(info(T0 + 25 * DAY, 90, 3));
    expect(await s.refreshInfo()).toBe(true);
    expect(left()).toBe(90);
    expect(kinds).toEqual(["room"]);
  });
});

describe("a room that is deleted while it is open (P4-04)", () => {
  // overHttp serves the log of a fake over the real client; burn makes every answer 404.
  function overHttp(fake: ReturnType<typeof fakeApi>) {
    let gone = false;
    const requests: string[] = [];
    const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
    const answer = async (method: string, path: string, body: string): Promise<Response> => {
      if (gone) return json(404, { error: { code: "room_not_found", message: "room not found" } });
      if (path === "") return json(200, roomInfo("edit"));
      const page = /^\/events\?after=(\d+)&limit=(\d+)$/.exec(path);
      if (page !== null) return json(200, await fake.mocks.getEvents(ROOM, Number(page[1]), Number(page[2])));
      if (path === "/events") return json(201, await fake.mocks.postEvent(ROOM, JSON.parse(body) as { id: string; blob: string }));
      if (path === "/tokens") return json(200, { tokens: [{ tokenId: "abcdefghijk", kind: "local", rights: "edit", nameBlob: "AQxx", createdAt: 1, lastUsedAt: null }] });
      if (method === "GET") return json(200, { upToSeq: 0, blob: null, formatVersion: 0 });
      return new Response(null, { status: 204 });
    };
    const api = new ApiClient({
      secret: newSecret(),
      fetchFn: (url, init) => {
        const path = String(url).replace(`/api/v1/rooms/${ROOM}`, "");
        requests.push(`${init?.method} ${path}`);
        return answer(init?.method ?? "", path, String(init?.body));
      },
    });
    return { api, requests, burn: () => void (gone = true) };
  }

  const AGENT = "tok_abcdefghijk";
  it.each<[string, number, (s: RoomSession, stream: EventStreamOptions, key: CryptoKey) => unknown]>([
    ["posting an event", 3, (s) => s.send("card.created", { cardId: CARD, columnId: "AAAAAAAAAAA", title: "Typed", after: null })],
    ["presence", 3, (s) => s.setMemberId("CCCCCCCCCCC")],
    ["the list of tokens", 3, (s) => s.checkTokens()],
    ["what a view asks, like Share", 3, (s) => s.api.getRoom(ROOM).catch(() => undefined)],
    // The 500th event is there, so the page writes a snapshot.
    ["a snapshot", 499, async (_, stream, key) => stream.onEvent(await remoteEnv(key, 500, payload("room.renamed", MEMBER, { name: "n" })))],
  ])("%s that gets the 404 ends the session once, and no request follows", async (_, events, act) => {
    const keyBytes = newKey();
    const key = await importKey(keyBytes);
    const fake = fakeApi("edit");
    await pushN(key, fake.events, events - 1);
    await pushEvent(key, fake.events, payload("member.joined", AGENT, { memberId: AGENT, name: "Bot", kind: "agent" }), { actor: "token:abcdefghijk" });
    const http = overHttp(fake);
    const { s, streams } = await openWithStream(keyBytes, { ...fake, api: http.api });
    const told: string[] = [];
    s.subscribe((e) => told.push(e.kind === "fatal" ? e.code : e.kind));
    await s.start();
    await waitUntil(() => http.requests.includes("POST /presence"), "the first presence");
    http.burn();
    http.requests.length = 0;
    await act(s, streams[0]!, key);
    await waitUntil(() => s.fatalCode !== null, "the end");
    expect(s.fatalCode).toBe("room_not_found");
    expect(http.requests).toHaveLength(1);
    s.setMemberId("DDDDDDDDDDD");
    await s.retrySync();
    await s.checkTokens();
    s.retryPending();
    streams[0]!.onEvent(await remoteEnv(key, 900, payload("room.renamed", MEMBER, { name: "late" })));
    await s.load();
    await s.pendingSnapshot;
    expect(http.requests).toHaveLength(1);
    expect(told.filter((x) => x === "room_not_found")).toHaveLength(1);
    expect(told.at(-1)).toBe("room_not_found"); // nothing is told over the page that took the board's place
  });

  it("a change that waits when the room goes stays with the session, for the person to copy", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams } = await openStreamWithCard(keyBytes, fake);
    await s.start();
    fake.mocks.postEvent.mockImplementation(() => new Promise(() => {}));
    await s.send("card.updated", { cardId: CARD, title: "Typed" });
    streams[0]!.onFatal("room_not_found");
    expect(s.unsentChanges.map((c) => c.data.title)).toEqual(["Typed"]);
  });

  it("a snapshot that is being made when the room goes is not sent", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    await pushN(await importKey(keyBytes), fake.events, 500);
    const { s, streams } = await openWithStream(keyBytes, fake);
    void s.start();
    expect(s.pendingSnapshot).not.toBeNull();
    fake.mocks.getEvents.mockClear();
    streams[0]!.onFatal("room_not_found");
    await s.pendingSnapshot;
    expect([fake.mocks.getEvents.mock.calls.length, fake.putSnapshotCalls.length]).toEqual([0, 0]);
  });

  it("an answer that comes after the end tells nothing and asks nothing", async () => {
    const keyBytes = newKey();
    const fake = fakeApi("edit");
    const { s, streams, key } = await openStreamWithCard(keyBytes, fake);
    await s.start();
    const told: string[] = [];
    s.subscribe((e) => told.push(e.kind));
    fake.mocks.getEvents.mockClear();
    const [next, later] = [await remoteEnv(key, 3, payload("card.updated", MEMBER, { cardId: CARD, title: "x" })), await remoteEnv(key, 9, payload("card.updated", MEMBER, { cardId: CARD, title: "y" }))];
    streams[0]!.onEvent(next);
    await Promise.resolve(); // it is being decrypted
    streams[0]!.onFatal("room_not_found");
    await waitUntil(() => s.lastSeq === 3, "the event");
    await s.load();
    streams[0]!.onEvent(later); // a gap: it would read the log
    await s.load();
    expect(s.state.cards[CARD]?.title).toBe("x");
    expect([told, fake.mocks.getEvents.mock.calls.length]).toEqual([["fatal"], 0]);
  });

  it("a page that burns the room hears that it is gone in place of the board, and says itself how it ended", async () => {
    const fake = fakeApi("owner");
    const { s, streams } = await openWithStream(newKey(), fake);
    await s.start();
    const told: string[] = [];
    s.subscribe((e) => told.push(e.kind === "fatal" ? e.code : e.kind));
    const gone = vi.fn();
    s.whenGone = gone;
    streams[0]!.onFatal("room_not_found"); // faster than the answer to the burn
    expect([gone.mock.calls.length, told, s.fatalCode]).toEqual([1, [], null]);
    s.end("burned-by-you");
    expect([told, s.fatalCode, s.whenGone]).toEqual([["burned-by-you"], "burned-by-you", undefined]);
    s.end("room_not_found"); // it ends once
    expect(told).toEqual(["burned-by-you"]);
  });

  it("any other end of the session goes to the board, also while the page burns the room", async () => {
    const fake = fakeApi("owner");
    const { s, streams } = await openWithStream(newKey(), fake);
    await s.start();
    s.whenGone = vi.fn();
    streams[0]!.onFatal("unauthorized");
    expect(s.whenGone).not.toHaveBeenCalled();
    expect(s.fatalCode).toBe("unauthorized");
  });
});
