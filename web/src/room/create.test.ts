// @vitest-environment node
// node env because the test seals real blobs with WebCrypto (jsdom-realm Uint8Array breaks
// Node's crypto; see docs/CONVENTIONS.md §Gotchas).
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../api/client";
import { messageFor } from "../api/messages";
import { b64u, fromB64u } from "../crypto/b64u";
import { importKey } from "../crypto/aead";
import { parseLink } from "../crypto/link";
import { deriveLinkSecret, hashSecret } from "../crypto/secrets";
import { decryptEnvelope } from "../model/codec";
import type { Envelope } from "../model/types";
import { RoomCreator } from "./create";
import type { CreateInput } from "./create";
import { getRoom } from "../device/rooms";

// stubStorage installs an in-memory localStorage (node env has none) and returns the map.
function stubStorage(): Map<string, string> {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  });
  return mem;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

type FailStep = "create" | "open" | "send1" | "send2";

// fakeServer is an in-memory server. It authenticates exactly like the real one: hash the bearer
// secret and look it up among the stored credential hashes.
function fakeServer(opts: { failAt?: FailStep; rejectPost?: number; roomFull?: string; down?: { value: boolean }; password?: string } = {}) {
  const rooms = new Map<string, { hashes: Record<string, string>; linkVersion: number; events: Envelope[] }>();
  const createdBodies: Array<{ secretHashes: Record<string, string>; linkVersion?: number; createPassword?: string }> = [];
  // down: the server cannot store events (503), as during an outage. The test flips it back.
  const down = opts.down ?? { value: false };
  let failed = false;
  let posts = 0;
  const maybeFail = (step: FailStep) => {
    if (opts.failAt === step && !failed) {
      failed = true;
      throw new Error(`injected failure at ${step}`);
    }
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as never) : undefined;
    const json = (status: number, obj: unknown) =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
    const err = (status: number, code: string, message: string) => json(status, { error: { code, message } });

    if (url === "/api/v1/rooms" && method === "POST") {
      maybeFail("create");
      const b = body as unknown as { secretHashes: Record<string, string>; linkVersion?: number; createPassword?: string };
      createdBodies.push(b);
      // A server with a room creation password (P3-14): missing or wrong → 403.
      if (opts.password !== undefined && b.createPassword !== opts.password) {
        return err(403, "create_password_required", "The room creation password is not correct.");
      }
      const roomId = `r${String(rooms.size).padStart(17, "0")}AAAA`; // 22 b64u chars
      rooms.set(roomId, { hashes: b.secretHashes, linkVersion: b.linkVersion ?? 0, events: [] });
      return json(201, { roomId });
    }
    const m = /^\/api\/v1\/rooms\/([^/?]+)(\/events|\/snapshot)?(\?.*)?$/.exec(url);
    if (m === null) return err(404, "not_found", "not found");
    const roomId = m[1] ?? "";
    const room = rooms.get(roomId);
    if (room === undefined) return err(404, "room_not_found", "room not found");
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
    const bearer = auth.replace(/^Bearer /, "");
    let role: string | undefined;
    if (bearer !== "") {
      const h = await hashSecret(fromB64u(bearer));
      role = Object.keys(room.hashes).find((r) => room.hashes[r] === h);
    }
    if (role === undefined) return err(401, "unauthorized", "missing or invalid credential");

    if (m[2] === "/events" && method === "POST") {
      if (role === "view") return err(403, "forbidden", "no");
      if (down.value) return err(503, "storage_unavailable", "storage unavailable");
      posts += 1;
      if (opts.roomFull !== undefined) return err(507, "room_full", opts.roomFull);
      if (opts.rejectPost === posts) return err(507, "storage_full", "storage full");
      maybeFail(posts === 1 ? "send1" : "send2");
      const b = body as unknown as { id: string; blob: string };
      const existing = room.events.find((e) => e.id === b.id);
      if (existing) return json(200, { seq: existing.seq, ts: existing.ts });
      const seq = room.events.length + 1;
      room.events.push({ seq, id: b.id, actor: `link:${role}`, ts: 1000 + seq, blob: b.blob });
      return json(201, { seq, ts: 1000 + seq });
    }
    if (m[2] === "/events" && method === "GET") {
      const u = new URL(`http://x${url}`);
      const after = Number(u.searchParams.get("after") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 500);
      return json(200, {
        events: room.events.filter((e) => e.seq > after).slice(0, limit),
        lastSeq: room.events.length,
      });
    }
    if (m[2] === "/snapshot" && method === "GET") {
      return json(200, { upToSeq: 0, blob: null }); // no snapshot yet (P1-12)
    }
    if (method === "GET") {
      maybeFail("open");
      return json(200, {
        roomId,
        role,
        createdAt: 1,
        lastActivityAt: 1,
        expiresAt: 2,
        inactivityDays: 30,
        webConnectorActive: false,
        limits: { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20, maxRoomSize: 52428800 },
        sizeBytes: 0,
      });
    }
    return err(404, "not_found", "not found");
  }) as unknown as typeof fetch;
  return { fetchFn, rooms, createdBodies, down };
}

const INPUT = { roomName: "Uni project", displayName: "Ana", origin: "http://localhost:8080" };

// runCreator runs a creator against the fake server and returns everything for assertions.
async function runCreator(server: ReturnType<typeof fakeServer>, input: CreateInput = INPUT) {
  const creator = new RoomCreator(input, { api: new ApiClient({ fetchFn: server.fetchFn }) });
  const created = await creator.run();
  return { creator, created };
}

describe("RoomCreator.run", () => {
  it("starts with the given columns and the given member id when a board moves in", async () => {
    stubStorage();
    const server = fakeServer();
    const columns = [{ columnId: "colcolcolco", title: "Ideas", done: false }, { columnId: "locolocoloc", title: "Shipped", done: true }];
    const { created } = await runCreator(server, { ...INPUT, columns, memberId: "anaanaanaan" });
    const { state, memberId } = created.session;
    expect(state.columns).toEqual(columns.map((c) => ({ ...c, limit: null, cards: [] })));
    expect([memberId, Object.keys(state.members), getRoom(created.roomId)?.memberId]).toEqual(["anaanaanaan", ["anaanaanaan"], "anaanaanaan"]);
  });

  it("tells the room and its owner secret as soon as the server has it", async () => {
    stubStorage();
    const server = fakeServer({ rejectPost: 1 });
    const creator = new RoomCreator(INPUT, { api: new ApiClient({ fetchFn: server.fetchFn }) });
    expect(creator.room).toBeNull();
    await expect(creator.run()).rejects.toMatchObject({ code: "storage_full" });
    const { ownerLink, roomId } = await creator.run();
    expect(creator.room).toEqual({ roomId, secret: ownerLink.secret });
  });

  it("preserves the configured size if the initial room event is too large", async () => {
    stubStorage();
    const roomFull = "This room has reached its size limit (1 MB). No more changes can be saved.";
    const server = fakeServer({ roomFull });
    await expect(runCreator(server)).rejects.toMatchObject({ name: "ApiError", status: 507, code: "room_full", message: roomFull });
    expect(getRoom([...server.rooms.keys()][0]!)).toBeNull();
  });

  it.each([1, 2])("a refusal of initial post %i never saves an incomplete room and retry resumes", async (rejectPost) => {
    stubStorage();
    const server = fakeServer({ rejectPost });
    const creator = new RoomCreator(INPUT, { api: new ApiClient({ fetchFn: server.fetchFn }) });
    await expect(creator.run()).rejects.toMatchObject({ code: "storage_full" });
    const id = [...server.rooms.keys()][0]!;
    expect(getRoom(id)).toBeNull();
    expect(server.rooms.get(id)?.events).toHaveLength(rejectPost - 1);
    const created = await creator.run();
    expect(created.roomId).toBe(id);
    expect(server.rooms.size).toBe(1);
    expect(server.rooms.get(id)?.events).toHaveLength(2);
    expect(getRoom(id)?.joined).toBe(true);
    created.session.stop();
  });

  it.each(["http://[::1]:8080", "http://my_board.localhost:8080"])("creates a room at %s", async (origin) => {
    stubStorage();
    const server = fakeServer();
    const { created } = await runCreator(server, { ...INPUT, origin });
    expect(created.links.owner.startsWith(`${origin}/r/${created.roomId}#k=`)).toBe(true);
    expect(created.saved).toBe(true);
    created.session.stop();
  });

  it("an address that cannot stand in a link is refused before the server makes a room", async () => {
    stubStorage();
    const server = fakeServer();
    await expect(runCreator(server, { ...INPUT, origin: "http://board.lan.:8080" })).rejects.toMatchObject({ code: "bad_origin" });
    expect(server.createdBodies).toEqual([]);
    expect(messageFor("bad_origin")).toContain("another address");
  });

  it("creates one room and two events in order with the default columns and names", async () => {
    stubStorage();
    const server = fakeServer();
    const { created } = await runCreator(server);

    expect(server.rooms.size).toBe(1);
    const room = [...server.rooms.values()][0];
    expect(room?.events.length).toBe(2);
    expect(room?.events[0]?.seq).toBe(1);
    expect(room?.events[1]?.seq).toBe(2);
    expect(room?.events[0]?.actor).toBe("link:owner");

    // Decrypt both events with the owner link's key.
    const ownerLink = parseLink(created.links.owner);
    const key = await importKey(ownerLink.key);
    const p1 = await decryptEnvelope(key, created.roomId, room?.events[0] as Envelope);
    const p2 = await decryptEnvelope(key, created.roomId, room?.events[1] as Envelope);
    expect(p1.type).toBe("room.created");
    expect(p1.data.name).toBe("Uni project");
    expect(p1.data.columns).toEqual([
      { columnId: expect.any(String), title: "To do", done: false },
      { columnId: expect.any(String), title: "Doing", done: false },
      { columnId: expect.any(String), title: "Done", done: true },
    ]);
    expect(p2.type).toBe("member.joined");
    expect(p2.data.name).toBe("Ana");
    expect(p2.data.kind).toBe("human");
    expect(p1.by).toBe(p2.data.memberId);

    // The three links share the key and have different secrets; the hashes sent are theirs.
    const view = parseLink(created.links.view);
    const edit = parseLink(created.links.edit);
    expect(b64u(view.key)).toBe(b64u(ownerLink.key));
    const secrets = [view.secret, edit.secret, ownerLink.secret].map(b64u);
    expect(new Set(secrets).size).toBe(3);
    const hashes = server.createdBodies[0]?.secretHashes ?? {};
    expect(hashes.view).toBe(await hashSecret(view.secret));
    expect(hashes.edit).toBe(await hashSecret(edit.secret));
    expect(hashes.owner).toBe(await hashSecret(ownerLink.secret));
    expect(created.roomId).toBe(ownerLink.roomId);
    expect(created.session.state.columns.map((c) => c.title)).toEqual(["To do", "Doing", "Done"]);

    // P2-03: the request carries linkVersion 1 and the edit/view secrets are the ones derived
    // from the owner secret (PROTOCOL.md §2), so the owner link rebuilds every link.
    expect(server.createdBodies[0]?.linkVersion).toBe(1);
    expect(b64u(edit.secret)).toBe(b64u(await deriveLinkSecret(ownerLink.secret, "edit", 1)));
    expect(b64u(view.secret)).toBe(b64u(await deriveLinkSecret(ownerLink.secret, "view", 1)));

    // P2-03: the owner record was saved on this device with joined:true.
    expect(created.saved).toBe(true);
    const rec = getRoom(created.roomId);
    expect(rec).not.toBeNull();
    expect(rec?.role).toBe("owner");
    expect(rec?.link).toBe(created.links.owner);
    expect(rec?.host).toBe("http://localhost:8080");
    expect(rec?.name).toBe("Uni project");
    expect(rec?.memberName).toBe("Ana");
    expect(rec?.joined).toBe(true);
    expect(rec?.ownerKeySaved).toBe(false);
    expect(rec?.memberId).toBe(created.session.memberId);
  });

  it("P2-03: storage failing → creation still resolves, saved=false, no record", async () => {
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
    const server = fakeServer();
    const { created } = await runCreator(server);
    expect(server.rooms.size).toBe(1);
    expect(created.saved).toBe(false);
    expect(getRoom(created.roomId)).toBeNull();
    expect(created.session.state.name).toBe("Uni project");
  });

  for (const step of ["create", "open"] as FailStep[]) {
    it(`fails at ${step}, then run() again still creates exactly one room and two events`, async () => {
      const server = fakeServer({ failAt: step });
      const creator = new RoomCreator(INPUT, { api: new ApiClient({ fetchFn: server.fetchFn }) });
      await expect(creator.run()).rejects.toMatchObject({ code: "network" }); // the client wraps fetch rejections
      const created = await creator.run();
      expect(server.rooms.size).toBe(1);
      const room = [...server.rooms.values()][0];
      expect(room?.events.length).toBe(2);
      expect(room?.events[0]?.seq).toBe(1);
      expect(created.session.state.name).toBe("Uni project");
    });
  }

  // P2-02: a transient failure of a first event is retried by the pending queue with the same
  // event id until the server stores it, so run() succeeds and never stores a duplicate.
  for (const step of ["send1", "send2"] as FailStep[]) {
    it(`a transient failure at ${step} is retried: run() succeeds with one room and two events`, async () => {
      const server = fakeServer({ failAt: step });
      const creator = new RoomCreator(INPUT, { api: new ApiClient({ fetchFn: server.fetchFn }) });
      const created = await creator.run();
      expect(server.rooms.size).toBe(1);
      const room = [...server.rooms.values()][0];
      expect(room?.events.length).toBe(2);
      expect(room?.events[0]?.seq).toBe(1);
      expect(room?.events[1]?.seq).toBe(2);
      expect(created.session.state.name).toBe("Uni project");
      expect(created.session.state.columns.map((c) => c.title)).toEqual(["To do", "Doing", "Done"]);
    });
  }
});

describe("RoomCreator retry after a flush timeout (P2-FIX-03b)", () => {
  it("a flush timeout, then Try again with the server back, creates one room", async () => {
    stubStorage();
    const down = { value: true };
    const server = fakeServer({ down });
    const creator = new RoomCreator(INPUT, {
      api: new ApiClient({ fetchFn: server.fetchFn }),
      flushTimeoutMs: 200,
    });
    await expect(creator.run()).rejects.toMatchObject({
      // "Cannot reach the server." and not "This change is not valid": nothing refused the room's name.
      code: "network",
    });
    expect(server.rooms.size).toBe(1);
    expect([...server.rooms.values()][0]?.events.length).toBe(0); // nothing was stored

    down.value = false;
    // Fake clock for the retry: its 200 ms flush deadline cannot run out while a busy machine
    // derives the links and posts, so only the queue's drain ends the wait (P2-FIX-26).
    vi.useFakeTimers();
    try {
      const created = await creator.run(); // the same creator, as the "Try again" button does
      expect(server.rooms.size).toBe(1); // no second room
      const room = [...server.rooms.values()][0];
      expect(room?.events.map((e) => e.seq)).toEqual([1, 2]); // exactly the two first events
      expect(created.saved).toBe(true);
      expect(getRoom(created.roomId)).not.toBeNull();
      expect(created.session.state.name).toBe("Uni project");
      created.session.stop(); // no retry timer or confirm timer outlives the test
    } finally {
      vi.useRealTimers();
    }
  });

  it("P3-14: a 403 password answer, then run(password) creates one room; the password is not kept", async () => {
    const mem = stubStorage();
    const password = "пароль-🔑";
    const server = fakeServer({ password });
    const creator = new RoomCreator(INPUT, { api: new ApiClient({ fetchFn: server.fetchFn }) });
    await expect(creator.run()).rejects.toMatchObject({ status: 403, code: "create_password_required" });
    expect(server.rooms.size).toBe(0);
    const created = await creator.run(password);
    expect(server.rooms.size).toBe(1);
    expect(created.roomId).toBe([...server.rooms.keys()][0]);
    expect(server.createdBodies.map((b) => b.createPassword)).toEqual([undefined, password]);
    // The password stays only in the call: not on the creator, not in device storage.
    expect(Object.values(creator).some((v) => typeof v === "string" && v.includes("пароль"))).toBe(false);
    for (const v of mem.values()) expect(v).not.toContain("пароль");
  });
});
