// A small server for the tests of device/ and the views above it (excluded from coverage like
// *.test.ts): boards with their tokens, sealed AI connections and sealed lists of boards, by the rules
// of PROTOCOL.md §6.1 and §6.4 to §6.6, and the two answers for the sign-in page (§12). A test can break any request and can close a tab in the middle
// of one.
import { ApiClient } from "../api/client";
import { parseAiToken } from "../crypto/ai";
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
  signedIn: boolean; // a test says when the app has exchanged its code
}

// FakeList is the sealed list of a person's boards.
export interface FakeList {
  version: number;
  list: string;
}

// Fault breaks a request: "down": it never arrives. "lost": the server does it, but the answer never
// arrives. "late": the same, but the server does it only when the test calls arrive. "closed" and
// "closed-late": like "down" and "lost", and the tab is closed at that moment. "short": the server does
// it, and only the first half of its answer arrives. Else the server answers with this error, with
// Retry-After in seconds; done: it did the work all the same (a proxy that gave up waiting, for example).
export type Fault =
  | "down" | "lost" | "late" | "closed" | "closed-late" | "short"
  | { status: number; code: string; message?: string; retryAfter?: number; done?: true };

// FakeSignIn is what an AI app asks for when it sends a person to the sign-in page. redirectTo: something is
// wrong with the request, and this is the return address with the error.
export interface FakeSignIn {
  redirectUri: string;
  clientName?: string;
  redirectTo?: string;
}

export class FakeServer {
  readonly rooms = new Map<string, FakeRoom>();
  readonly records = new Map<string, FakeRecord>(); // by hash of auth
  readonly lists = new Map<string, FakeList>(); // the lists of boards, by hash of auth
  readonly retired = new Set<string>(); // hashes of the codes that were replaced or deleted
  readonly signIns = new Map<string, FakeSignIn>(); // by the query of the page
  readonly codes: string[] = []; // the token behind each code that was given out
  readonly requests: string[] = []; // "METHOD /path", without a query
  readonly sent: string[] = []; // everything in each request, as text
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

  // backup copies what the server stores apart from the boards. restore puts such a copy back, as an
  // operator does; a code or a token that was replaced since works again.
  backup(): Pick<FakeServer, "records" | "lists" | "retired"> {
    return structuredClone({ records: this.records, lists: this.lists, retired: this.retired });
  }

  restore({ records, lists, retired }: ReturnType<FakeServer["backup"]>): void {
    for (const all of [this.records, this.lists, this.retired]) all.clear();
    for (const [hash, rec] of records) this.records.set(hash, { ...rec });
    for (const [hash, list] of lists) this.lists.set(hash, { ...list });
    for (const hash of retired) this.retired.add(hash);
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    const [path = "", query] = url.replace("/api/v1", "").split("?");
    const request = `${init.method} ${path}`;
    const n = this.requests.push(request) - 1;
    this.sent.push(JSON.stringify([url, init.headers, init.body]));
    await this.before(request);
    const fault = this.fault(request, n);
    if (fault === "down") throw new TypeError("failed to fetch");
    if (fault === "closed") return this.closeTab();
    const broken = typeof fault === "object" ? error(fault.status, fault.code, fault.message, fault.retryAfter) : null;
    if (broken !== null && !(typeof fault === "object" && fault.done === true)) return broken;
    if (path.startsWith("/oauth/")) {
      const answer = await this.signIn(request, query ?? "", init.body);
      if (fault === "lost") throw new TypeError("failed to fetch");
      return broken ?? answer;
    }
    const bearer = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
    const auth = await hashSecret(fromB64u(bearer));
    const body = (init.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>;
    if (query !== undefined) body.ifVersion = Number(new URLSearchParams(query).get("ifVersion"));
    const handle = async (): Promise<Response> => {
      if (path.startsWith("/rooms/")) return this.room(request, auth, body);
      return path.startsWith("/my-boards") ? this.list(request, auth, body) : this.record(request, auth, body);
    };
    if (fault === "late") {
      this.arrive = handle;
      throw new TypeError("failed to fetch");
    }
    const answer = await handle();
    if (fault === "lost") throw new TypeError("failed to fetch");
    if (fault === "closed-late") return this.closeTab();
    if (fault === "short") {
      const text = await answer.text();
      return new Response(text.slice(0, text.length / 2), { status: answer.status });
    }
    return broken ?? answer;
  }

  private async signIn(request: string, query: string, body: RequestInit["body"]): Promise<Response> {
    if (request === "GET /oauth/authorize/info") {
      const asked = this.signIns.get(query);
      if (asked === undefined) return error(400, "bad_request", "Unknown app.");
      const { redirectUri, redirectTo, clientName = "" } = asked;
      return json(200, redirectTo === undefined ? { clientName, redirectUri } : { redirectUri, redirectTo });
    }
    const sent = JSON.parse(String(body)) as { query: string; decision: string; token?: string };
    const asked = this.signIns.get(sent.query);
    if (asked === undefined) return error(400, "bad_request", "Unknown app.");
    if (sent.decision !== "allow") return json(200, { redirectTo: `${asked.redirectUri}?error=access_denied` });
    const token = sent.token ?? "";
    const hash = await hashSecret(parseAiToken(token));
    if (![...this.records.values()].some((r) => r.tokenHash === hash)) return error(400, "bad_request", "No such connection.");
    return json(200, { redirectTo: `${asked.redirectUri}?code=C${this.codes.push(token)}` });
  }

  // onClosed is resolved when a tab was closed in a request; the code in it waits for ever.
  onClosed: () => void = () => {};

  private closeTab(): Promise<never> {
    this.onClosed();
    return new Promise(() => {});
  }

  private room(request: string, auth: string, body: Record<string, unknown>): Response {
    const [, method, roomId, rest = "", tokenId] = /^(\w+) \/rooms\/([^/]+)(?:\/(\w+)(?:\/(.+))?)?$/.exec(request) ?? [];
    const room = this.rooms.get(roomId ?? "");
    if (room === undefined) return error(404, "room_not_found");
    const role = room.links.get(auth);
    if (role === undefined) return error(401, "unauthorized");
    if (rest === "") {
      return json(200, {
        roomId, role, createdAt: 1, lastActivityAt: 1, expiresAt: 2, inactivityDays: 30, webConnectorActive: false, sizeBytes: 1,
      });
    }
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
      const idInUse = [...this.records.values()].some((x) => x.connectionId === body.connectionId);
      if (rec !== undefined || inUse || idInUse) return error(409, "conflict");
      const proof = this.rooms.get(String(body.room))?.links.get(await hashSecret(fromB64u(String(body.roomSecret))));
      if (proof !== "owner") return error(403, "forbidden");
      const { connectionId, tokenHash, wrapped, mine, list } = body as unknown as FakeRecord;
      this.records.set(auth, { connectionId, tokenHash, wrapped, mine, list, version: 1, lastUsedDay: null, signedIn: false });
      return json(201, { version: 1 });
    }
    if (rec === undefined) return error(404, "not_found");
    if (request === "GET /ai-connection") {
      const { connectionId, version, mine, list, lastUsedDay, signedIn } = rec;
      return json(200, { connectionId, version, mine, list, lastUsedDay, signedIn });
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
    const signedIn = rec.signedIn && request !== "POST /ai-connection/token";
    this.records.set(auth, { ...rec, ...body, signedIn, version: rec.version + 1 });
    return json(200, { version: rec.version + 1 });
  }

  private async list(request: string, auth: string, body: Record<string, unknown>): Promise<Response> {
    if (this.retired.has(auth)) return error(410, "gone");
    const now = this.lists.get(auth);
    const list = String(body.list);
    if (request === "POST /my-boards") {
      if (now !== undefined) return error(409, "conflict");
      const secret = await hashSecret(fromB64u(String(body.roomSecret)));
      if (this.rooms.get(String(body.room))?.links.has(secret) !== true) return error(403, "forbidden");
      this.lists.set(auth, { version: 1, list });
      return json(201, { version: 1 });
    }
    if (now === undefined) return error(404, "not_found");
    if (request === "GET /my-boards") return json(200, now);
    if (request === "DELETE /my-boards") {
      if (body.ifVersion !== undefined && body.ifVersion !== now.version) return error(409, "conflict");
      this.lists.delete(auth);
      this.retired.add(auth);
      return new Response(null, { status: 204 });
    }
    if (body.ifVersion !== now.version) return error(409, "conflict");
    const next = { version: now.version + 1, list };
    if (request === "POST /my-boards/code") {
      const hash = String(body.newAuthHash);
      if (this.lists.has(hash) || this.retired.has(hash)) return error(409, "conflict");
      this.lists.delete(auth);
      this.retired.add(auth);
      this.lists.set(hash, next);
    } else {
      this.lists.set(auth, next);
    }
    return json(200, { version: next.version });
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function error(status: number, code: string, message = "m", retryAfter?: number): Response {
  return json(status, { error: { code, message } }, retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) });
}

// FakeLocks is navigator.locks of one browser. closeTab gives back the locks that are held, as a browser
// does.
export class FakeLocks {
  private readonly lines = new Map<string, Promise<unknown>>(); // by name
  private readonly held = new Map<string, () => void>();

  async request<T>(name: string, opts: { signal: AbortSignal }, work: () => Promise<T>): Promise<T> {
    const before = this.lines.get(name);
    let done = (): void => {};
    this.lines.set(name, new Promise<void>((resolve) => (done = resolve)));
    const aborted = new Promise<never>((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    try {
      await Promise.race([before, aborted]);
    } catch (err) {
      void before?.then(done);
      throw err;
    }
    this.held.set(name, done);
    try {
      return await work();
    } finally {
      this.held.delete(name);
      done();
    }
  }

  isHeld(name: string): boolean {
    return this.held.has(name);
  }

  closeTab(): void {
    for (const give of this.held.values()) give();
  }
}

// watchWrites notes every write of the app to the rooms, the code or the AI apps that is not inside inStorage
// (device/run.ts): another tab could write at the same moment. What a test stores itself, straight by one of the
// three modules, does not count (errors.ts is only the way there). locks are those of the browser that is
// on, undefined when it has none.
export function watchWrites(locks: () => FakeLocks | undefined): { unlocked: string[]; stop(): void } {
  const { setItem, removeItem } = Storage.prototype;
  const unlocked: string[] = [];
  const check = (key: string): void => {
    if (!["kanished.rooms.v1", "kanished.code.v1", "kanished.ai.v1"].includes(key) || locks()?.isHeld("kanished.storage") !== false) return;
    const frames = (new Error().stack ?? "").split("\n").filter((line) => line.includes("/src/") && !line.includes("ai-server.ts"));
    const caller = frames.find((line) => !/device\/(rooms|code|ai-store|errors)\.ts/.test(line)) ?? "";
    if (!caller.includes(".test.ts")) unlocked.push(`${key} ${caller.trim()}`);
  };
  Storage.prototype.setItem = function (this: Storage, key: string, value: string): void {
    check(key);
    setItem.call(this, key, value);
  };
  Storage.prototype.removeItem = function (this: Storage, key: string): void {
    check(key);
    removeItem.call(this, key);
  };
  return { unlocked, stop: () => void Object.assign(Storage.prototype, { setItem, removeItem }) };
}
