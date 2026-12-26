// @vitest-environment node
// The move with the real session, the real creator and real encryption, against a small server in memory.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../api/client";
import { importKey } from "../crypto/aead";
import { b64u, fromB64u } from "../crypto/b64u";
import { formatCode, newCode } from "../crypto/code";
import { parseLink } from "../crypto/link";
import { hashSecret, newId } from "../crypto/secrets";
import { changeCode, readCode } from "../device/code";
import { getRoom, listRooms, removeRoom, ROOMS_KEY } from "../device/rooms";
import { decryptEnvelope, encryptPayload } from "../model/codec";
import type { BoardState, Envelope, Payload } from "../model/types";
import { RoomCreator } from "../room/create";
import { DAY_MS } from "../room/timer";
import { waitUntil } from "../testutil/wait";
import type { CreatedRoom } from "../room/create";
import { MoveError, RoomMove } from "./move";
import type { MoveApi, MoveProgress } from "./move";

const ORIGIN = "http://localhost:8080";
const LIMITS = { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20, maxRoomSize: 52428800 };

const UNFINISHED = "Plan (copy not finished)";

type Fault = { status: number; code?: string; message?: string; retryAfter?: number; late?: boolean }; // late: done, but the answer is lost
type Body = { secretHashes: Record<string, string>; events: { id: string; blob: string }[]; inactivityDays: number };
type Room = { hashes: Record<string, string>; events: Envelope[]; days: number; used: number };

const rooms = new Map<string, Room>();
let log: string[] = []; // the requests that change something: "<what> <old or new>"
let sizes: number[] = []; // the length of the body of each batch
let batches: string[][] = []; // the event ids of every batch that arrived, stored or not
let fault: (what: string) => Fault | undefined;
let after: (what: string) => void; // called when a request was answered
let limits: typeof LIMITS;
let extra: Record<string, unknown>; // more of the room info
let oldId: string;
let clock: number; // the time on the server: every request is later than the one before
let waits: number[];
const wait = globalThis.setTimeout;

const json = (status: number, body: unknown, headers = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const refuse = ({ status, code = "internal", message = "", retryAfter }: Fault): Response =>
  json(status, { error: { code, message } }, retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) });

const server = async (url: string, init: RequestInit = {}): Promise<Response> => {
  const { method = "GET" } = init;
  const [, roomId = "", rest = "", query = ""] = /^\/api\/v1\/rooms(?:\/([^/?]+))?([^?]*)(\?.*)?$/.exec(url) ?? [];
  const what = `${method === "GET" ? "read" : roomId === "" ? "create" : method === "POST" ? rest.slice(1) : method.toLowerCase()} ${roomId === oldId ? "old" : "new"}`;
  if (method !== "GET") log.push(what);
  const body = (init.body === undefined ? {} : JSON.parse(String(init.body))) as Body;
  if (rest === "/events/batch") {
    batches.push(body.events.map((e) => e.id));
    sizes.push(String(init.body).length);
  }
  const f = fault(what + rest);
  if (f !== undefined && !f.late) {
    if (f.status === 0) throw new TypeError("no connection");
    return refuse(f);
  }
  const res = await answer(method, roomId, rest, new URLSearchParams(query), body, init);
  after(what + rest);
  if (f !== undefined) throw new TypeError("the answer is lost");
  return res;
};

async function answer(method: string, roomId: string, rest: string, query: URLSearchParams, body: Body, init: RequestInit): Promise<Response> {
  if (roomId === "") {
    const id = newId(16);
    rooms.set(id, { hashes: body.secretHashes, events: [], days: 30, used: clock });
    return json(201, { roomId: id });
  }
  const room = rooms.get(roomId);
  if (room === undefined) return refuse({ status: 404, code: "room_not_found" });
  const hash = await hashSecret(fromB64u((init.headers as Record<string, string>).Authorization!.slice(7)));
  const role = Object.keys(room.hashes).find((r) => room.hashes[r] === hash);
  if (role === undefined) return refuse({ status: 401, code: "unauthorized" });
  room.used = ++clock;
  const info = (): Response => json(200, {
    roomId, role, createdAt: 1, lastActivityAt: room.used, expiresAt: room.used + room.days * DAY_MS, inactivityDays: room.days, webConnectorActive: false, sizeBytes: 1, limits, ...extra,
  });
  const store = ({ id, blob }: { id: string; blob: string }) => {
    let e = room.events.find((x) => x.id === id);
    if (e === undefined) room.events.push((e = { seq: room.events.length + 1, id, actor: `link:${role}`, ts: Date.now(), blob }));
    return { seq: e.seq, ts: e.ts };
  };
  if (method === "DELETE") {
    if (role !== "owner") return refuse({ status: 403, code: "forbidden" });
    const last = query.get("ifLastSeq");
    if (last !== null && room.events.length > Number(last)) return refuse({ status: 409, code: "conflict" });
    return rooms.delete(roomId) ? json(204, null) : refuse({ status: 404, code: "room_not_found" });
  }
  if (method === "PATCH") {
    room.days = body.inactivityDays;
    return info();
  }
  if (rest === "/events/batch") return json(201, { results: body.events.map(store) });
  if (rest === "/events" && method === "POST") return json(201, store(body as unknown as { id: string; blob: string }));
  if (rest === "/events") {
    const from = Number(query.get("after"));
    return json(200, { events: room.events.filter((e) => e.seq > from).slice(0, Number(query.get("limit"))), lastSeq: room.events.length });
  }
  if (rest === "/snapshot") return method === "GET" ? json(200, { upToSeq: 0, blob: null }) : json(204, null);
  return info();
}

const apiFor = (secret: Uint8Array): MoveApi => new ApiClient({ secret });
let old: CreatedRoom;
let store: Map<string, string>;
let storageFull: boolean;
let progress: MoveProgress[];
let open: { stop(): void }[] = [];

// post stores events on the server as another page of the old room does.
async function post(events: [type: string, data: Record<string, unknown>][], by = old.session.memberId!): Promise<void> {
  const key = await importKey(old.ownerLink.key);
  const log = rooms.get(old.roomId)!.events;
  for (const [type, data] of events) {
    const blob = await encryptPayload(key, old.roomId, { v: 1, type, by, at: 5, data });
    log.push({ seq: log.length + 1, id: newId(16), actor: "link:edit", ts: 1000 + log.length, blob });
  }
}

const card = (n: number): string => `card${String(n).padStart(7, "0")}`;
const BO = "bobobobobob";
const BOT = "tok_AAAAAAAAAAA";
let column: string;

beforeEach(async () => {
  store = new Map();
  storageFull = false;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (storageFull && k === ROOMS_KEY) throw new Error("full");
      store.set(k, v);
    },
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("location", { origin: ORIGIN });
  vi.stubGlobal("fetch", vi.fn(server));
  // The waits of a batch that is sent again are over at once.
  waits = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms: number) => {
    const isRetry = ms === 2000 || ms === 7000;
    if (isRetry) waits.push(ms);
    return wait(f, isRetry ? 0 : ms);
  }) as typeof setTimeout);
  rooms.clear();
  fault = () => undefined;
  after = () => undefined;
  limits = LIMITS;
  extra = {};
  progress = [];
  clock = Date.now();
  oldId = "";
  old = await new RoomCreator({ roomName: "Plan", displayName: "Ana", origin: ORIGIN }).run();
  open = [old.session];
  oldId = old.roomId;
  rooms.get(oldId)!.days = 90;
  column = old.session.state.columns[0]!.columnId;
  const ana = old.session.memberId;
  await post([
    ["member.joined", { memberId: BO, name: "Bo", kind: "human" }],
    ["member.joined", { memberId: BOT, name: "Claude", kind: "agent" }],
    ["card.created", { cardId: card(1), columnId: column, title: "Secret one", after: null }],
    ["card.created", { cardId: card(2), columnId: column, title: "Secret two", after: card(1) }],
    ["card.assigned", { cardId: card(1), memberId: ana }],
    ["card.assigned", { cardId: card(1), memberId: BO }],
    ["card.assigned", { cardId: card(1), memberId: BOT }],
    ["comment.added", { cardId: card(1), commentId: "commcommcom", text: "Mine" }],
    ["dependency.added", { cardId: card(2), blockedBy: card(1) }],
  ]);
  await old.session.load();
  log = [];
  batches = [];
  sizes = [];
});

afterEach(() => {
  for (const session of open) session.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function newMove(create = (creator: RoomCreator): Promise<CreatedRoom> => creator.run()): RoomMove {
  return new RoomMove(old.session, {
    api: apiFor,
    create: async (creator) => {
      const created = await create(creator);
      open.push(created.session);
      return created;
    },
    onProgress: (p) => progress.push(p),
  });
}

// failed runs the move to a failure and returns it. The old room must be as it was.
async function failed(move: RoomMove): Promise<MoveError> {
  const err = await move.run().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(MoveError);
  expect(rooms.has(oldId)).toBe(true);
  expect(getRoom(oldId)).not.toBeNull();
  expect(await old.session.send("card.updated", { cardId: card(2), priority: "low" }).then((r) => r.ok)).toBe(true); // it still works
  await old.session.flush();
  return err as MoveError;
}

// many adds cards until the plan has more than n events.
const many = (n: number): Promise<void> =>
  post(Array.from({ length: n }, (_, i) => ["card.created", { cardId: card(i + 10), columnId: column, title: `Card ${i}`, after: null }]));

// work adds an event to a room as somebody does who opened it on another page.
const work = (id: string): void => {
  const { events } = rooms.get(id)!;
  events.push({ ...events[1]!, seq: events.length + 1, id: newId(16) });
};
const KEPT = "The new room was changed, so it was not deleted: somebody may work in it. It stays in Rooms on this device.";
const LOST = "The old room is gone, and the new one does not have the whole board. Finish the copy, or you lose it. An older copy can stay in Rooms on this device.";
const titles = ({ session }: CreatedRoom): string[] => Object.values(session.state.cards).map((c) => c.title);

const newRooms = (): string[] => [...rooms.keys()].filter((id) => id !== oldId);
const people = (s: BoardState): string[] => Object.entries(s.members).map(([id, m]) => `${m.name} ${m.kind}${id.startsWith("tok_") ? " tok" : ""}`);

describe("RoomMove.run", () => {
  it("copies the board, keeps the timer, saves the new room and burns the old one, in this order", async () => {
    const steps: string[] = [];
    after = (what) => {
      if (what === "delete old") steps.push(`owner kept: ${getRoom(newRooms()[0]!)?.role === "owner"}`);
    };
    const move = newMove();
    vi.stubGlobal("location", { origin: "http://127.0.0.1:8080" }); // the links keep the address of the old ones
    const created = await move.run();
    expect(log).toEqual(["create new", "events new", "events new", "patch new", "events/batch new", "delete old"]);
    expect(steps).toEqual(["owner kept: true"]);
    expect(rooms.has(oldId)).toBe(false);
    expect(rooms.get(created.roomId)?.days).toBe(90);
    expect(parseLink(created.links.owner).host).toBe(ORIGIN);
    expect(created.session.info.inactivityDays).toBe(90);

    const { state, memberId } = created.session;
    expect(created.session.pendingCount).toBe(0);
    expect(state.name).toBe("Plan");
    expect(state.columns.map((c) => [c.title, c.done, c.cards.map((id) => state.cards[id]?.title)])).toEqual([
      ["To do", false, ["Secret one", "Secret two"]], ["Doing", false, []], ["Done", true, []],
    ]);
    const [one, two] = state.columns[0]!.cards.map((id) => state.cards[id]!);
    expect(two?.blockedBy).toEqual([state.columns[0]!.cards[0]]);
    expect(one?.comments).toMatchObject([{ by: memberId, text: "**Ana** · 1970-01-01 00:00 UTC\n\nMine" }]);
    // The person who moves the board is there once, and an agent is no person.
    expect(people(state)).toEqual(["Ana human", "Bo human", "Claude agent tok"]);
    expect(one?.assignees.map((id) => state.members[id]?.name)).toEqual(["Ana", "Bo", "Claude"]);
    expect(one?.assignees[0]).toBe(memberId);
    expect(state.members).not.toHaveProperty([BOT]);

    expect(listRooms().map((r) => [r.roomId, r.link, r.role, r.name, r.memberId, r.memberName, r.joined, r.ownerKeySaved]))
      .toEqual([[created.roomId, created.links.owner, "owner", "Plan", memberId, "Ana", true, false]]);
    expect(progress.map((p) => `${p.step} ${p.sent}/${p.total}`)).toEqual([
      "plan 0/0", "create 0/10", "timer 0/10", "copy 0/10", "copy 10/10", "save 10/10", "burn 10/10", "done 10/10",
    ]);
    expect((await old.session.send("card.archived", { cardId: card(1) })).ok).toBe(false); // it is closed
    // Once more: nothing is left to do, and nothing deletes the only board.
    vi.mocked(fetch).mockClear();
    expect(await move.run()).toBe(created);
    expect(move.burnedElsewhere).toBe(false);
    await expect(move.cancel()).rejects.toThrow("The old room may be burned already, so the new room was kept.");
    expect(fetch).not.toHaveBeenCalled();
    expect(rooms.has(created.roomId)).toBe(true);
  });

  it("has a new key and new links, and sends nothing that can be read", async () => {
    const created = await newMove().run();
    const link = parseLink(created.links.owner);
    expect(link.key).not.toEqual(old.ownerLink.key);
    expect(link.secret).not.toEqual(old.ownerLink.secret);
    const events = rooms.get(created.roomId)!.events;
    await expect(decryptEnvelope(await importKey(old.ownerLink.key), oldId, events[0]!)).rejects.toThrow();
    const sent = JSON.stringify(vi.mocked(fetch).mock.calls.map(([url, init]) => [url, init?.body]));
    expect(sent).not.toMatch(/Secret|Claude|Mine/);
    for (const key of [old.ownerLink.key, link.key]) expect(sent).not.toContain(b64u(key));
  });

  it("takes what others changed since the page read the board, and the own changes that still wait", async () => {
    await post([["card.created", { cardId: card(3), columnId: column, title: "By Bo", after: null }]], BO);
    await old.session.send("card.created", { cardId: card(4), columnId: column, title: "Not sent", after: null });
    const { state } = (await newMove().run()).session;
    expect(Object.values(state.cards).map((c) => c.title).sort()).toEqual(["By Bo", "Not sent", "Secret one", "Secret two"]);
  });

  it("copies on a server that does not tell its limits", async () => {
    extra = { limits: undefined };
    await newMove().run();
    expect(rooms.has(oldId)).toBe(false);
  });

  it("sends a change that still waits for its next try first", async () => {
    const faults: Fault[] = [{ status: 0 }];
    fault = (what) => (what === "events old/events" ? faults.shift() : undefined);
    await old.session.send("card.archived", { cardId: card(2) });
    await waitUntil(() => faults.length === 0, "the first try");
    const { state } = (await newMove().run()).session;
    expect(Object.values(state.cards).map((c) => c.archived)).toEqual([false, true]);
  });

  it("keeps every request below the limit of the server", async () => {
    await many(80);
    await post(Array.from({ length: 80 }, (_, i) => ["card.updated", { cardId: card(i + 10), description: "🚀".repeat(12_000) }]));
    await newMove().run();
    expect(batches.flat()).toHaveLength(170);
    expect(sizes).toHaveLength(2);
    expect(Math.max(...sizes)).toBeLessThan(3.6 * 1024 * 1024);
    expect(sizes[0]).toBeGreaterThan(3.3 * 1024 * 1024);
  }, 30_000); // 3.8 MB to encrypt: a busy computer needs more than 5 s

  it("is one move when it is asked for twice", async () => {
    const move = newMove();
    const [a, b] = await Promise.all([move.run(), move.run()]);
    expect(a).toBe(b);
    expect(log.filter((x) => x === "create new")).toHaveLength(1);
  });

  it("puts the new room into the list of the personal code and takes the old one out", async () => {
    const code = await formatCode(newCode());
    vi.stubGlobal("window", new EventTarget());
    changeCode((s) => Object.assign(s, { code }));
    const created = await newMove().run();
    expect(readCode()?.todo).toMatchObject({ boards: [{ r: created.roomId }], gone: [{ r: oldId }] });
  });
});

describe("a move that is refused before anything is created", () => {
  const refused = async (message: string | RegExp): Promise<void> => {
    const err = await failed(newMove());
    expect(err.message).toMatch(message);
    expect(err.step).toBe("plan");
    expect(log.filter((x) => x.endsWith("new"))).toEqual([]);
    expect(newRooms()).toEqual([]);
  };
  // tamper puts something into the board that no event can do, as a damaged snapshot can.
  const tamper = (change: (s: BoardState) => void): void => {
    vi.spyOn(old.session, "confirmedState", "get").mockReturnValue(((s) => (change(s), s))(structuredClone(old.session.confirmedState)));
  };

  it("over the card limit, as the server has it now", async () => {
    limits = { ...LIMITS, maxCardsPerRoom: 1 };
    await refused(/^This board has 2 cards; this server allows 1 in a new room\.$/);
  });

  it("over the column limit", async () => {
    limits = { ...LIMITS, maxColumnsPerBoard: 2 };
    await refused(/^This board has 3 columns; this server allows 2 in a new room\.$/);
  });

  it("over the size of a room", async () => {
    limits = { ...LIMITS, maxRoomSize: 3000 };
    await refused(/^This board is too large for a new room on this server\./);
  });

  it("with cards that block each other in a circle", async () => {
    tamper((s) => s.cards[card(1)]!.blockedBy.push(card(2)));
    await refused(/^1 item of this board cannot be copied\. Nothing was changed\.$/);
  });

  it("with a text that is too large for one event", async () => {
    tamper((s) => {
      s.cards[card(1)]!.description = "🚀".repeat(12_300); // 49,200 bytes, and 65,536 characters are too few
      s.cards[card(2)]!.description = "🚀".repeat(12_300);
    });
    await refused(/^2 items of this board cannot be copied\./);
  });

  it("when the board is damaged", async () => {
    tamper((s) => ((s.cards[card(2)] as { title: unknown }).title = 7));
    await refused(/^2 items of this board cannot be copied\./); // the card and what it waits for
    vi.restoreAllMocks();
    tamper((s) => delete (s.cards[card(1)] as { checklist?: unknown }).checklist);
    await refused(/^Something went wrong\.$/);
  });

  it("while changes of this page are not saved", async () => {
    fault = (what) => (what === "events old/events" ? { status: 0 } : undefined);
    vi.spyOn(old.session, "flush").mockResolvedValue(false); // the 15 seconds are over
    await old.session.send("card.archived", { cardId: card(2) });
    const err = await newMove().run().catch((e: unknown) => e as MoveError);
    expect(err).toMatchObject({ step: "plan", message: "Cannot reach the server. Check your connection." });
    vi.spyOn(old.session, "rateLimitMessage", "get").mockReturnValue("Saving again in 9 s.");
    await expect(newMove().run()).rejects.toMatchObject({ step: "plan", message: "Saving again in 9 s." });
    expect(newRooms()).toEqual([]);
  });

  it("when the changes of others cannot be read", async () => {
    fault = (what) => (what === "read old/events" ? { status: 0 } : undefined);
    await refused(/^Cannot reach the server\./);
  });

  it("when a newer server needs a newer page, and when a part of the board is missing", async () => {
    extra = { formatVersion: 99 };
    await refused(/^This page is out of date/);
    extra = {};
    vi.spyOn(old.session, "historyGapFrom", "get").mockReturnValue(7);
    await refused(/^Some data could not be read\.$/);
  });
});

describe("a move that stops on the way", () => {
  it("says why the server made no room, and goes on from there", async () => {
    const move = newMove();
    for (const [status, code, message] of [[403, "room_limit_reached", "This server has reached its limit of 2 rooms."], [429, "rate_limited", "Try again in 24 hours."]] as const) {
      fault = (what) => (what === "create new" ? { status, code, message } : undefined);
      expect(await failed(move)).toMatchObject({ step: "create", message });
      expect(move.created).toBeUndefined();
    }
    fault = () => undefined;
    const { state } = (await move.run()).session;
    expect(rooms.size).toBe(1);
    expect(Object.values(state.cards).map((c) => c.priority)).toEqual(["none", "low"]); // changed since the first try
  });

  it("ends when the person does not give the creation password", async () => {
    const refusal = new ApiError(403, "create_password_required", "");
    const move = newMove(() => Promise.reject(refusal));
    expect(await failed(move)).toMatchObject({ step: "create", message: "This server needs a password to create rooms." });
    await move.cancel();
    expect(log.filter((x) => x.endsWith("new"))).toEqual([]);
  });

  it("continues at the timer", async () => {
    const move = newMove();
    fault = (what) => (what === "patch new" ? { status: 503, code: "storage_unavailable" } : undefined);
    expect(await failed(move)).toMatchObject({ step: "timer", message: "The server cannot save data right now." });
    expect(newRooms()).toEqual([move.created?.roomId]);
    expect(getRoom(newRooms()[0]!)?.name).toBe(UNFINISHED);
    fault = () => undefined;
    log = [];
    progress = [];
    await old.session.load();
    await expect(move.run()).rejects.toMatchObject({ changed: true }); // failed() changed the board
    expect(progress[0]?.step).toBe("timer");
    expect(log).toEqual(["patch new", "events/batch new"]);
  });

  // stop3 makes a move of three batches fail at the second one.
  async function stop3(): Promise<{ move: RoomMove; err: MoveError }> {
    limits = { ...LIMITS, maxCardsPerRoom: 2000 };
    await many(1200);
    const move = newMove();
    let n = 0;
    fault = (what) => (what === "events/batch new/events/batch" && ++n > 1 ? { status: 503, code: "storage_unavailable" } : undefined);
    const err = await move.run().then(() => null, (e: unknown) => e as MoveError);
    expect(rooms.has(oldId)).toBe(true);
    return { move, err: err! };
  }

  it("sends a batch four times, and the same events again on the next try, each stored once", async () => {
    const { move, err } = await stop3();
    expect(err).toMatchObject({ step: "copy", message: "The server cannot save data right now." });
    expect(waits).toEqual([2000, 2000, 2000]);
    expect(batches.map((b) => b.length)).toEqual([500, 500, 500, 500, 500]);
    fault = () => undefined;
    const created = await move.run();
    expect(batches.map((b) => b.length)).toEqual([500, 500, 500, 500, 500, 500, 210]);
    for (const again of batches.slice(2, 6)) expect(again).toEqual(batches[1]);
    const ids = rooms.get(created.roomId)!.events.map((e) => e.id).slice(2);
    expect(ids).toEqual([batches[0], batches[1], batches[6]].flat());
    expect(new Set(ids).size).toBe(1210);
    expect(Object.keys(created.session.state.cards)).toHaveLength(1202);
    expect(rooms.has(oldId)).toBe(false);
  }, 30_000);

  it("compares the whole board, also what it sent before the last failure", async () => {
    const { move } = await stop3();
    const stored = rooms.get(move.created!.roomId)!.events;
    stored.splice(100, 1); // the server lost one of the first batch
    stored.forEach((e, i) => (e.seq = i + 1));
    fault = () => undefined;
    await expect(move.run()).rejects.toMatchObject({ step: "copy", message: "The new room lacks a part of this board. The old room was not burned." });
    expect(rooms.has(oldId)).toBe(true);
  }, 30_000);

  it("stores nothing twice when the answer is lost, and waits as long as the server asks", async () => {
    const faults: Fault[] = [{ status: 0, late: true }, { status: 429, code: "rate_limited", retryAfter: 7 }];
    fault = (what) => (what.startsWith("events/batch new") ? faults.shift() : undefined);
    const created = await newMove().run();
    expect(waits).toEqual([2000, 7000]);
    expect(rooms.get(created.roomId)?.events).toHaveLength(12);
  });

  it.each([429, 500, 502, 503, 504])("sends a batch again after the answer %d", async (status) => {
    const faults: Fault[] = [{ status, retryAfter: 0 }];
    fault = (what) => (what.startsWith("events/batch new") ? faults.shift() : undefined);
    await newMove().run();
    expect(waits).toEqual([2000]);
    expect(batches).toHaveLength(2);
  });

  it("does not send a batch again that the server refused", async () => {
    const message = "This room has reached its size limit (1 MB). No more changes can be saved.";
    fault = (what) => (what.startsWith("events/batch new") ? { status: 507, code: "room_full", message } : undefined);
    expect(await failed(newMove())).toMatchObject({ step: "copy", message });
    expect(batches).toHaveLength(1);
  });

  it("does not burn the old room when the new one is not the same board", async () => {
    // The server lost the last event, and took another one instead.
    after = (what) => {
      if (what.startsWith("events/batch new")) rooms.get(newRooms()[0]!)!.events.pop();
    };
    const err = await failed(newMove());
    expect(err).toMatchObject({ step: "copy", message: "The new room lacks a part of this board. The old room was not burned." });
    expect(log).not.toContain("delete old");
  });

  it("does not burn the old room while this browser does not have the new owner link", async () => {
    storageFull = true;
    const move = newMove();
    const err = await failed(move);
    expect(err.step).toBe("save");
    expect(err.message).toMatch(/^This browser could not save the new room\. The old room was not burned\./);
    expect(err.message).not.toContain("#k=");
    expect(move.created?.links.owner).toContain("#k=");
    expect(log).not.toContain("delete old");
  });

  it("does not take another link of the new room for its owner link", async () => {
    after = (what) => {
      const room = listRooms().find((r) => r.roomId !== oldId);
      if (what.startsWith("events/batch new") && room) store.set(ROOMS_KEY, store.get(ROOMS_KEY)!.replace(room.link, move.created!.links.edit));
      storageFull = room !== undefined;
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "save" });
    expect(getRoom(move.created!.roomId)).toMatchObject({ role: "owner", link: move.created?.links.edit });
    expect(log).not.toContain("delete old");
  });

  it("saves the owner link again when it left this browser before the burn", async () => {
    let n = 0;
    fault = (what) => (what === "delete old" && ++n === 1 ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn" });
    const { roomId, links } = move.created!;
    await removeRoom(roomId);
    log = [];
    await move.run();
    expect(getRoom(roomId)?.link).toBe(links.owner);
    expect(log).toEqual(["delete old"]);
  });

  it("burns the old room on the next try, also when the new one is in use by then", async () => {
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn" });
    const { session } = move.created!;
    await session.send("room.renamed", { name: "New name" });
    await session.flush();
    fault = () => undefined;
    await move.run();
    expect([...rooms.keys()]).toEqual([move.created?.roomId]);
  });

  it.each([
    ["is gone", (id: string) => void rooms.delete(id)],
    ["lost its last event", (id: string) => void rooms.get(id)!.events.pop()],
  ])("does not burn the old room when the new one %s before the next try, which copies again", async (_, lose) => {
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn" });
    lose(move.created!.roomId);
    fault = () => undefined;
    log = [];
    await expect(move.run()).rejects.toMatchObject({
      step: "burn", changed: true, message: "The new room lacks a part of this board. The old room was not burned.",
    });
    expect(log).toEqual([]);
    const { session, roomId } = await move.run();
    expect(Object.keys(session.state.cards)).toHaveLength(2);
    expect([...rooms.keys()]).toEqual([roomId]);
  });

  it("starts over when the new room is gone or was changed before it was complete", async () => {
    const lose = [(id: string) => void rooms.delete(id), work];
    const move = newMove();
    for (const change of lose) {
      fault = (what) => (what.startsWith("events/batch new") ? { status: 507, code: "storage_full" } : undefined);
      await expect(move.run()).rejects.toMatchObject({ step: "copy", changed: false });
      change(move.created!.roomId);
      fault = () => undefined;
      await expect(move.run()).rejects.toMatchObject({ step: "copy", changed: true });
    }
    const kept = move.created!.roomId; // somebody works in this one
    await expect(move.run()).rejects.toMatchObject({ step: "copy", changed: true, message: KEPT });
    const { roomId } = await move.run();
    expect([...rooms.keys()]).toEqual([kept, roomId]);
  });

  it("shows on the new room's name that the copy is not finished, until it is", async () => {
    const move = newMove();
    await old.session.send("room.renamed", { name: "x".repeat(100) });
    const names: string[] = [];
    after = (what) => {
      if (what.startsWith("events/batch new")) names.push(listRooms().find((r) => r.roomId !== oldId)!.name, move.created!.session.state.name);
    };
    const created = await move.run();
    const mark = `${"x".repeat(80)} (copy not finished)`;
    expect(names).toEqual([mark, mark]);
    expect(mark).toHaveLength(100);
    expect(created.session.state.name).toBe("x".repeat(100));
    expect(getRoom(created.roomId)?.name).toBe("x".repeat(100));
  });

  it("only burns on the next try when the burn failed, and never deletes the new room then", async () => {
    fault = (what) => (what === "delete old" ? { status: 0 } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({
      step: "burn", changed: false, message: "The new room is ready, but the old room could not be burned: Cannot reach the server. Check your connection.",
    });
    const { roomId } = move.created!;
    expect(getRoom(roomId)?.role).toBe("owner");
    await expect(move.cancel()).rejects.toThrow("The old room may be burned already"); // the delete can still arrive
    expect(rooms.has(roomId)).toBe(true);
    fault = () => undefined;
    log = [];
    expect((await move.run()).roomId).toBe(roomId);
    expect(log).toEqual(["delete old"]);
  });

  it("is done when the old room is gone although the answer was lost", async () => {
    fault = (what) => (what === "delete old" ? { status: 0, late: true } : undefined);
    const move = newMove();
    await move.run().catch(() => move.run());
    expect([move.burnedElsewhere, move.filesRemain]).toEqual([false, false]);
    expect(listRooms().map((r) => r.roomId)).toEqual([move.created?.roomId]);
  });

  it("is done when only the files of the old room are left, but keeps its owner link: the room can come back", async () => {
    const code = await formatCode(newCode());
    vi.stubGlobal("window", new EventTarget());
    changeCode((s) => Object.assign(s, { code }));
    fault = (what) => (what === "delete old" ? { status: 500, code: "files_remain" } : undefined);
    const move = newMove();
    const { roomId } = await move.run();
    expect([move.burnedElsewhere, move.filesRemain]).toEqual([false, true]);
    expect(getRoom(oldId)?.link).toBe(old.links.owner);
    expect(readCode()?.todo).toMatchObject({ boards: [{ r: roomId }], gone: [] }); // nor does it leave the other devices
    expect((await old.session.send("card.archived", { cardId: card(1) })).ok).toBe(false); // it is closed
    await expect(move.cancel()).rejects.toThrow("so the new room was kept.");
  });
});

describe("a board that changes during the move", () => {
  const change = (): Promise<void> => post([["card.created", { cardId: card(3), columnId: column, title: "Late", after: null }]], BO);

  it("is not burned; the next try copies it once more, with the newest changes", async () => {
    let late: Promise<void> | undefined;
    after = (what) => {
      if (what.startsWith("events/batch new")) late ??= change();
    };
    const move = newMove();
    const err = await move.run().then(() => null, (e: unknown) => e as MoveError);
    await late;
    expect(err).toMatchObject({ step: "burn", changed: true });
    expect(err?.message).toBe("This board was changed during the move, so the old room was not burned. The new room lacks the newest changes.");
    expect(log).not.toContain("delete old");
    const first = move.created!.roomId;
    log = [];
    const created = await move.run();
    expect(created.roomId).not.toBe(first);
    expect(log[0]).toBe("delete new");
    expect(Object.values(created.session.state.cards).map((c) => c.title)).toContain("Late");
    expect([...rooms.keys()]).toEqual([created.roomId]);
    expect(listRooms().map((r) => r.roomId)).toEqual([created.roomId]);
  });

  it("is not burned when the own page has a change that is not sent", async () => {
    after = (what) => {
      if (what.startsWith("events/batch new")) vi.spyOn(old.session, "pendingCount", "get").mockReturnValue(1);
    };
    expect(await newMove().run().catch((e: unknown) => e)).toMatchObject({ step: "burn", changed: true });
    expect(log).not.toContain("delete old");
  });

  it("keeps saying so when the first copy cannot be deleted", async () => {
    after = (what) => {
      if (what.startsWith("events/batch new") && batches.length === 1) void change();
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ changed: true });
    fault = (what) => (what === "read old/events" ? { status: 0 } : undefined); // not even asked for yet
    const message = "The partly copied room could not be deleted. Try again, or burn it later from Rooms on this device.";
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true, message });
    fault = () => undefined;
    const { state } = (await move.run()).session;
    expect(Object.keys(state.cards)).toHaveLength(3);
    expect(rooms.size).toBe(1);
  });

  it("is not burned when the change comes between the last look and the delete", async () => {
    after = (what) => {
      if (what === "read old/events" && batches.length === 1) {
        after = () => undefined;
        const events = rooms.get(oldId)!.events;
        events.push({ ...events[4]!, seq: events.length + 1, id: newId(16) });
      }
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true });
    expect(log.at(-1)).toBe("delete old");
    await move.cancel(); // the server has said that it did not burn the old room
    expect([...rooms.keys()]).toEqual([oldId]);
  });

  it("is not burned when the server has an older log of it", async () => {
    after = (what) => {
      if (what.startsWith("events/batch new")) rooms.get(oldId)!.events.pop();
    };
    await expect(newMove().run()).rejects.toMatchObject({ step: "burn", changed: true });
    expect(log).not.toContain("delete old");
  });

  const FULL = "This room has reached its size limit (1 MB). No more changes can be saved.";
  const REFUSED = `A change of yours was not saved, so the old room was not burned. ${FULL}`;
  const comment = (): Promise<unknown> => old.session.send("comment.added", { cardId: card(1), commentId: "waitwaitwai", text: "Typed for long" });

  it("tells once that a change of this page was refused before the copy", async () => {
    const faults: Fault[] = [{ status: 0 }, { status: 507, code: "room_full", message: FULL }];
    fault = (what) => (what === "events old/events" ? faults.shift() : undefined);
    await comment();
    await waitUntil(() => faults.length === 1, "the first try");
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "plan", message: REFUSED });
    expect(newRooms()).toEqual([]);
    await move.run(); // the person knows it now
    expect(rooms.has(oldId)).toBe(false);
  });

  it("is not burned when a change of this page was refused during the copy", async () => {
    fault = (what) => (what === "events old/events" ? { status: 507, code: "room_full", message: FULL } : undefined);
    let tries = 0;
    const move = newMove(async (creator) => {
      if (++tries === 1) await comment();
      await waitUntil(() => old.session.pendingCount === 0, "the refusal");
      return creator.run();
    });
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true, message: REFUSED });
    expect(log).not.toContain("delete old");
    const first = move.created!.roomId;
    expect((await move.run()).roomId).not.toBe(first); // changed: it copies again
    expect(rooms.size).toBe(1);
  });

  it("stops for a text of somebody else that a change of this page replaced: it is only on this page", async () => {
    const faults: Fault[] = [{ status: 0 }];
    fault = (what) => (what === "events old/events" ? faults.shift() : undefined);
    await old.session.send("card.updated", { cardId: card(1), description: "Short" });
    await waitUntil(() => faults.length === 0, "the first try");
    await post([["card.updated", { cardId: card(1), description: "A long text of Bo" }]], BO);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({
      step: "plan", changed: true,
      message: "Your change replaced a text that you had not seen, so the old room was not burned. To keep that text, cancel and copy it: it is above the columns.",
    });
    expect(newRooms()).toEqual([]);
    await move.run(); // the person knows it now
    expect(rooms.has(oldId)).toBe(false);
  });

  it("says when somebody else burned the old room", async () => {
    const both = [newMove(), newMove()];
    const [a, b] = await Promise.all(both.map((move) => move.run()));
    expect([...rooms.keys()].sort()).toEqual([a!.roomId, b!.roomId].sort());
    expect(both.map((move) => move.burnedElsewhere).sort()).toEqual([false, true]);
  });

  it("keeps the first copy when the old room's delete was sent before the change", async () => {
    fault = (what) => (what === "delete old" ? { status: 0 } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: false });
    const first = move.created!.roomId;
    await change();
    const err = await move.run().catch((e: unknown) => e as MoveError);
    expect(err).toMatchObject({ step: "burn", changed: true });
    expect((err as MoveError).message).toMatch(/newest changes\. If you copy again, this first copy stays in Rooms on this device\.$/);
    await expect(move.cancel()).rejects.toMatchObject({ changed: true, message: "The old room may be burned already, so the new room was kept." });
    fault = () => undefined;
    const created = await move.run();
    expect([...rooms.keys()]).toEqual([first, created.roomId]);
  });
});

describe("RoomMove.cancel", () => {
  // copyFails is a move with a new room that lacks the cards.
  async function copyFails(): Promise<RoomMove> {
    fault = (what) => (what.startsWith("events/batch new") ? { status: 507, code: "storage_full" } : undefined);
    const move = newMove();
    expect((await failed(move)).step).toBe("copy");
    log = [];
    return move;
  }

  it("does nothing before there is a new room", async () => {
    await newMove().cancel();
    expect(log).toEqual([]);
  });

  it("deletes the new room and takes it off this device", async () => {
    const move = await copyFails();
    await move.cancel();
    expect(log).toEqual(["delete new"]);
    expect([...rooms.keys()]).toEqual([oldId]);
    expect(listRooms().map((r) => r.roomId)).toEqual([oldId]);
    expect(move.created).toBeUndefined();
  });

  it.each(["events new/events", "patch new", "events/batch new/events/batch", "read old/events"])("ends a run on its way, here after %s", async (at) => {
    const move = newMove();
    let cancelled: Promise<void> | undefined;
    after = (what) => {
      if (what === at && move.created !== undefined || what === "events new/events" && at === what) cancelled ??= move.cancel();
    };
    await expect(move.run()).rejects.toThrow("The move was cancelled.");
    await cancelled;
    expect(log).not.toContain("delete old");
    expect([...rooms.keys()]).toEqual([oldId]);
    expect(listRooms().map((r) => r.roomId)).toEqual([oldId]);
  });

  it("makes no room any more when it comes while the board is read", async () => {
    const move = newMove();
    let cancelled: Promise<void> | undefined;
    after = (what) => {
      if (what === "read old/events") cancelled ??= move.cancel();
    };
    await expect(move.run()).rejects.toThrow("The move was cancelled.");
    await cancelled;
    expect(log).toEqual([]);
  });

  it("does not wait for the next try of a batch", async () => {
    fault = (what) => (what.startsWith("events/batch new") ? { status: 429, code: "rate_limited", retryAfter: 60 } : undefined);
    const move = newMove();
    const run = move.run().catch((e: unknown) => (e as MoveError).message);
    await waitUntil(() => batches.length === 1, "the first try");
    await new Promise((resolve) => wait(resolve, 0));
    await move.cancel();
    expect(await run).toBe("The move was cancelled.");
    expect([...rooms.keys()]).toEqual([oldId]);
  });

  it("comes too late when the old room's delete is on its way", async () => {
    const move = newMove();
    let cancelled: Promise<unknown> | undefined;
    after = (what) => {
      if (what === "delete old") cancelled = move.cancel().catch((e: unknown) => (e as MoveError).message);
    };
    const { roomId } = await move.run();
    expect(await cancelled).toBe("The old room may be burned already, so the new room was kept.");
    expect([...rooms.keys()]).toEqual([roomId]);
  });

  it("keeps the new room when the old one is gone, whoever burned it", async () => {
    storageFull = true;
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "save" });
    rooms.delete(oldId);
    await expect(move.cancel()).rejects.toThrow("so the new room was kept.");
    expect([...rooms.keys()]).toEqual([move.created?.roomId]);
  });

  it("says that the board is lost without the copy when the old room is gone before the copy is whole, which can still be finished", async () => {
    fault = (what) => (what.startsWith("events/batch new") ? { status: 507, code: "storage_full" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "copy" });
    log = [];
    rooms.delete(oldId);
    await expect(move.cancel()).rejects.toMatchObject({
      changed: false, lost: true, message: LOST,
    });
    expect(log).toEqual([]);
    fault = () => undefined;
    const { roomId, session } = await move.run();
    expect(Object.values(session.state.cards).map((c) => c.title)).toEqual(["Secret one", "Secret two"]);
    expect(session.state.name).toBe("Plan");
    expect([...rooms.keys()]).toEqual([roomId]);
    expect(move.burnedElsewhere).toBe(true);
    await expect(move.cancel()).rejects.toMatchObject({ lost: false });
  });

  it("makes another copy of what the page has when the old room is gone and the first copy is not right", async () => {
    after = (what) => {
      if (what.startsWith("events/batch new")) rooms.get(newRooms()[0]!)!.events.pop();
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ changed: true, lost: false });
    after = () => undefined;
    rooms.delete(oldId);
    const lost = { changed: false, lost: true, message: LOST };
    await expect(move.run()).rejects.toMatchObject(lost);
    await expect(move.cancel()).rejects.toMatchObject(lost);
    const [first] = newRooms(); // what there is of it stays
    const created = await move.run();
    expect(titles(created)).toEqual(["Secret one", "Secret two"]);
    expect([...rooms.keys()]).toEqual([first, created.roomId]);
    expect(move.burnedElsewhere).toBe(true);
  });

  it("deletes the new room when the server refused to burn the old one", async () => {
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    expect(await failed(move)).toMatchObject({ step: "burn", changed: false });
    await move.cancel();
    expect([...rooms.keys()]).toEqual([oldId]);
    expect(listRooms().map((r) => r.roomId)).toEqual([oldId]);
  });

  it.each([[500, "internal"], [502, "bad_response"], [0, "network"]])("keeps the new room when the answer %d %s does not say whether the old one is burned", async (status, code) => {
    fault = (what) => (what === "delete old" ? { status, code } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn" });
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    await expect(move.run()).rejects.toMatchObject({ step: "burn" }); // a refusal of this delete says nothing about the first
    await expect(move.cancel()).rejects.toThrow("so the new room was kept.");
    expect([...rooms.keys()]).toEqual([oldId, move.created?.roomId]);
  });

  it("is done when the new room is gone already, and closes its session", async () => {
    const move = await copyFails();
    const stop = vi.spyOn(move.created!.session, "stop");
    rooms.delete(newRooms()[0]!);
    await move.cancel();
    expect(stop).toHaveBeenCalled();
    expect(listRooms().map((r) => r.roomId)).toEqual([oldId]);
  });

  it("deletes a room that was created but not finished", async () => {
    fault = (what) => (what === "events new/events" ? { status: 507, code: "storage_full" } : undefined);
    const move = newMove();
    expect((await failed(move)).step).toBe("create");
    expect(newRooms()).toHaveLength(1);
    await move.cancel();
    expect(newRooms()).toEqual([]);
  });

  it("says where the new room is when it cannot be deleted, and can be asked again", async () => {
    const move = await copyFails();
    fault = (what) => (what === "delete new" ? { status: 0 } : undefined);
    await expect(move.cancel()).rejects.toMatchObject({
      step: "copy", message: "The partly copied room could not be deleted. Try again, or burn it later from Rooms on this device.",
    });
    expect(getRoom(newRooms()[0]!)).not.toBeNull();
    fault = () => undefined;
    await move.cancel();
    expect([...rooms.keys()]).toEqual([oldId]);
  });

  // stopAtSave is a move with a complete copy that this browser could not save.
  async function stopAtSave(): Promise<RoomMove> {
    storageFull = true;
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "save" });
    storageFull = false;
    return move;
  }

  it.each([true, false])("makes another room on the next try, because the delete can have arrived (%s) without an answer", async (late) => {
    const move = await stopAtSave();
    const first = newRooms()[0];
    fault = (what) => (what === "delete new" ? { status: 0, late } : undefined);
    await expect(move.cancel()).rejects.toMatchObject({ changed: true });
    fault = () => undefined;
    const created = await move.run();
    expect(created.roomId).not.toBe(first);
    expect([...rooms.keys()]).toEqual([created.roomId]);
    expect(Object.keys(created.session.state.cards)).toHaveLength(2);
    expect(listRooms().map((r) => r.roomId)).toEqual([created.roomId]);
  });

  it("is over before the next try starts", async () => {
    const move = await stopAtSave();
    const first = newRooms()[0]!;
    let arrive = (): void => undefined;
    const slow = new Promise<void>((resolve) => (arrive = resolve));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE" && url.includes(first)) await slow;
      return server(url, init);
    }));
    log = [];
    const cancelled = move.cancel();
    const run = move.run();
    await new Promise((resolve) => wait(resolve, 50));
    expect(log).toEqual([]);
    arrive();
    await cancelled;
    const { roomId } = await run;
    expect(log.slice(0, 2)).toEqual(["delete new", "create new"]);
    expect([...rooms.keys()]).toEqual([roomId]);
  });
});

describe("a new room in which somebody works already", () => {
  // stopAtBurn is a move with a whole copy whose old room the server did not burn.
  async function stopAtBurn(): Promise<RoomMove> {
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: false });
    fault = () => undefined;
    log = [];
    return move;
  }

  it("is not deleted by the next copy, which first says so", async () => {
    const move = await stopAtBurn();
    const first = move.created!.roomId;
    work(first);
    await post([["card.created", { cardId: card(3), columnId: column, title: "Late", after: null }]], BO);
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true });
    await expect(move.run()).rejects.toMatchObject({ changed: true, lost: false, message: KEPT });
    expect(getRoom(first)?.role).toBe("owner");
    const created = await move.run();
    expect(titles(created)).toContain("Late");
    expect([...rooms.keys()]).toEqual([first, created.roomId]);
    expect(listRooms().map((r) => r.roomId).sort()).toEqual([first, created.roomId].sort());
  });

  it("is not deleted by a cancel, which first says so and then ends the move", async () => {
    const move = await stopAtBurn();
    const first = move.created!.roomId;
    work(first);
    await expect(move.cancel()).rejects.toMatchObject({ changed: true, lost: false, message: KEPT });
    await move.cancel();
    expect([...rooms.keys()]).toEqual([oldId, first]);
    expect(listRooms().map((r) => r.roomId).sort()).toEqual([oldId, first].sort());
  });

  it("is not deleted when the work comes between the last look and the delete", async () => {
    const move = await stopAtBurn();
    after = (what) => {
      if (what === "read new/events") work(newRooms()[0]!);
    };
    await expect(move.cancel()).rejects.toMatchObject({ message: KEPT });
    expect(log).toEqual(["delete new"]);
    expect(rooms.size).toBe(2);
  });

  it.each([[false, 0], [true, 0], [true, 1]])("tells the events of a batch without an answer (stored: %s) from %d of somebody else", async (late, others) => {
    await many(1200);
    limits = { ...LIMITS, maxCardsPerRoom: 2000 };
    let n = 0;
    fault = (what) => {
      if (!what.startsWith("events/batch new") || ++n === 1) return undefined;
      if (n === 2 && others > 0) work(newRooms()[0]!); // before the batch is stored: its events move up by one
      return { status: 0, late };
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "copy" });
    expect(rooms.get(newRooms()[0]!)!.events).toHaveLength(502 + (late ? 500 : 0) + others);
    fault = () => undefined;
    if (others > 0) await expect(move.cancel()).rejects.toMatchObject({ message: KEPT });
    else await move.cancel();
    expect(newRooms()).toHaveLength(others);
  }, 30_000);

  it("is not taken for the copy when the work came before the last batch", async () => {
    await many(700);
    let n = 0;
    after = (what) => {
      if (what.startsWith("events/batch new") && ++n === 1) work(newRooms()[0]!);
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "copy", changed: true });
    await expect(move.cancel()).rejects.toMatchObject({ message: KEPT });
    expect(newRooms()).toHaveLength(1);
  }, 30_000);
});

describe("a new room that goes while the old one is burned", () => {
  const burnNew = (at: string): void => {
    after = (what) => {
      if (what === at && log.includes("events/batch new")) {
        after = () => undefined;
        rooms.delete(newRooms()[0]!);
      }
    };
  };

  it("is noticed before the old one is burned", async () => {
    burnNew("read old/events");
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true, lost: false });
    expect([...rooms.keys()]).toEqual([oldId]);
    expect(log).not.toContain("delete old");
    expect(titles(await move.run())).toEqual(["Secret one", "Secret two"]);
  });

  it("is no success: the page makes another copy of the board", async () => {
    burnNew("delete old");
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: false, lost: true, message: LOST });
    expect([...rooms.keys()]).toEqual([]);
    await expect(move.cancel()).rejects.toMatchObject({ lost: true, message: LOST });
    // Everything that fails now can still lose the board.
    fault = (what) => (what === "create new" ? { status: 429, code: "rate_limited", message: "Try again in 24 hours." } : undefined);
    await expect(move.run()).rejects.toMatchObject({ step: "create", lost: true, message: "Try again in 24 hours." });
    await expect(move.cancel()).rejects.toMatchObject({ lost: true, message: LOST });
    fault = (what) => (what.startsWith("events/batch new") ? { status: 507, code: "storage_full" } : undefined);
    await expect(move.run()).rejects.toMatchObject({ step: "copy", lost: true });
    await expect(move.cancel()).rejects.toMatchObject({ lost: true });
    expect(newRooms()).toHaveLength(1);
    fault = () => undefined;
    const created = await move.run();
    expect(titles(created)).toEqual(["Secret one", "Secret two"]);
    expect([created.session.state.name, rooms.get(created.roomId)?.days]).toEqual(["Plan", 90]);
    expect([...rooms.keys()]).toEqual([created.roomId]);
    expect(getRoom(oldId)).toBeNull();
    expect([move.burnedElsewhere, move.filesRemain]).toEqual([false, false]);
    expect(move.created).toBe(created);
  });

  it("is looked at last, also after the time was compared", async () => {
    after = (what) => {
      if (what === "delete old") old.session.handleRoom({ expiresAt: clock + 7 * DAY_MS, inactivityDays: 7, webConnectorActive: false, webConnectorSince: null });
      if (what === "read old" && !rooms.has(oldId)) rooms.delete(newRooms()[0]!);
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ lost: true, message: LOST });
    after = () => undefined;
    const created = await move.run();
    expect(titles(created)).toEqual(["Secret one", "Secret two"]);
    expect([rooms.get(created.roomId)?.days, move.timeLost]).toEqual([7, false]); // the second room took the time
  });

  it.each(["cancel", "run"] as const)("is not called kept when the answer to the burn was lost (%s)", async (next) => {
    fault = (what) => (what === "delete old" ? { status: 0, late: true } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", lost: false });
    rooms.delete(newRooms()[0]!);
    // Nobody can know it yet, and nothing is deleted or called lost.
    fault = () => ({ status: 0 });
    await expect(move.cancel()).rejects.toMatchObject({ lost: false, message: "The old room may be burned already, so the new room was kept." });
    fault = () => undefined;
    await expect(move[next]()).rejects.toMatchObject({ lost: true, message: LOST });
    expect(titles(await move.run())).toEqual(["Secret one", "Secret two"]);
    expect(move.burnedElsewhere).toBe(false);
  });

  it("is copied again as often as it goes", async () => {
    const move = newMove();
    for (const at of ["delete old", "read new/events"]) {
      burnNew(at);
      log = [];
      await expect(move.run()).rejects.toMatchObject({ lost: true, message: LOST });
    }
    const { roomId } = await move.run();
    expect([...rooms.keys()]).toEqual([roomId]);
  });

  it("is no success before the server has said that it is there", async () => {
    fault = (what) => (what === "read new/events" && log.at(-1) === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: false, lost: false, message: "The server cannot save data right now." });
    await expect(move.cancel()).rejects.toThrow("so the new room was kept.");
    fault = () => undefined;
    const { roomId } = await move.run();
    expect([...rooms.keys()]).toEqual([roomId]);
    expect(log.filter((x) => x === "delete old")).toHaveLength(1);
    expect(move.burnedElsewhere).toBe(false);
    expect(getRoom(oldId)).toBeNull();
  });

  it("keeps the links when only this browser cannot save the second copy", async () => {
    burnNew("delete old");
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ lost: true });
    storageFull = true;
    await expect(move.run()).rejects.toMatchObject({
      step: "save", changed: false, lost: false, message: expect.stringMatching(/^This browser could not save the new room\. Copy the new owner link/) as string,
    });
    await expect(move.cancel()).rejects.toMatchObject({ lost: false, changed: false });
    expect([...rooms.keys()]).toEqual([move.created!.roomId]);
  });
});

describe("an old room that somebody else burns", () => {
  it("is noticed when the connection was away before", async () => {
    fault = () => ({ status: 0 });
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "plan", lost: false });
    old.session.whenGone = () => undefined; // as the dialog does
    fault = () => undefined;
    rooms.delete(oldId);
    await expect(move.run()).rejects.toMatchObject({ lost: true, message: LOST });
    expect(titles(await move.run())).toEqual(["Secret one", "Secret two"]);
  });

  it.each(["before the last look", "at the delete"])("does not take a change with it that only the server told of (%s)", async (when) => {
    await post([["card.created", { cardId: card(3), columnId: column, title: "Late", after: null }]], BO);
    const { events } = rooms.get(oldId)!;
    const late = events.pop()!;
    let left = when === "at the delete" ? 2 : 1;
    after = (what) => {
      // The copy is read back first, and right before the delete the server is asked for both rooms.
      if (what === "read new/events" && log.at(-1) === "events/batch new" && --left === 0) events.push(late);
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: true, lost: false });
    expect(log.includes("delete old")).toBe(when === "at the delete");
    old.session.whenGone = () => undefined;
    rooms.delete(oldId);
    await expect(move.run()).rejects.toMatchObject({ lost: true });
    expect(titles(await move.run()).sort()).toEqual(["Late", "Secret one", "Secret two"]);
  });

  // late is a change that comes to this page, and right after it the room is burned.
  async function late(): Promise<void> {
    await post([["card.created", { cardId: card(3), columnId: column, title: "Late", after: null }]], BO);
    await old.session.load();
    rooms.delete(oldId);
  }

  it.each(["delete old", "events/batch new/events/batch"])("does not take the newest changes with it (after a failure at %s)", async (at) => {
    fault = (what) => (what === at ? { status: 507, code: "storage_full" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ lost: false });
    await late();
    fault = () => undefined;
    if (at === "delete old") await expect(move.run()).rejects.toMatchObject({ changed: false, lost: true, message: LOST });
    await expect(move.cancel()).rejects.toMatchObject({ changed: false, lost: true, message: LOST });
    const [first] = newRooms();
    const created = await move.run();
    expect(titles(created).sort()).toEqual(["Late", "Secret one", "Secret two"]);
    expect([...rooms.keys()]).toEqual([first, created.roomId]);
    expect(move.burnedElsewhere).toBe(true);
  });

  it("does not take a change of this page with it that was never stored", async () => {
    fault = (what) => (what === "delete old" ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn" });
    old.session.whenGone = () => undefined; // as the dialog of the move does
    rooms.delete(oldId);
    await old.session.send("card.created", { cardId: card(4), columnId: column, title: "Not sent", after: null });
    await expect(move.run()).rejects.toMatchObject({ lost: true });
    expect(titles(await move.run())).toContain("Not sent");
  });

  it("before the board is copied once more: the page still has it", async () => {
    let first = true;
    after = (what) => {
      if (what.startsWith("events/batch new") && first) work(oldId);
      if (what === "delete new") rooms.delete(oldId);
      first &&= !what.startsWith("events/batch new");
    };
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ changed: true, lost: false });
    await expect(move.run()).rejects.toMatchObject({ step: "plan", changed: false, lost: true, message: LOST });
    await expect(move.cancel()).rejects.toMatchObject({ lost: true });
    const created = await move.run();
    expect(titles(created)).toEqual(["Secret one", "Secret two"]);
    expect(move.burnedElsewhere).toBe(true);
  });
});

describe("the time of the old room that changes during the move", () => {
  // days sets the time as another owner does. heard: the message about it comes to this page, too.
  const days = (n: number, heard = false): void => {
    const room = rooms.get(oldId);
    if (room) Object.assign(room, { days: n, used: ++clock });
    if (heard) old.session.handleRoom({ expiresAt: clock + n * DAY_MS, inactivityDays: n, webConnectorActive: false, webConnectorSince: null });
  };

  it("goes with the board, also when this page has not heard of it", async () => {
    after = (what) => {
      if (what.startsWith("events/batch new")) days(180);
    };
    const { roomId, session } = await newMove().run();
    expect([rooms.get(roomId)?.days, session.info.inactivityDays]).toEqual([180, 180]);
    expect(log.slice(-2)).toEqual(["patch new", "delete old"]);
  });

  it("goes with the board when it comes right before the burn", async () => {
    after = (what) => {
      if (what === "read old/events" && log.includes("events/batch new")) days(7, true);
    };
    const { roomId } = await newMove().run();
    expect(rooms.get(roomId)?.days).toBe(7);
    expect(log.slice(-2)).toEqual(["delete old", "patch new"]);
  });

  it("does not undo a finished move when the server refuses the last one", async () => {
    after = (what) => {
      if (what === "delete old") {
        days(7, true);
        fault = (x) => (x === "patch new" ? { status: 503, code: "storage_unavailable" } : undefined);
      }
    };
    const move = newMove();
    const { roomId } = await move.run();
    expect([...rooms.keys()]).toEqual([roomId]);
    expect(getRoom(oldId)).toBeNull();
    expect(move.timeLost).toBe(true);
  });

  it("does not burn the old room before the new one has it", async () => {
    let n = 0;
    after = (what) => {
      if (what.startsWith("events/batch new")) days(180);
    };
    fault = (what) => (what === "patch new" && ++n === 2 ? { status: 503, code: "storage_unavailable" } : undefined);
    const move = newMove();
    await expect(move.run()).rejects.toMatchObject({ step: "burn", changed: false, lost: false });
    expect(log).not.toContain("delete old");
    expect(rooms.get((await move.run()).roomId)?.days).toBe(180);
    expect(move.timeLost).toBe(false);
  });
});

it("the payloads of the copy are by the person who moves the board", async () => {
  const created = await newMove().run();
  const key = await importKey(created.ownerLink.key);
  const by = new Set<string>();
  for (const e of rooms.get(created.roomId)!.events) by.add(((await decryptEnvelope(key, created.roomId, e)) as Payload).by);
  expect([...by]).toEqual([created.session.memberId]);
});
