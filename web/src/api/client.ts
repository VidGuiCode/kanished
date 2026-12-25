// HTTP client for the Phase 1 API (docs/PROTOCOL.md §6.1). The room key and the access secret
// never appear in a URL: paths are built from the room id only, query parameters are numbers
// only, and the secret goes into the Authorization header, which browsers never log or send to
// another origin (credentials: "omit").
import { b64u } from "../crypto/b64u";
import { validConnectionId } from "../crypto/ai";
import { validRoomId, validShortId } from "../crypto/secrets";
import { isCalendarDate } from "../model/dates";
import { isObject } from "../model/json";
import type { Envelope } from "../model/types";

// Both JSON requests and the stream use whole seconds on 429 only.
// Keep the millisecond conversion precise even for malformed proxy headers.
function retryAfterSeconds(res: Response): number | undefined {
  if (res.status !== 429) return undefined;
  const raw = res.headers.get("Retry-After");
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds * 1000) ? seconds : undefined;
}

// ApiError is every failure of an API call. status 0 means the request never got a response.
// retryAfter is the Retry-After header of a 429 answer in seconds, when present.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// PermanentCode names a refusal that no retry can change: a link that was reset, a room that is
// gone, an action the link may not do.
export type PermanentCode = "unauthorized" | "forbidden" | "room_not_found";

const permanentCodes: Record<number, PermanentCode> = { 401: "unauthorized", 403: "forbidden", 404: "room_not_found" };

// permanentCode returns the permanent refusal an error stands for, or null when a retry can help.
// The status alone does not decide: only an answer with Kanished's own error code is the
// server's word about this link or room. A reverse proxy answers with a page of its own
// ("404 page not found") while the server is replaced (PROTOCOL.md §7).
export function permanentCode(err: unknown): PermanentCode | null {
  if (!(err instanceof ApiError)) return null;
  const code = permanentCodes[err.status];
  return code !== undefined && err.code === code ? code : null;
}

// Role is the role of the access secret used for a request.
export type Role = "view" | "edit" | "owner";

// RoomLimits are the limits of one room (PROTOCOL.md §6.1).
export type RoomLimits = {
  maxCardsPerRoom: number;
  maxColumnsPerBoard: number;
  maxRoomSize: number;
};

// RoomInfo is the body of GET /api/v1/rooms/{id} (PROTOCOL.md §6.1). linkVersions is present
// only when the caller's role is owner (P2-03). formatVersion is the server's format version
// (PROTOCOL.md §4.6); a server built before it existed sends none, which means 1.
// webConnectorSince is the time of the room's first web connector token in ms, or null when the
// room never had one (P3-01, OQ-09); a server built before it existed sends none, which means null.
export type RoomInfo = {
  roomId: string;
  role: Role;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  inactivityDays: number;
  webConnectorActive: boolean;
  webConnectorSince?: number | null;
  limits?: RoomLimits; // Older servers omit this field.
  sizeBytes: number;
  formatVersion?: number;
  linkVersions?: { view: number; edit: number };
};

// EventsPage is the body of GET /api/v1/rooms/{id}/events.
export type EventsPage = { events: Envelope[]; lastSeq: number };

// SnapshotBody is the body of GET /api/v1/rooms/{id}/snapshot when a snapshot exists.
// formatVersion is the format the writer used (PROTOCOL.md §4.6); a response from a server built
// before it existed has none, which means 1.
export type SnapshotBody = { upToSeq: number; blob: string; formatVersion: number };

// SecretHashes is the body of POST /api/v1/rooms.
export type SecretHashes = { view: string; edit: string; owner: string };

// TokenInfo is one item of GET /api/v1/rooms/{id}/tokens (PROTOCOL.md §6.1): an active API token.
// nameBlob is the encrypted name (purpose token-name, §9). lastUsedAt is null while the token was
// never used. createdBy names the link that created the token and is sent to the owner link only
// (OQ-19).
export interface TokenInfo {
  tokenId: string;
  kind: "local" | "web";
  rights: "read" | "edit";
  nameBlob: string;
  createdAt: number;
  lastUsedAt: number | null;
  createdBy?: { role: "edit" | "owner"; linkVersion: number };
}

// AiConnectionInfo is the body of GET /api/v1/ai-connection (PROTOCOL.md §6.4): the sealed list of one
// AI connection and the owner's sealed copy of its key. lastUsedDay is "YYYY-MM-DD", or null when no
// AI app used the connection yet.
export type AiConnectionInfo = {
  connectionId: string;
  version: number;
  mine: string;
  list: string;
  lastUsedDay: string | null;
};

// PostEventResult is the answer of POST /api/v1/rooms/{id}/events; existed is true for the 200
// idempotent retry of the same event id.
export type PostEventResult = { seq: number; ts: number; existed: boolean };

// SignInRequest is what an AI app asks for when it sends a person to the page /oauth/authorize (PROTOCOL.md §12).
// clientName is what the app says about itself. redirectTo is there when something is wrong with the request:
// the return address with the error for the app.
export type SignInRequest = { clientName: string; redirectUri: string; redirectTo?: string };

// uploadTimeoutMs is the limit for a large upload, a snapshot (up to 8 MiB) or a person's list: the
// browser tells nothing about its progress. At 1 Mbit/s 8 MiB take 67 s.
const uploadTimeoutMs = 120_000;

export type ApiClientOpts = {
  secret?: Uint8Array | null;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  // timeoutMs is how long a request may go without any sign of the server: until the answer
  // starts, and between two pieces of its body. A large answer on a slow line may take longer.
  timeoutMs?: number;
};

// need ends the call when something is not as it must be: an argument, before anything is sent
// (bad_request), or a part of the server's answer, which request reports as bad_response.
function need(ok: boolean): asserts ok {
  if (!ok) throw new ApiError(0, "bad_request", "invalid argument");
}

function isNum(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

function isStr(x: unknown): x is string {
  return typeof x === "string";
}

function isEnvelope(x: unknown): x is Envelope {
  return isObject(x) && isNum(x.seq) && isStr(x.id) && isStr(x.actor) && isNum(x.ts) && isStr(x.blob);
}

function isRoomInfo(x: unknown): x is RoomInfo {
  return (
    isObject(x) &&
    isStr(x.roomId) &&
    (x.role === "view" || x.role === "edit" || x.role === "owner") &&
    isNum(x.createdAt) &&
    isNum(x.lastActivityAt) &&
    isNum(x.expiresAt) &&
    isNum(x.inactivityDays) &&
    typeof x.webConnectorActive === "boolean" &&
    (x.webConnectorSince === undefined || x.webConnectorSince === null || isNum(x.webConnectorSince)) &&
    (x.limits === undefined ||
      (isObject(x.limits) &&
        isNum(x.limits.maxCardsPerRoom) &&
        isNum(x.limits.maxColumnsPerBoard) &&
        isNum(x.limits.maxRoomSize))) &&
    isNum(x.sizeBytes) &&
    (x.formatVersion === undefined ||
      (isNum(x.formatVersion) && Number.isInteger(x.formatVersion) && x.formatVersion >= 1)) &&
    (x.linkVersions === undefined ||
      (isObject(x.linkVersions) && isNum(x.linkVersions.view) && isNum(x.linkVersions.edit)))
  );
}

function isTokenInfo(x: unknown): x is TokenInfo {
  return (
    isObject(x) &&
    isStr(x.tokenId) &&
    validShortId(x.tokenId) &&
    (x.kind === "local" || x.kind === "web") &&
    (x.rights === "read" || x.rights === "edit") &&
    isStr(x.nameBlob) &&
    isNum(x.createdAt) &&
    (x.lastUsedAt === null || isNum(x.lastUsedAt)) &&
    (x.createdBy === undefined ||
      (isObject(x.createdBy) &&
        (x.createdBy.role === "edit" || x.createdBy.role === "owner") &&
        isNum(x.createdBy.linkVersion)))
  );
}

function isAiConnectionInfo(x: unknown): x is AiConnectionInfo {
  return (
    isObject(x) &&
    isStr(x.connectionId) &&
    validConnectionId(x.connectionId) &&
    isVersion(x.version) &&
    isBlob(x.mine) &&
    isBlob(x.list) &&
    (x.lastUsedDay === null || (isStr(x.lastUsedDay) && isCalendarDate(x.lastUsedDay)))
  );
}

// isVersion reports whether x is the version of a sealed record: a whole number from 1.
function isVersion(x: unknown): x is number {
  return Number.isSafeInteger(x) && (x as number) >= 1;
}

// isBlob checks the outer form of an encrypted blob only: base64url text.
function isBlob(x: unknown): x is string {
  return isStr(x) && /^[A-Za-z0-9_-]+$/.test(x);
}

function isHash(x: unknown): x is string {
  return isStr(x) && /^[0-9a-f]{64}$/.test(x);
}

// readVersion reads the answer to every write of a sealed record.
function readVersion(raw: unknown): { version: number } {
  need(isObject(raw) && isVersion(raw.version));
  return { version: raw.version };
}

// parseJson parses a body, or returns undefined when it is no JSON.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// refusal is the error of an answer that is no success. Error bodies have the form
// {"error":{"code","message"}} (PROTOCOL.md §10): the server message is a fixed text per code and
// never contains secrets, but only the code is used by the UI.
function refusal(res: Response, text: string): ApiError {
  const raw = parseJson(text);
  const e = isObject(raw) && isObject(raw.error) && isStr(raw.error.code) && isStr(raw.error.message) ? raw.error : null;
  return new ApiError(
    res.status,
    e === null ? "bad_response" : (e.code as string),
    e === null ? "unreadable error response" : (e.message as string),
    retryAfterSeconds(res),
  );
}

// readText reads the whole body as text and calls onPiece whenever a piece of it arrived.
async function readText(res: Response, onPiece: () => void): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onPiece();
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}

// ApiClient talks to one server. One method per endpoint.
export class ApiClient {
  private readonly secret: Uint8Array | null;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: ApiClientOpts = {}) {
    this.secret = opts.secret ?? null;
    this.baseUrl = opts.baseUrl ?? "/api/v1";
    // Bind through globalThis: called as this.fetchFn(...) the receiver would be the client, and
    // the browser's fetch throws "Illegal invocation" for any receiver but the window (found by the
    // P1-13 e2e tests; jsdom/Node never hit it because tests inject fetchFn).
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  // createRoom creates a room and returns its id. No credential is sent. linkVersion is the
  // link version stored on the view/edit credentials (0 = random Phase 1 secrets, 1 = secrets
  // derived from the owner secret, PROTOCOL.md §2/§6.1); omitted means 0. createPassword is the
  // server's room creation password (FR-LIMIT-05); it goes into the body only when non-empty and is
  // sent unchanged (no trimming, no normalization).
  async createRoom(secretHashes: SecretHashes, linkVersion?: number, createPassword?: string): Promise<string> {
    // Same shape the server requires (PROTOCOL.md §2): 64 lowercase hex chars per hash.
    need(isObject(secretHashes) && isHash(secretHashes.view) && isHash(secretHashes.edit) && isHash(secretHashes.owner));
    need(linkVersion === undefined || linkVersion === 0 || linkVersion === 1);
    const body: Record<string, unknown> = { secretHashes };
    if (linkVersion !== undefined) body.linkVersion = linkVersion;
    if (typeof createPassword === "string" && createPassword !== "") body.createPassword = createPassword;
    return this.request("POST", "/rooms", body, 201, (raw) => {
      need(isObject(raw) && isStr(raw.roomId));
      return raw.roomId;
    });
  }

  // getRoom fetches the room info of roomId.
  async getRoom(roomId: string): Promise<RoomInfo> {
    this.checkRoomId(roomId);
    return this.request("GET", `/rooms/${roomId}`, undefined, null, (raw) => {
      need(isRoomInfo(raw));
      return raw;
    });
  }

  // postEvent appends one event. A 200 answer means the same event id was already stored. The post
  // is keepalive so a change already on its way still reaches the server while the tab closes
  // (P2-FIX-03b); the browser refuses keepalive bodies above 64 KiB, so request drops it above
  // 60 000 characters.
  async postEvent(roomId: string, body: { id: string; blob: string }): Promise<PostEventResult> {
    this.checkRoomId(roomId);
    need(isStr(body?.id) && isStr(body?.blob));
    return this.request("POST", `/rooms/${roomId}/events`, body, null, (raw, status) => {
      need(isObject(raw) && isNum(raw.seq) && isNum(raw.ts));
      return { seq: raw.seq, ts: raw.ts, existed: status === 200 };
    }, { keepalive: true });
  }

  // getEvents fetches up to limit events after seq `after`.
  async getEvents(roomId: string, after: number, limit = 500): Promise<EventsPage> {
    this.checkRoomId(roomId);
    need(Number.isInteger(after) && after >= 0 && Number.isInteger(limit) && limit >= 1);
    const q = `?after=${after}&limit=${limit}`;
    return this.request("GET", `/rooms/${roomId}/events${q}`, undefined, null, (raw) => {
      need(isObject(raw) && Array.isArray(raw.events) && raw.events.every(isEnvelope) && isNum(raw.lastSeq));
      return { events: raw.events as Envelope[], lastSeq: raw.lastSeq };
    });
  }

  // getSnapshot fetches the newest snapshot, or null when the room has none (blob: null). With
  // before it fetches the newest snapshot below that position instead, which is what a client tries
  // when the newest one cannot be read (PROTOCOL.md §6.3).
  async getSnapshot(roomId: string, before?: number): Promise<SnapshotBody | null> {
    this.checkRoomId(roomId);
    need(before === undefined || (Number.isInteger(before) && before >= 1));
    const q = before === undefined ? "" : `?before=${before}`;
    return this.request("GET", `/rooms/${roomId}/snapshot${q}`, undefined, null, (raw) => {
      need(isObject(raw) && isNum(raw.upToSeq) && (raw.blob === null || isStr(raw.blob)));
      if (raw.blob === null) return null;
      const formatVersion = raw.formatVersion ?? 1;
      need(isNum(formatVersion) && Number.isInteger(formatVersion) && formatVersion >= 1);
      return { upToSeq: raw.upToSeq, blob: raw.blob, formatVersion };
    });
  }

  // putSnapshot stores a snapshot with the format version that wrote it (PROTOCOL.md §4.6); the
  // server answers 204, or 409 outdated_client when this app is older than the server.
  async putSnapshot(roomId: string, body: { upToSeq: number; blob: string; formatVersion: number }): Promise<void> {
    this.checkRoomId(roomId);
    need(isObject(body) && isNum(body.upToSeq) && isStr(body.blob) && isNum(body.formatVersion));
    await this.request("PUT", `/rooms/${roomId}/snapshot`, body, 204, () => undefined, this.upload());
  }

  // replaceLink resets the join (edit) or view link: it sends the hash of the next derived secret
  // and its version, so the server can refuse a reset that another owner device already made
  // (PROTOCOL.md §2, §6.1). The secret itself never leaves the browser. Answers 204.
  async replaceLink(roomId: string, role: "view" | "edit", secretHash: string, version: number): Promise<void> {
    this.checkRoomId(roomId);
    need(role === "view" || role === "edit");
    need(isHash(secretHash) && Number.isInteger(version) && version >= 1 && version <= 1_000_000);
    await this.request("POST", `/rooms/${roomId}/links/${role}`, { secretHash, version }, 204, () => undefined);
  }

  // listTokens fetches the room's active API tokens, oldest first (PROTOCOL.md §6.1). Only an
  // edit or owner link may call it.
  async listTokens(roomId: string): Promise<TokenInfo[]> {
    this.checkRoomId(roomId);
    return this.request("GET", `/rooms/${roomId}/tokens`, undefined, 200, (raw) => {
      need(isObject(raw) && Array.isArray(raw.tokens) && raw.tokens.every(isTokenInfo));
      return raw.tokens as TokenInfo[];
    });
  }

  // createToken registers an API token and returns its id. The request holds the hash of the token
  // secret and the encrypted name, never the secret or the room key; it is built field by field,
  // so nothing else a caller passes can reach the server (tokens have no burn right, OQ-10).
  async createToken(
    roomId: string,
    body: { secretHash: string; kind: "local" | "web"; rights: "read" | "edit"; nameBlob: string },
  ): Promise<{ tokenId: string }> {
    this.checkRoomId(roomId);
    need(isObject(body) && isHash(body.secretHash) && isStr(body.nameBlob) && body.nameBlob !== "");
    need((body.kind === "local" || body.kind === "web") && (body.rights === "read" || body.rights === "edit"));
    const payload = { secretHash: body.secretHash, kind: body.kind, rights: body.rights, nameBlob: body.nameBlob };
    return this.request("POST", `/rooms/${roomId}/tokens`, payload, 201, (raw) => {
      need(isObject(raw) && isStr(raw.tokenId) && validShortId(raw.tokenId));
      return { tokenId: raw.tokenId };
    });
  }

  // revokeToken revokes one API token: it stops working at once and its streams end. Answers 204.
  async revokeToken(roomId: string, tokenId: string): Promise<void> {
    this.checkRoomId(roomId);
    need(isStr(tokenId) && validShortId(tokenId));
    await this.request("DELETE", `/rooms/${roomId}/tokens/${tokenId}`, undefined, 204, () => undefined);
  }

  // setTokenRights changes what a token of an AI connection may do on its board. It counts from the
  // token's next call. Only the owner link may do it. Answers 204.
  async setTokenRights(roomId: string, tokenId: string, rights: "read" | "edit"): Promise<void> {
    this.checkRoomId(roomId);
    need(isStr(tokenId) && validShortId(tokenId));
    need(rights === "read" || rights === "edit");
    await this.request("PATCH", `/rooms/${roomId}/tokens/${tokenId}`, { rights }, 204, () => undefined);
  }

  // The calls below are for one AI connection (PROTOCOL.md §6.4). The secret of the client is the
  // connection's own (crypto/ai.ts aiAuth); no path names the connection. Each body is built field by
  // field, so nothing else a caller passes can reach the server.

  // createAiConnection stores a new connection. room and roomSecret are the owner link of a board on
  // this server; the server only checks them.
  async createAiConnection(body: {
    room: string;
    roomSecret: Uint8Array;
    connectionId: string;
    tokenHash: string;
    wrapped: string;
    mine: string;
    list: string;
  }): Promise<{ version: number }> {
    this.checkRoomId(body.room);
    need(body.roomSecret.length === 32 && validConnectionId(body.connectionId) && isHash(body.tokenHash));
    need(isBlob(body.wrapped) && isBlob(body.mine) && isBlob(body.list));
    const { room, connectionId, tokenHash, wrapped, mine, list } = body;
    const payload = { room, roomSecret: b64u(body.roomSecret), connectionId, tokenHash, wrapped, mine, list };
    return this.request("POST", "/ai-connection", payload, 201, readVersion);
  }

  // getAiConnection reads the connection. It does not count as a use of it.
  async getAiConnection(): Promise<AiConnectionInfo> {
    return this.request("GET", "/ai-connection", undefined, 200, (raw) => {
      need(isAiConnectionInfo(raw));
      return raw;
    });
  }

  // replaceAiList stores a new list; ifVersion is the version it was made from (409 conflict when the
  // stored one is another).
  async replaceAiList(body: { ifVersion: number; list: string }): Promise<{ version: number }> {
    need(isVersion(body.ifVersion) && isBlob(body.list));
    const { ifVersion, list } = body;
    return this.request("PUT", "/ai-connection", { ifVersion, list }, 200, readVersion);
  }

  // replaceAiToken gives the connection a new token: the old one stops at once.
  async replaceAiToken(body: {
    ifVersion: number;
    tokenHash: string;
    wrapped: string;
    mine: string;
    list: string;
  }): Promise<{ version: number }> {
    need(isVersion(body.ifVersion) && isHash(body.tokenHash));
    need(isBlob(body.wrapped) && isBlob(body.mine) && isBlob(body.list));
    const { ifVersion, tokenHash, wrapped, mine, list } = body;
    const payload = { ifVersion, tokenHash, wrapped, mine, list };
    return this.request("POST", "/ai-connection/token", payload, 200, readVersion);
  }

  // replaceAiSecret gives the connection a new secret for these calls; its token stays. The secret of
  // this client stops at once.
  async replaceAiSecret(body: { ifVersion: number; newAuthHash: string; mine: string }): Promise<{ version: number }> {
    need(isVersion(body.ifVersion) && isHash(body.newAuthHash) && isBlob(body.mine));
    const { ifVersion, newAuthHash, mine } = body;
    return this.request("POST", "/ai-connection/secret", { ifVersion, newAuthHash, mine }, 200, readVersion);
  }

  // deleteAiConnection deletes the connection: its token stops at once. With ifVersion only when that
  // is the stored version (else 409 conflict). Answers 204.
  async deleteAiConnection(ifVersion?: number): Promise<void> {
    await this.deleteRecord("/ai-connection", ifVersion);
  }

  // The calls below are for the sealed list of a person's boards (PROTOCOL.md §6.5). The secret of the
  // client comes from the personal code (crypto/code.ts codeAuth); no path names the list.

  // createMyBoards stores a new list. room and roomSecret are any link of a board on this server; the
  // server only checks them.
  async createMyBoards(body: { room: string; roomSecret: Uint8Array; list: string }): Promise<{ version: number }> {
    this.checkRoomId(body.room);
    need(body.roomSecret.length === 32 && isBlob(body.list));
    const payload = { room: body.room, roomSecret: b64u(body.roomSecret), list: body.list };
    return this.request("POST", "/my-boards", payload, 201, readVersion, this.upload());
  }

  // getMyBoards reads the list.
  async getMyBoards(): Promise<{ version: number; list: string }> {
    return this.request("GET", "/my-boards", undefined, 200, (raw) => {
      need(isObject(raw) && isVersion(raw.version) && isBlob(raw.list));
      return { version: raw.version, list: raw.list };
    });
  }

  // replaceMyBoards stores a new list; ifVersion is the version it was made from (409 conflict when the
  // stored one is another).
  async replaceMyBoards(body: { ifVersion: number; list: string }): Promise<{ version: number }> {
    need(isVersion(body.ifVersion) && isBlob(body.list));
    const { ifVersion, list } = body;
    return this.request("PUT", "/my-boards", { ifVersion, list }, 200, readVersion, this.upload());
  }

  // replaceMyCode puts the list under a new personal code: list is sealed for the new one, and the code
  // of this client is refused from then on.
  async replaceMyCode(body: { ifVersion: number; newAuthHash: string; list: string }): Promise<{ version: number }> {
    need(isVersion(body.ifVersion) && isHash(body.newAuthHash) && isBlob(body.list));
    const { ifVersion, newAuthHash, list } = body;
    return this.request("POST", "/my-boards/code", { ifVersion, newAuthHash, list }, 200, readVersion, this.upload());
  }

  // deleteMyBoards deletes the list; its code is refused from then on. With ifVersion only when that is
  // the stored version (else 409 conflict). Answers 204.
  async deleteMyBoards(ifVersion?: number): Promise<void> {
    await this.deleteRecord("/my-boards", ifVersion);
  }

  // The two calls below are for the page an AI app sends a person to (PROTOCOL.md §12). query is that of the page,
  // without its "?".

  // readSignIn reads who asks and where the answer goes.
  async readSignIn(query: string): Promise<SignInRequest> {
    return this.request("GET", `/oauth/authorize/info?${query}`, undefined, 200, (raw) => {
      need(isObject(raw));
      const { clientName = "", redirectUri, redirectTo } = raw;
      need(isStr(clientName) && isStr(redirectUri) && (redirectTo === undefined || isStr(redirectTo)));
      return { clientName, redirectUri, redirectTo };
    });
  }

  // answerSignIn sends what the person decided: the call token of an AI connection, or null for no. It returns the
  // address to go to. That of a request with an error is no answer to the decision.
  async answerSignIn(query: string, token: string | null): Promise<string> {
    const body = token === null ? { query, decision: "deny" } : { query, decision: "allow", token };
    return this.request("POST", "/oauth/consent", body, 200, (raw) => {
      need(isObject(raw) && isStr(raw.redirectTo) && raw.redirectUri === undefined);
      return raw.redirectTo;
    });
  }

  // openStream opens the Server-Sent Events stream of roomId (PROTOCOL.md §7) and resolves with
  // the raw 200 Response so the caller can read response.body as a stream. It has no timeout: the
  // stream lives until the server or the caller ends it. Any other status throws an ApiError with
  // the server's error code (permanentCode says which are fatal for the stream); a network failure
  // throws status 0, code "network".
  async openStream(roomId: string, after: number, signal: AbortSignal): Promise<Response> {
    this.checkRoomId(roomId);
    need(Number.isInteger(after) && after >= 0);
    let res: Response;
    try {
      res = await this.fetch(`/rooms/${roomId}/stream?after=${after}`, { method: "GET", headers: { Accept: "text/event-stream" }, signal });
    } catch {
      throw new ApiError(0, "network", "network request failed");
    }
    if (res.status === 200) return res;
    throw refusal(res, await res.text().catch(() => ""));
  }

  // postPresence relays one encrypted presence blob to the room's open streams (PROTOCOL.md §7);
  // the server answers 204 and never stores it.
  async postPresence(roomId: string, blob: string): Promise<void> {
    this.checkRoomId(roomId);
    need(isStr(blob) && blob !== "");
    await this.request("POST", `/rooms/${roomId}/presence`, { blob }, 204, () => undefined);
  }

  // withSecret returns a copy of this client that authenticates with the given access secret
  // (same baseUrl, fetchFn and timeout). Used by the room creator to bind the session's client
  // to the owner secret.
  withSecret(secret: Uint8Array): ApiClient {
    return new ApiClient({
      secret,
      baseUrl: this.baseUrl,
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
    });
  }

  // deleteRecord deletes the sealed record of this client.
  private async deleteRecord(path: string, ifVersion?: number): Promise<void> {
    need(ifVersion === undefined || isVersion(ifVersion));
    const query = ifVersion === undefined ? "" : `?ifVersion=${ifVersion}`;
    await this.request("DELETE", path + query, undefined, 204, () => undefined);
  }

  // upload are the options of a request with a large body.
  private upload(): { timeoutMs: number } {
    return { timeoutMs: Math.max(this.timeoutMs, uploadTimeoutMs) };
  }

  private checkRoomId(roomId: string): void {
    need(validRoomId(roomId));
  }

  // fetch sends one request with the credential of this client. /oauth/ is no part of the API.
  private fetch(path: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
    if (this.secret !== null) init.headers.Authorization = `Bearer ${b64u(this.secret)}`;
    return this.fetchFn(path.startsWith("/oauth/") ? path : this.baseUrl + path, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  }

  // request performs one HTTP request and decodes the answer. okStatus is the one status of a
  // success, null for any 2xx. validate turns the parsed JSON (undefined for a 204) into T or throws;
  // a throw becomes bad_response.
  // The timeout covers the body too: a response whose body stops arriving aborts as "timeout"
  // (P2-FIX-03b), but every piece that arrives starts the wait again, so a large snapshot on a slow
  // line is read to its end. opts.keepalive lets an event post finish while the tab closes;
  // opts.timeoutMs replaces the client's limit.
  private async request<T>(
    method: string,
    path: string,
    body: unknown,
    okStatus: number | null,
    validate: (raw: unknown, status: number) => T,
    opts: { keepalive?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    let payload: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const ctrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, opts.timeoutMs ?? this.timeoutMs);
    };
    wait();
    let res: Response;
    let text = "";
    try {
      res = await this.fetch(path, {
        method,
        headers,
        body: payload,
        signal: ctrl.signal,
        keepalive: opts.keepalive === true && payload !== undefined && payload.length <= 60_000,
      });
      if (res.status !== 204) text = await readText(res, wait);
    } catch {
      if (timedOut) throw new ApiError(0, "timeout", "request timed out");
      throw new ApiError(0, "network", "network request failed");
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw refusal(res, text);
    if (okStatus !== null && res.status !== okStatus) throw new ApiError(res.status, "bad_response", "unexpected status");
    const raw = parseJson(text);
    if (raw === undefined && res.status !== 204) throw new ApiError(res.status, "bad_response", "response is not JSON");
    try {
      return validate(raw, res.status);
    } catch {
      throw new ApiError(res.status, "bad_response", "unexpected response shape");
    }
  }
}
