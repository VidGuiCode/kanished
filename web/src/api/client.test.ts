import { describe, expect, it, vi } from "vitest";
import { b64u } from "../crypto/b64u";
import { ApiClient, ApiError } from "./client";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA"; // 22 b64u chars, valid room id
const SECRET = new Uint8Array(32).fill(7);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function errorResponse(status: number, code: string, message = "m"): Response {
  return jsonResponse(status, { error: { code, message } });
}

function roomInfo(over: Record<string, unknown> = {}) {
  return {
    roomId: ROOM,
    role: "edit",
    createdAt: 1,
    lastActivityAt: 2,
    expiresAt: 3,
    inactivityDays: 30,
    webConnectorActive: false,
    limits: { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20, maxRoomSize: 52428800 },
    sizeBytes: 100,
    ...over,
  };
}

function envelope(seq: number) {
  return { seq, id: "AAAAAAAAAAAAAAAAAAAAAA", actor: "link:edit", ts: 5, blob: "AQxx" };
}

type Call = { url: string; init: RequestInit };

function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  });
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

describe("ApiClient request building", () => {
  it("sends the bearer secret, JSON content type and the safe fetch options", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo()));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.getRoom(ROOM);
    const init = calls[0]?.init ?? {};
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}`);
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect(init.redirect).toBe("error");
    expect(typeof init.signal).toBe("object");
  });

  it("omits Authorization without a secret and sets Content-Type with a body", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    await api.createRoom({ view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) });
    const init = calls[0]?.init ?? {};
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({ secretHashes: { view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) } });
    expect(calls[0]?.url).toBe("/api/v1/rooms");
  });

  it("uses baseUrl when given", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo()));
    const api = new ApiClient({ secret: SECRET, fetchFn, baseUrl: "https://example.com/api/v1" });
    await api.getRoom(ROOM);
    expect(calls[0]?.url).toBe(`https://example.com/api/v1/rooms/${ROOM}`);
  });

  it("sends only after and limit as query parameters", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { events: [], lastSeq: 0 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.getEvents(ROOM, 7, 50);
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/events?after=7&limit=50`);
  });

  it("throws before fetching on an invalid room id", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo()));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom("short")).rejects.toMatchObject({ code: "bad_request", status: 0 });
    await expect(api.getEvents("nope!!", 0)).rejects.toBeInstanceOf(ApiError);
    expect(calls.length).toBe(0);
  });
});

describe("ApiClient methods", () => {
  it("createRoom returns the roomId of a 201", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(201, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    const hashes = { view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) };
    await expect(api.createRoom(hashes)).resolves.toBe(ROOM);
  });

  it("createRoom rejects a malformed hash before any request", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    await expect(
      api.createRoom({ view: "v", edit: "b".repeat(64), owner: "c".repeat(64) }),
    ).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(
      api.createRoom({ view: "A".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) }),
    ).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls.length).toBe(0);
  });

  it("createRoom sends linkVersion only when given, and rejects values outside 0/1", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    const hashes = { view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) };
    await api.createRoom(hashes);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ secretHashes: hashes }); // omitted → no field
    await api.createRoom(hashes, 0);
    expect(JSON.parse(String(calls[1]?.init?.body)).linkVersion).toBe(0);
    await api.createRoom(hashes, 1);
    expect(JSON.parse(String(calls[2]?.init?.body)).linkVersion).toBe(1);
    await expect(api.createRoom(hashes, 2)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.createRoom(hashes, -1)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.createRoom(hashes, 1.5)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls.length).toBe(3); // the invalid calls never reached the network
  });

  it("createRoom sends createPassword only when non-empty, unchanged (P3-14)", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    const hashes = { view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) };
    await api.createRoom(hashes, 1);
    expect("createPassword" in JSON.parse(String(calls[0]?.init?.body))).toBe(false);
    await api.createRoom(hashes, 1, "");
    expect("createPassword" in JSON.parse(String(calls[1]?.init?.body))).toBe(false);
    await api.createRoom(hashes, 1, " пароль-🔑 ");
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ secretHashes: hashes, linkVersion: 1, createPassword: " пароль-🔑 " });
    // The password goes in the body only: never in the URL or a header.
    expect(calls[2]?.url).toBe("/api/v1/rooms");
    expect(JSON.stringify(calls[2]?.init?.headers)).not.toContain("пароль");
  });

  it("createRoom maps 403 create_password_required to an ApiError with the server's message", async () => {
    const { fetchFn } = fakeFetch(() => errorResponse(403, "create_password_required", "The room creation password is not correct."));
    const api = new ApiClient({ fetchFn });
    const hashes = { view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) };
    await expect(api.createRoom(hashes, 1, "wrong")).rejects.toMatchObject({
      status: 403,
      code: "create_password_required",
      message: "The room creation password is not correct.",
    });
  });

  it("getRoom accepts a room info with and without linkVersions", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo({ linkVersions: { view: 1, edit: 1 } })));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const info = await api.getRoom(ROOM);
    expect(info.linkVersions).toEqual({ view: 1, edit: 1 });
    const { fetchFn: f2 } = fakeFetch(() => jsonResponse(200, roomInfo()));
    const api2 = new ApiClient({ secret: SECRET, fetchFn: f2 });
    expect((await api2.getRoom(ROOM)).linkVersions).toBeUndefined();
  });

  it("getRoom accepts an omitted limits field from older servers but rejects malformed limits", async () => {
    const legacy = fakeFetch(() => jsonResponse(200, roomInfo({ limits: undefined })));
    expect((await new ApiClient({ fetchFn: legacy.fetchFn }).getRoom(ROOM)).limits).toBeUndefined();
    const malformed = fakeFetch(() => jsonResponse(200, roomInfo({ limits: { ...roomInfo().limits, maxCardsPerRoom: "3" } })));
    await expect(new ApiClient({ fetchFn: malformed.fetchFn }).getRoom(ROOM)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("getRoom validates the room info shape", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { roomId: ROOM, role: "edit" }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ code: "bad_response", status: 200 });
  });

  it("getRoom parses formatVersion: missing means 1, 0 and \"1\" are refused", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo({ formatVersion: 2 })));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    expect((await api.getRoom(ROOM)).formatVersion).toBe(2);
    for (const bad of [0, -1, 1.5, "1", null]) {
      const { fetchFn: f } = fakeFetch(() => jsonResponse(200, roomInfo({ formatVersion: bad })));
      const a = new ApiClient({ secret: SECRET, fetchFn: f });
      await expect(a.getRoom(ROOM), String(bad)).rejects.toMatchObject({ code: "bad_response" });
    }
  });

  it("postEvent maps 201 to existed:false and 200 to existed:true", async () => {
    const { calls, fetchFn } = fakeFetch((c) =>
      c.init.method === "POST" && calls.length === 1 ? jsonResponse(201, { seq: 1, ts: 9 }) : jsonResponse(200, { seq: 1, ts: 9 }),
    );
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const first = await api.postEvent(ROOM, { id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "AQxx" });
    expect(first).toEqual({ seq: 1, ts: 9, existed: false });
    const retry = await api.postEvent(ROOM, { id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "AQxx" });
    expect(retry.existed).toBe(true);
  });

  it("getEvents validates envelopes and lastSeq", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { events: [envelope(1), { seq: "x" }], lastSeq: 1 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getEvents(ROOM, 0)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("getEvents returns a validated page", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { events: [envelope(1), envelope(2)], lastSeq: 2 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const page = await api.getEvents(ROOM, 0, 500);
    expect(page.events.length).toBe(2);
    expect(page.lastSeq).toBe(2);
  });

  it("replaceLink posts the hash and version and accepts 204", async () => {
    const { calls, fetchFn } = fakeFetch(() => new Response(null, { status: 204 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.replaceLink(ROOM, "edit", "a".repeat(64), 2);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/links/edit`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ secretHash: "a".repeat(64), version: 2 });
    // The address bar and the body never carry a secret.
    expect(calls[0]?.url).not.toContain("t=");

    await expect(api.replaceLink(ROOM, "owner" as "view", "a".repeat(64), 2)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.replaceLink(ROOM, "view", "abc", 2)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.replaceLink(ROOM, "view", "A".repeat(64), 2)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.replaceLink(ROOM, "view", "a".repeat(64), 0)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.replaceLink(ROOM, "view", "a".repeat(64), 1_000_001)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls.length).toBe(1); // the invalid calls never reached the network
  });

  it("getSnapshot returns null when blob is null", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { upToSeq: 0, blob: null }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getSnapshot(ROOM)).resolves.toBeNull();
  });

  it("getSnapshot returns the snapshot and its formatVersion (missing means 1)", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { upToSeq: 4, blob: "AQxx", formatVersion: 1 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getSnapshot(ROOM)).resolves.toEqual({ upToSeq: 4, blob: "AQxx", formatVersion: 1 });
    const { fetchFn: f2 } = fakeFetch(() => jsonResponse(200, { upToSeq: 4, blob: "AQxx" }));
    const api2 = new ApiClient({ secret: SECRET, fetchFn: f2 });
    await expect(api2.getSnapshot(ROOM)).resolves.toEqual({ upToSeq: 4, blob: "AQxx", formatVersion: 1 });
    const { fetchFn: f3 } = fakeFetch(() => jsonResponse(200, { upToSeq: 4, blob: "AQxx", formatVersion: 0 }));
    const api3 = new ApiClient({ secret: SECRET, fetchFn: f3 });
    await expect(api3.getSnapshot(ROOM)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("getSnapshot with before asks for the snapshot behind that position", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { upToSeq: 4, blob: null }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.getSnapshot(ROOM, 7);
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/snapshot?before=7`);
    await expect(api.getSnapshot(ROOM, 0)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls.length).toBe(1); // the invalid call never reached the network
  });

  it("putSnapshot sends PUT with all three fields and accepts 204", async () => {
    const { calls, fetchFn } = fakeFetch(() => new Response(null, { status: 204 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.putSnapshot(ROOM, { upToSeq: 1, blob: "AQxx", formatVersion: 1 });
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/snapshot`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ upToSeq: 1, blob: "AQxx", formatVersion: 1 });
    await expect(
      api.putSnapshot(ROOM, { upToSeq: 1, blob: "AQxx" } as unknown as { upToSeq: number; blob: string; formatVersion: number }),
    ).rejects.toMatchObject({ status: 0, code: "bad_request" });
  });
});

describe("ApiClient API tokens (P3-02)", () => {
  const TOKEN_ID = "tokenid0001"; // 11 base64url characters
  const row = (over: Record<string, unknown> = {}) => ({
    tokenId: TOKEN_ID,
    kind: "local",
    rights: "edit",
    nameBlob: "AQxx",
    createdAt: 10,
    lastUsedAt: null,
    ...over,
  });

  it("getRoom reads webConnectorSince: a number, null, or absent on an older server", async () => {
    for (const since of [1765238400000, null]) {
      const { fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo({ webConnectorActive: since !== null, webConnectorSince: since })));
      const info = await new ApiClient({ secret: SECRET, fetchFn }).getRoom(ROOM);
      expect(info.webConnectorSince).toBe(since);
    }
    const { fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo()));
    expect((await new ApiClient({ secret: SECRET, fetchFn }).getRoom(ROOM)).webConnectorSince).toBeUndefined();
    const bad = fakeFetch(() => jsonResponse(200, roomInfo({ webConnectorSince: "yesterday" })));
    await expect(new ApiClient({ secret: SECRET, fetchFn: bad.fetchFn }).getRoom(ROOM)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("listTokens sends GET with the bearer secret and returns the validated rows", async () => {
    const tokens = [
      row(),
      row({ tokenId: "tokenid0002", kind: "web", rights: "read", lastUsedAt: 99, createdBy: { role: "edit", linkVersion: 2 } }),
    ];
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { tokens }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    expect(await api.listTokens(ROOM)).toEqual(tokens);
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/tokens`);
    expect(calls[0]?.init.method).toBe("GET");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("listTokens refuses an unknown shape with bad_response", async () => {
    const bad: unknown[] = [
      {},
      { tokens: "none" },
      { tokens: [row({ kind: "burn" })] },
      { tokens: [row({ rights: "burn" })] },
      { tokens: [row({ tokenId: "short" })] },
      { tokens: [row({ lastUsedAt: "never" })] },
      { tokens: [row({ nameBlob: 5 })] },
      { tokens: [row({ createdBy: { role: "view", linkVersion: 1 } })] },
      { tokens: [row({ createdBy: { role: "edit" } })] },
    ];
    for (const body of bad) {
      const { fetchFn } = fakeFetch(() => jsonResponse(200, body));
      await expect(new ApiClient({ secret: SECRET, fetchFn }).listTokens(ROOM)).rejects.toMatchObject({ code: "bad_response" });
    }
  });

  it("createToken posts exactly the four fields and returns the token id of a 201", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { tokenId: TOKEN_ID }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const body = { secretHash: "a".repeat(64), kind: "web" as const, rights: "read" as const, nameBlob: "AQxx" };
    // A field the type does not know never reaches the server (tokens have no burn right, OQ-10).
    const res = await api.createToken(ROOM, { ...body, burn: true } as typeof body);
    expect(res).toEqual({ tokenId: TOKEN_ID });
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/tokens`);
    expect(calls[0]?.init.method).toBe("POST");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect((calls[0]?.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(body);
  });

  it("createToken refuses a bad body before any request and a bad answer as bad_response", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { tokenId: "short" }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const good = { secretHash: "a".repeat(64), kind: "local" as const, rights: "edit" as const, nameBlob: "AQxx" };
    await expect(api.createToken(ROOM, { ...good, secretHash: "abc" })).rejects.toMatchObject({ status: 0, code: "bad_request" });
    await expect(api.createToken(ROOM, { ...good, kind: "burn" as "local" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(api.createToken(ROOM, { ...good, rights: "burn" as "edit" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(api.createToken(ROOM, { ...good, nameBlob: "" })).rejects.toMatchObject({ code: "bad_request" });
    expect(calls).toHaveLength(0);
    await expect(api.createToken(ROOM, good)).rejects.toMatchObject({ status: 201, code: "bad_response" });
    // A 200 is not the documented answer.
    const ok200 = fakeFetch(() => jsonResponse(200, { tokenId: TOKEN_ID }));
    await expect(new ApiClient({ secret: SECRET, fetchFn: ok200.fetchFn }).createToken(ROOM, good)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("createToken maps the server's refusals to their codes and messages", async () => {
    const good = { secretHash: "a".repeat(64), kind: "web" as const, rights: "edit" as const, nameBlob: "AQxx" };
    const limit = fakeFetch(() => errorResponse(403, "token_limit_reached", "This room already has 20 API tokens."));
    await expect(new ApiClient({ secret: SECRET, fetchFn: limit.fetchFn }).createToken(ROOM, good)).rejects.toMatchObject({
      status: 403,
      code: "token_limit_reached",
    });
    const owner = fakeFetch(() => errorResponse(403, "forbidden", "Only the owner can create a web connector token."));
    await expect(new ApiClient({ secret: SECRET, fetchFn: owner.fetchFn }).createToken(ROOM, good)).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Only the owner can create a web connector token.",
    });
  });

  it("deleteRoom sends DELETE for the room, without a body, and tells the server's refusals", async () => {
    const answers = [() => new Response(null, { status: 204 }), () => errorResponse(403, "forbidden"), () => errorResponse(500, "files_remain")];
    const { calls, fetchFn } = fakeFetch(() => answers.shift()?.() ?? errorResponse(404, "room_not_found"));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.deleteRoom(ROOM)).resolves.toBeUndefined();
    expect([calls[0]?.url, calls[0]?.init.method, calls[0]?.init.body]).toEqual([`/api/v1/rooms/${ROOM}`, "DELETE", undefined]);
    await expect(api.deleteRoom(ROOM)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(api.deleteRoom(ROOM)).rejects.toMatchObject({ status: 500, code: "files_remain" });
    await expect(api.deleteRoom(ROOM)).rejects.toMatchObject({ status: 404, code: "room_not_found" });
    await expect(api.deleteRoom("../x")).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls).toHaveLength(4);
  });

  it("deleteRoom with ifLastSeq asks for the deletion only at that event, and 409 says that there is a newer one", async () => {
    const { calls, fetchFn } = fakeFetch(() => errorResponse(409, "conflict"));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.deleteRoom(ROOM, 0)).rejects.toMatchObject({ status: 409, code: "conflict" });
    await expect(api.deleteRoom(ROOM, 42)).rejects.toMatchObject({ code: "conflict" });
    expect(calls.map((c) => c.url)).toEqual([`/api/v1/rooms/${ROOM}?ifLastSeq=0`, `/api/v1/rooms/${ROOM}?ifLastSeq=42`]);
    for (const bad of [-1, 1.5, Number.NaN]) await expect(api.deleteRoom(ROOM, bad)).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls).toHaveLength(2);
  });

  it("onGone hears that the room is gone before the call fails, and only from the server itself", async () => {
    const seen: string[] = [];
    const answers = [errorResponse(404, "room_not_found"), errorResponse(404, "not_found"), new Response("404 page not found", { status: 404 }), errorResponse(401, "unauthorized")];
    const { fetchFn } = fakeFetch(() => answers.shift() ?? errorResponse(500, "internal"));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    api.onGone = () => seen.push("gone");
    for (let i = 0; i < 5; i++) await api.listTokens(ROOM).catch((err: unknown) => seen.push((err as ApiError).code));
    expect(seen).toEqual(["gone", "room_not_found", "not_found", "bad_response", "unauthorized", "internal"]);
  });

  it("revokeToken sends DELETE for that token id and accepts 204", async () => {
    const { calls, fetchFn } = fakeFetch(() => new Response(null, { status: 204 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.revokeToken(ROOM, TOKEN_ID)).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/tokens/${TOKEN_ID}`);
    expect(calls[0]?.init.method).toBe("DELETE");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("revokeToken refuses a bad token id before any request and maps 404 to not_found", async () => {
    const { calls, fetchFn } = fakeFetch(() => errorResponse(404, "not_found"));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.revokeToken(ROOM, "../x")).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls).toHaveLength(0);
    await expect(api.revokeToken(ROOM, TOKEN_ID)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("ApiClient patchRoom (P4-02)", () => {
  const info = { roomId: ROOM, role: "owner", createdAt: 1, lastActivityAt: 2, expiresAt: 3, inactivityDays: 90, webConnectorActive: false, sizeBytes: 1 };

  it("sends the limit with the owner's secret and returns the new room info", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, info));
    await expect(new ApiClient({ secret: SECRET, fetchFn }).patchRoom(ROOM, 90)).resolves.toEqual(info);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}`);
    expect(calls[0]?.init.method).toBe("PATCH");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ inactivityDays: 90 });
  });

  it("maps a refusal to an ApiError and refuses an answer that is no room info", async () => {
    const refused = new ApiClient({ secret: SECRET, fetchFn: fakeFetch(() => errorResponse(400, "bad_request")).fetchFn });
    await expect(refused.patchRoom(ROOM, 8)).rejects.toMatchObject({ status: 400, code: "bad_request" });
    const odd = new ApiClient({ secret: SECRET, fetchFn: fakeFetch(() => jsonResponse(200, { ...info, expiresAt: "soon" })).fetchFn });
    await expect(odd.patchRoom(ROOM, 90)).rejects.toMatchObject({ code: "bad_response" });
  });
});

describe("ApiClient AI connection and list of boards", () => {
  const HASH = "a".repeat(64);
  const sealed = { wrapped: "AQw", mine: "AQm", list: "AQl" };
  const create = { room: ROOM, roomSecret: SECRET, connectionId: ROOM, tokenHash: HASH, ...sealed };
  const list = { room: ROOM, roomSecret: SECRET, list: "AQl" };
  const info = { connectionId: ROOM, version: 3, mine: "AQm", list: "AQl", lastUsedDay: "2026-12-23", signedIn: true };
  const TOKEN = "AAAAAAAAAAA";
  type Run = (api: ApiClient) => Promise<unknown>;

  // Every call, with what goes to the server. extra stands for what a caller must never send.
  const extra = { key: "no" };
  const calls: [string, Run, number, unknown, string, string, unknown][] = [
    ["createAiConnection", (a) => a.createAiConnection({ ...create, ...extra }), 201, { version: 1 }, "POST", "/ai-connection", { ...create, roomSecret: b64u(SECRET) }],
    ["getAiConnection", (a) => a.getAiConnection(), 200, info, "GET", "/ai-connection", undefined],
    ["replaceAiList", (a) => a.replaceAiList({ ifVersion: 1, list: "AQl", ...extra }), 200, { version: 2 }, "PUT", "/ai-connection", { ifVersion: 1, list: "AQl" }],
    ["replaceAiToken", (a) => a.replaceAiToken({ ifVersion: 1, tokenHash: HASH, ...sealed, ...extra }), 200, { version: 2 }, "POST", "/ai-connection/token", { ifVersion: 1, tokenHash: HASH, ...sealed }],
    ["replaceAiSecret", (a) => a.replaceAiSecret({ ifVersion: 1, newAuthHash: HASH, mine: "AQm", ...extra }), 200, { version: 2 }, "POST", "/ai-connection/secret", { ifVersion: 1, newAuthHash: HASH, mine: "AQm" }],
    ["deleteAiConnection", (a) => a.deleteAiConnection(), 204, undefined, "DELETE", "/ai-connection", undefined],
    ["deleteAiConnection of one version", (a) => a.deleteAiConnection(3), 204, undefined, "DELETE", "/ai-connection?ifVersion=3", undefined],
    ["createMyBoards", (a) => a.createMyBoards({ ...list, ...extra }), 201, { version: 1 }, "POST", "/my-boards", { ...list, roomSecret: b64u(SECRET) }],
    ["getMyBoards", (a) => a.getMyBoards(), 200, { version: 3, list: "AQl" }, "GET", "/my-boards", undefined],
    ["replaceMyBoards", (a) => a.replaceMyBoards({ ifVersion: 1, list: "AQl", ...extra }), 200, { version: 2 }, "PUT", "/my-boards", { ifVersion: 1, list: "AQl" }],
    ["replaceMyCode", (a) => a.replaceMyCode({ ifVersion: 1, newAuthHash: HASH, list: "AQl", ...extra }), 200, { version: 2 }, "POST", "/my-boards/code", { ifVersion: 1, newAuthHash: HASH, list: "AQl" }],
    ["deleteMyBoards", (a) => a.deleteMyBoards(), 204, undefined, "DELETE", "/my-boards", undefined],
    ["deleteMyBoards of one version", (a) => a.deleteMyBoards(3), 204, undefined, "DELETE", "/my-boards?ifVersion=3", undefined],
    ["setTokenRights", (a) => a.setTokenRights(ROOM, TOKEN, "read"), 204, undefined, "PATCH", `/rooms/${ROOM}/tokens/${TOKEN}`, { rights: "read" }],
  ];

  it.each(calls)("%s sends only its fields, with the secret in the header", async (_, run, status, answer, method, path, body) => {
    const { calls, fetchFn } = fakeFetch(() => (status === 204 ? new Response(null, { status }) : jsonResponse(status, answer)));
    await expect(run(new ApiClient({ secret: SECRET, fetchFn }))).resolves.toEqual(answer);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`/api/v1${path}`);
    expect(calls[0]?.init.method).toBe(method);
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
    expect(calls[0]?.init.body === undefined ? undefined : JSON.parse(String(calls[0].init.body))).toEqual(body);
  });

  it.each(calls)("%s refuses an answer in another form, and passes on the server's code", async (_, run, status) => {
    const wrong = fakeFetch(() => jsonResponse(status === 201 ? 201 : 200, { version: 0 }));
    await expect(run(new ApiClient({ secret: SECRET, fetchFn: wrong.fetchFn }))).rejects.toMatchObject({ code: "bad_response" });
    const conflict = fakeFetch(() => errorResponse(409, "conflict"));
    await expect(run(new ApiClient({ secret: SECRET, fetchFn: conflict.fetchFn }))).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("checks every field of a connection", async () => {
    const never = { ...info, lastUsedDay: null };
    const read = (answer: unknown): Promise<unknown> =>
      new ApiClient({ secret: SECRET, fetchFn: fakeFetch(() => jsonResponse(200, answer)).fetchFn }).getAiConnection();
    await expect(read(never)).resolves.toEqual(never);
    for (const bad of [
      { connectionId: "x" }, { version: 1.5 }, { version: "3" }, { mine: "" }, { mine: "a b" }, { list: null },
      { lastUsedDay: "2026-02-30" }, { lastUsedDay: undefined }, { lastUsedDay: 5 },
      { signedIn: undefined }, { signedIn: 1 },
    ]) {
      await expect(read({ ...info, ...bad })).rejects.toMatchObject({ code: "bad_response" });
    }
  });

  it("checks every field of a list of boards", async () => {
    for (const bad of [{ version: "3" }, { version: undefined }, { list: "" }, { list: "a b" }, { list: null }]) {
      const { fetchFn } = fakeFetch(() => jsonResponse(200, { version: 3, list: "AQl", ...bad }));
      await expect(new ApiClient({ secret: SECRET, fetchFn }).getMyBoards()).rejects.toMatchObject({ code: "bad_response" });
    }
  });

  it("refuses a bad value before any request", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, info));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    const token = { ifVersion: 1, tokenHash: HASH, ...sealed };
    const bad: Promise<unknown>[] = [
      api.createAiConnection({ ...create, room: "x" }),
      api.createAiConnection({ ...create, roomSecret: new Uint8Array(16) }),
      api.createAiConnection({ ...create, connectionId: "x" }),
      api.createAiConnection({ ...create, tokenHash: "A".repeat(64) }),
      api.createAiConnection({ ...create, wrapped: "" }),
      api.replaceAiList({ ifVersion: 0, list: "AQl" }),
      api.replaceAiList({ ifVersion: 1, list: "" }),
      api.replaceAiToken({ ...token, mine: "=" }),
      api.replaceAiSecret({ ifVersion: 1, newAuthHash: "x", mine: "AQm" }),
      api.deleteAiConnection(0),
      api.createMyBoards({ ...list, room: "x" }),
      api.createMyBoards({ ...list, roomSecret: new Uint8Array(16) }),
      api.createMyBoards({ ...list, list: "" }),
      api.replaceMyBoards({ ifVersion: 0, list: "AQl" }),
      api.replaceMyBoards({ ifVersion: 1, list: "a b" }),
      api.replaceMyCode({ ifVersion: 1, newAuthHash: "x", list: "AQl" }),
      api.replaceMyCode({ ifVersion: 1.5, newAuthHash: HASH, list: "AQl" }),
      api.replaceMyCode({ ifVersion: 1, newAuthHash: HASH, list: "" }),
      api.deleteMyBoards(0),
      api.setTokenRights(ROOM, "../x", "read"),
      api.setTokenRights(ROOM, TOKEN, "burn" as "read"),
    ];
    for (const b of bad) await expect(b).rejects.toMatchObject({ status: 0, code: "bad_request" });
    expect(calls).toEqual([]);
  });
});

describe("ApiClient for the sign-in page (P3-08c)", () => {
  const ASKED = { clientName: "Claude", redirectUri: "https://claude.ai/cb" };
  const client = (answer: () => Response) => {
    const { calls, fetchFn } = fakeFetch(answer);
    return { calls, api: new ApiClient({ fetchFn }) };
  };

  it("readSignIn passes the query on as it is, outside /api/v1 and without a secret", async () => {
    const { calls, api } = client(() => jsonResponse(200, ASKED));
    await expect(api.readSignIn("client_id=kc1_x&state=a%20b+c&state=")).resolves.toEqual(ASKED);
    expect(calls.map((c) => c.url)).toEqual(["/oauth/authorize/info?client_id=kc1_x&state=a%20b+c&state="]);
    expect(calls[0]?.init).toMatchObject({ method: "GET", headers: {} });
  });

  it("readSignIn takes an answer with an error for the app, which has no name", async () => {
    const { redirectUri } = ASKED;
    const { api } = client(() => jsonResponse(200, { redirectUri, redirectTo: `${redirectUri}?error=x` }));
    await expect(api.readSignIn("x")).resolves.toEqual({ clientName: "", redirectUri, redirectTo: `${redirectUri}?error=x` });
  });

  it.each([null, [], {}, { clientName: "x" }, { ...ASKED, clientName: 5 }, { ...ASKED, redirectUri: null }, { ...ASKED, redirectTo: 5 }])(
    "readSignIn refuses %j", async (answer) => {
      await expect(client(() => jsonResponse(200, answer)).api.readSignIn("x")).rejects.toMatchObject({ code: "bad_response" });
    });

  it("answerSignIn sends the token only with a yes, in the body", async () => {
    const { calls, api } = client(() => jsonResponse(200, { redirectTo: "https://claude.ai/cb?code=x" }));
    await expect(api.answerSignIn("a=b", "kan_ai_x")).resolves.toBe("https://claude.ai/cb?code=x");
    await api.answerSignIn("a=b", null);
    expect(calls.map((c) => c.url)).toEqual(["/oauth/consent", "/oauth/consent"]);
    expect(calls.map((c) => JSON.parse(String(c.init.body)) as unknown)).toEqual([
      { query: "a=b", decision: "allow", token: "kan_ai_x" },
      { query: "a=b", decision: "deny" },
    ]);
    expect(calls.map((c) => c.init.headers)).toEqual([{ "Content-Type": "application/json" }, { "Content-Type": "application/json" }]);
  });

  it.each([null, {}, { redirectTo: 5 }, { redirectUri: "https://claude.ai/cb", redirectTo: "https://claude.ai/cb?error=x" }])(
    "answerSignIn takes %j for no answer to the decision", async (answer) => {
      await expect(client(() => jsonResponse(200, answer)).api.answerSignIn("x", "t")).rejects.toMatchObject({ code: "bad_response" });
    });

  it("both pass the server's sentence on", async () => {
    const { api } = client(() => errorResponse(400, "bad_request"));
    await expect(api.readSignIn("x")).rejects.toMatchObject({ status: 400, code: "bad_request" });
    await expect(api.answerSignIn("x", null)).rejects.toMatchObject({ status: 400, code: "bad_request" });
  });
});

describe("ApiClient.postEventsBatch", () => {
  const events = [{ id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "AQxx" }, { id: "BBBBBBBBBBBBBBBBBBBBBA", blob: "AQyy" }];

  it("sends only id and blob of each event and returns the results in order", async () => {
    const results = [{ seq: 7, ts: 5 }, { seq: 3, ts: 4 }];
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { results }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.postEventsBatch(ROOM, events.map((e) => ({ ...e, text: "secret" })))).resolves.toEqual(results);
    expect(calls[0]?.url).toBe(`/api/v1/rooms/${ROOM}/events/batch`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ events });
    expect(calls[0]?.init.keepalive).toBe(false);
  });

  it.each([
    ["no results", {}], ["a result without ts", { results: [{ seq: 1, ts: 1 }, { seq: 2 }] }],
    ["fewer results than events", { results: [{ seq: 1, ts: 1 }] }],
  ])("refuses an answer with %s", async (_name, answer) => {
    const api = new ApiClient({ secret: SECRET, fetchFn: fakeFetch(() => jsonResponse(201, answer)).fetchFn });
    await expect(api.postEventsBatch(ROOM, events)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("sends nothing when an event has no blob", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { results: [] }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.postEventsBatch(ROOM, [{ id: events[0]?.id } as never])).rejects.toMatchObject({ code: "bad_request" });
    expect(calls).toEqual([]);
  });

  it("passes on a refusal with the seconds to wait", async () => {
    const { fetchFn } = fakeFetch(() => {
      const res = errorResponse(429, "rate_limited");
      res.headers.set("Retry-After", "5");
      return res;
    });
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.postEventsBatch(ROOM, events)).rejects.toMatchObject({ status: 429, code: "rate_limited", retryAfter: 5 });
  });
});

describe("ApiClient errors", () => {
  it.each([
    [429, "12", 12], [429, "0", 0], [429, null, undefined], [429, "2.5", undefined],
    [429, "-1", undefined], [429, "1s", undefined], [429, "99999999999999999999", undefined],
    [503, "12", undefined],
  ] as const)("reads Retry-After on HTTP %i with header %s for JSON and streams", async (status, header, retryAfter) => {
    const { fetchFn } = fakeFetch(() => {
      const res = errorResponse(status, "rate_limited");
      if (header !== null) res.headers.set("Retry-After", header);
      return res;
    });
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ status, retryAfter });
    await expect(api.openStream(ROOM, 0, new AbortController().signal)).rejects.toMatchObject({ status, retryAfter });
  });


  it("maps a JSON error body to ApiError(status, code, message)", async () => {
    const { fetchFn } = fakeFetch(() => errorResponse(404, "room_not_found", "room not found"));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ status: 404, code: "room_not_found", message: "room not found" });
  });

  it("maps an HTML error body to bad_response", async () => {
    const { fetchFn } = fakeFetch(() => new Response("<html>bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ status: 502, code: "bad_response" });
  });

  it("maps a rejected fetch to network", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ status: 0, code: "network" });
  });

  it("maps a timeout to timeout", async () => {
    const fetchFn = ((_url: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
      });
    }) as typeof fetch;
    const api = new ApiClient({ secret: SECRET, fetchFn, timeoutMs: 10 });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ status: 0, code: "timeout" });
  });

  it("maps a non-JSON 2xx body to bad_response", async () => {
    const { fetchFn } = fakeFetch(() => new Response("not json", { status: 200 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("maps an unexpected success status to bad_response", async () => {
    const { fetchFn } = fakeFetch(() => jsonResponse(200, { roomId: ROOM }));
    const api = new ApiClient({ fetchFn });
    await expect(
      api.createRoom({ view: "a".repeat(64), edit: "b".repeat(64), owner: "c".repeat(64) }),
    ).rejects.toMatchObject({ status: 200, code: "bad_response" });
  });
});

describe("ApiClient.withSecret", () => {
  it("returns a client with the secret and the same options", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, roomInfo()));
    const base = new ApiClient({ fetchFn, baseUrl: "/x", timeoutMs: 1234 });
    const authed = base.withSecret(SECRET);
    await authed.getRoom(ROOM);
    expect(calls[0]?.url).toBe(`/x/rooms/${ROOM}`);
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${b64u(SECRET)}`);
  });
});

describe("ApiClient timeouts and keepalive (P2-FIX-03b)", () => {
  it("a body that never ends times out with code timeout", async () => {
    const { fetchFn } = fakeFetch((c) => {
      const signal = c.init.signal as AbortSignal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = new ApiClient({ secret: SECRET, fetchFn, timeoutMs: 50 });
    await expect(api.getRoom(ROOM)).rejects.toMatchObject({ code: "timeout", status: 0 });
  });

  // streamed answers with a body whose pieces arrive ms apart; stall leaves it open at the end.
  function streamed(text: string, pieces: number, ms: number, stall = false) {
    return fakeFetch((c) => {
      const bytes = new TextEncoder().encode(text);
      const size = Math.ceil(bytes.length / pieces);
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          (c.init.signal as AbortSignal).addEventListener("abort", () => controller.error(new Error("aborted")));
        },
        async pull(controller) {
          await new Promise((r) => setTimeout(r, ms));
          if (at < bytes.length) controller.enqueue(bytes.slice(at, (at += size)));
          else if (stall) await new Promise(() => {});
          else controller.close();
        },
      });
      return new Response(body, { status: 200 });
    }).fetchFn;
  }

  it("a body that keeps arriving is read to its end, however long the whole takes", async () => {
    vi.useFakeTimers();
    try {
      const blob = "ü".repeat(2500); // some of its two-byte characters lie across two pieces
      const fetchFn = streamed(JSON.stringify({ upToSeq: 3, blob }), 10, 10_000);
      const api = new ApiClient({ secret: SECRET, fetchFn });
      const got = api.getSnapshot(ROOM);
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(got).resolves.toMatchObject({ upToSeq: 3, blob });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a body that stops arriving times out", async () => {
    vi.useFakeTimers();
    try {
      const api = new ApiClient({ secret: SECRET, fetchFn: streamed("{", 1, 10, true) });
      const got = expect(api.getSnapshot(ROOM)).rejects.toMatchObject({ code: "timeout", status: 0 });
      await vi.advanceTimersByTimeAsync(16_000);
      await got;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a snapshot or list upload has two minutes, other requests keep 15 s", async () => {
    vi.useFakeTimers();
    try {
      const { calls, fetchFn } = fakeFetch(() => new Promise<Response>(() => {}));
      const api = new ApiClient({ secret: SECRET, fetchFn });
      void api.putSnapshot(ROOM, { upToSeq: 1, blob: "AQxx", formatVersion: 1 }).catch(() => {});
      void api.createMyBoards({ room: ROOM, roomSecret: SECRET, list: "AQl" }).catch(() => {});
      void api.replaceMyBoards({ ifVersion: 1, list: "AQl" }).catch(() => {});
      void api.replaceMyCode({ ifVersion: 1, newAuthHash: "a".repeat(64), list: "AQl" }).catch(() => {});
      void api.getRoom(ROOM).catch(() => {});
      const aborted = (): boolean[] => calls.map((c) => (c.init.signal as AbortSignal).aborted);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(aborted()).toEqual([false, false, false, false, true]);
      await vi.advanceTimersByTimeAsync(105_000);
      expect(aborted()).toEqual([true, true, true, true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("postEvent sends keepalive for a body up to 60 000 characters", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { seq: 1, ts: 9 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.postEvent(ROOM, { id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "AQxx" });
    expect(calls[0]?.init.keepalive).toBe(true);
  });

  it("drops keepalive for an event body above 60 000 characters", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(201, { seq: 1, ts: 9 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.postEvent(ROOM, { id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "A".repeat(60_000) });
    expect(calls[0]?.init.keepalive).toBe(false);
  });

  it("getEvents never sends keepalive", async () => {
    const { calls, fetchFn } = fakeFetch(() => jsonResponse(200, { events: [], lastSeq: 0 }));
    const api = new ApiClient({ secret: SECRET, fetchFn });
    await api.getEvents(ROOM, 0);
    expect(calls[0]?.init.keepalive).toBe(false);
  });
});
