// A small server for the tests of device/ai.ts and the views above it (excluded from coverage like
// *.test.ts): boards with their tokens and sealed AI connections, by the rules of PROTOCOL.md §6.1,
// §6.4 and §6.6. A test can break any request and can close a tab in the middle of one.
import { ApiClient } from "../api/client";
import { fromB64u } from "../crypto/b64u";
import { hashSecret, newId } from "../crypto/secrets";

type Role = "view" | "edit" | "owner";

export interface FakeToken {
  tokenId: string;
  kind: string;
  rights: string;
  nameBlob: string;
  secretHash: string;
}

export interface FakeRoom {
  links: Map<string, Role>; // by hash of the secret
  tokens: FakeToken[];
  events: { id: string; blob: string }[];
}

export interface FakeRecord {
  connectionId: string;
  version: number;
  tokenHash: string;
  wrapped: string;
  mine: string;
  list: string;
  lastUsedDay: string | null;
}

// Fault breaks a request: "down": it never arrives. "lost": the server does it, but the answer never
// arrives. "late": the same, but the server does it only when the test calls arrive. "closed" and
// "closed-late": like "down" and "lost", and the tab is closed at that moment. Else the server answers
// with this error; done: it did the work all the same (a proxy that gave up waiting, for example).
export type Fault =
  | "down" | "lost" | "late" | "closed" | "closed-late"
  | { status: number; code: string; message?: string; done?: true };

export class FakeServer {
  readonly rooms = new Map<string, FakeRoom>();
  readonly records = new Map<string, FakeRecord>(); // by hash of auth
  readonly requests: string[] = []; // "METHOD /path", without a query
  arrive: () => Promise<unknown> = async () => {}; // does the last "late" request
  tokenLimit = 20;
  // before runs before a request is handled, for example to let another device be faster.
  before: (request: string) => void | Promise<void> = () => {};
  // fault says how the request breaks; n counts the requests from 0.
  fault: (request: string, n: number) => Fault | undefined = () => undefined;

  // client returns an ApiClient that talks to this server.
  client(): ApiClient {
    return new ApiClient({ fetchFn: ((url, init) => this.fetch(String(url), init ?? {})) as typeof fetch, timeoutMs: 3_600_000 });
  }

  async addRoom(roomId: string, links: Partial<Record<Role, Uint8Array>>): Promise<FakeRoom> {
    const room: FakeRoom = { links: new Map(), tokens: [], events: [] };
    for (const [role, secret] of Object.entries(links)) room.links.set(await hashSecret(secret), role as Role);
    this.rooms.set(roomId, room);
    return room;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    const [path = "", query] = url.replace("/api/v1", "").split("?");
    const request = `${init.method} ${path}`;
    const n = this.requests.push(request) - 1;
    await this.before(request);
    const fault = this.fault(request, n);
    if (fault === "down") throw new TypeError("failed to fetch");
    if (fault === "closed") return this.closeTab();
    const broken = typeof fault === "object" ? error(fault.status, fault.code, fault.message) : null;
    if (broken !== null && !(typeof fault === "object" && fault.done === true)) return broken;
    const bearer = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
    const auth = await hashSecret(fromB64u(bearer));
    const body = (init.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>;
    if (query !== undefined) body.ifVersion = Number(new URLSearchParams(query).get("ifVersion"));
    const handle = async (): Promise<Response> =>
      path.startsWith("/rooms/") ? this.room(request, auth, body) : this.record(request, auth, body);
    if (fault === "late") {
      this.arrive = handle;
      throw new TypeError("failed to fetch");
    }
    const answer = await handle();
    if (fault === "lost") throw new TypeError("failed to fetch");
    if (fault === "closed-late") return this.closeTab();
    return broken ?? answer;
  }

  // onClosed is resolved when a tab was closed in a request; the code in it waits for ever.
  onClosed: () => void = () => {};

  private closeTab(): Promise<never> {
    this.onClosed();
    return new Promise(() => {});
  }

  private room(request: string, auth: string, body: Record<string, unknown>): Response {
    const [, method, roomId, rest = "", tokenId] = /^(\w+) \/rooms\/([^/]+)\/(\w+)(?:\/(.+))?$/.exec(request) ?? [];
    const room = this.rooms.get(roomId ?? "");
    if (room === undefined) return error(404, "room_not_found");
    const role = room.links.get(auth);
    if (role === undefined) return error(401, "unauthorized");
    if (role === "view") return error(403, "forbidden");
    if (rest === "events") {
      room.events.push(body as { id: string; blob: string });
      return json(201, { seq: room.events.length, ts: 1 });
    }
    if (method === "GET") {
      return json(200, { tokens: room.tokens.map((t) => ({
        tokenId: t.tokenId, kind: t.kind, rights: t.rights, nameBlob: t.nameBlob, createdAt: 1, lastUsedAt: null,
      })) });
    }
    if (method === "POST") {
      if (role !== "owner") return error(403, "forbidden");
      if (room.tokens.length >= this.tokenLimit) return error(403, "token_limit_reached");
      const token = { tokenId: newId(8), ...body } as FakeToken;
      room.tokens.push(token);
      return json(201, { tokenId: token.tokenId });
    }
    const token = room.tokens.find((t) => t.tokenId === tokenId);
    if (method === "PATCH" && role !== "owner") return error(403, "forbidden");
    if (token === undefined) return error(404, "not_found");
    if (method === "PATCH") token.rights = String(body.rights);
    else room.tokens = room.tokens.filter((t) => t !== token);
    return new Response(null, { status: 204 });
  }

  private async record(request: string, auth: string, body: Record<string, unknown>): Promise<Response> {
    const rec = this.records.get(auth);
    // A token hash in use, also the one it replaces, is a conflict.
    const inUse = [...this.records.values()].some((x) => x.tokenHash === body.tokenHash);
    if (request === "POST /ai-connection") {
      if (rec !== undefined || inUse) return error(409, "conflict");
      const proof = this.rooms.get(String(body.room))?.links.get(await hashSecret(fromB64u(String(body.roomSecret))));
      if (proof !== "owner") return error(403, "forbidden");
      const { connectionId, tokenHash, wrapped, mine, list } = body as unknown as FakeRecord;
      this.records.set(auth, { connectionId, tokenHash, wrapped, mine, list, version: 1, lastUsedDay: null });
      return json(201, { version: 1 });
    }
    if (rec === undefined) return error(404, "not_found");
    if (request === "GET /ai-connection") {
      const { connectionId, version, mine, list, lastUsedDay } = rec;
      return json(200, { connectionId, version, mine, list, lastUsedDay });
    }
    if (request === "DELETE /ai-connection") {
      if (body.ifVersion !== undefined && body.ifVersion !== rec.version) return error(409, "conflict");
      this.records.delete(auth);
      return new Response(null, { status: 204 });
    }
    if (body.ifVersion !== rec.version || inUse) return error(409, "conflict");
    if (request === "POST /ai-connection/secret") {
      // The old secret is unknown from now on; the app's token and the list stay.
      const { newAuthHash, mine } = body as { newAuthHash: string; mine: string };
      if (this.records.has(newAuthHash)) return error(409, "conflict");
      this.records.delete(auth);
      this.records.set(newAuthHash, { ...rec, mine, version: rec.version + 1 });
      return json(200, { version: rec.version + 1 });
    }
    this.records.set(auth, { ...rec, ...body, version: rec.version + 1 });
    return json(200, { version: rec.version + 1 });
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function error(status: number, code: string, message = "m"): Response {
  return json(status, { error: { code, message } });
}

// FakeLocks is navigator.locks for one name. closeTab gives the lock back, as a browser does.
export class FakeLocks {
  private line: Promise<unknown> = Promise.resolve();
  private give: () => void = () => {};

  async request<T>(_name: string, opts: { signal: AbortSignal }, work: () => Promise<T>): Promise<T> {
    const before = this.line;
    let done = (): void => {};
    this.line = new Promise<void>((resolve) => (done = resolve));
    const aborted = new Promise<never>((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    try {
      await Promise.race([before, aborted]);
    } catch (err) {
      void before.then(done);
      throw err;
    }
    this.give = done;
    try {
      return await work();
    } finally {
      done();
    }
  }

  closeTab(): void {
    this.give();
  }
}
