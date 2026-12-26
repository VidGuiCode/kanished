// HTTP client for the Phase 1 API (docs/PROTOCOL.md §6.1). The room key and the access secret
// never appear in a URL: paths are built from the room id only, query parameters are numbers
// only, and the secret goes into the Authorization header, which browsers never log or send to
// another origin (credentials: "omit").
import { b64u } from "../crypto/b64u";
import { validConnectionId } from "../crypto/ai";
import { maxLinkVersion, validRoomId, validShortId } from "../crypto/secrets";
import { isCalendarDate } from "../model/dates";
import { isObject, isStr, tryJson } from "../model/json";
import { int, isBool, isNum, list, maybe, oneOf, orNull, pick, shape, type Check, type Fields } from "../model/shape";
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

// ApiError is every failure of an API call. status 0 means the request never got a response. message is
// the sentence of the server, or "" when the failure was found here.
// retryAfter is the Retry-After header of a 429 answer in seconds, when present.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(status: number, code: string, message = "", retryAfter?: number) {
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
// AI app used the connection yet. signedIn: an AI app is signed in at the connection.
export type AiConnectionInfo = {
  connectionId: string;
  version: number;
  mine: string;
  list: string;
  lastUsedDay: string | null;
  signedIn: boolean;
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

// isNotFound says that the server itself does not know what the request was about. A page of a proxy does not say it.
export const isNotFound = (err: unknown): boolean => err instanceof ApiError && err.status === 404 && err.code === "not_found";

// isUnclear says that the answer to a request does not tell whether the server did it.
export const isUnclear = (err: unknown): boolean =>
  !(err instanceof ApiError) || err.status === 0 || ["bad_response", "internal"].includes(err.code);

// need ends the call when something is not as it must be: an argument, before anything is sent
// (bad_request), or a part of the server's answer, which request reports as bad_response.
function need(ok: boolean): asserts ok {
  if (!ok) throw new ApiError(0, "bad_request");
}

// take checks the fields of an argument or of an answer and returns only them, so nothing else that a
// caller passes can reach the server.
function take<T>(x: unknown, fields: Fields<T>): T {
  const taken = pick(x, fields);
  need(taken !== null);
  return taken;
}

const isVersion = int(1); // of a sealed record, or of a format
const isRights = oneOf("read", "edit");
const isTokenKind = oneOf("local", "web");
// The outer form of an encrypted blob only: base64url text.
const isBlob: Check = (x) => isStr(x) && /^[A-Za-z0-9_-]+$/.test(x);
// The form the server requires (PROTOCOL.md §2): 64 lowercase hex characters.
const isHash: Check = (x) => isStr(x) && /^[0-9a-f]{64}$/.test(x);

const isFilled: Check = (x) => isStr(x) && x !== "";
const isRoomSecret: Check = (x) => (x as Uint8Array).length === 32;
const isSeq = int(0);

const isSnapshotBody: Fields<SnapshotBody> = { upToSeq: isNum, blob: isStr, formatVersion: isVersion };

// NewEvent is what the server is told of an event, StoredEvent where it is in the log.
type NewEvent = { id: string; blob: string };
type StoredEvent = { seq: number; ts: number };
const newEvent = (event: NewEvent): NewEvent => take<NewEvent>(event, { id: isStr, blob: isStr });
const storedEvent = (raw: unknown): StoredEvent => take<StoredEvent>(raw, { seq: isNum, ts: isNum });

const isEnvelope = shape<Envelope>({ seq: isNum, id: isStr, actor: isStr, ts: isNum, blob: isStr });

const isRoomInfo = shape<RoomInfo>({
  roomId: isStr,
  role: oneOf("view", "edit", "owner"),
  createdAt: isNum,
  lastActivityAt: isNum,
  expiresAt: isNum,
  inactivityDays: isNum,
  webConnectorActive: isBool,
  webConnectorSince: maybe(orNull(isNum)),
  limits: maybe(shape<RoomLimits>({ maxCardsPerRoom: isNum, maxColumnsPerBoard: isNum, maxRoomSize: isNum })),
  sizeBytes: isNum,
  formatVersion: maybe(isVersion),
  linkVersions: maybe(shape({ view: isNum, edit: isNum })),
});

const isTokenInfo = shape<TokenInfo>({
  tokenId: validShortId,
  kind: isTokenKind,
  rights: isRights,
  nameBlob: isStr,
  createdAt: isNum,
  lastUsedAt: orNull(isNum),
  createdBy: maybe(shape({ role: oneOf("edit", "owner"), linkVersion: isNum })),
});

const isAiConnectionInfo = shape<AiConnectionInfo>({
  connectionId: validConnectionId,
  version: isVersion,
  mine: isBlob,
  list: isBlob,
  lastUsedDay: orNull(isCalendarDate),
  signedIn: isBool,
});

// Version is the answer to every write of a sealed record.
type Version = { version: number };
const readVersion = (raw: unknown): Version => take<Version>(raw, { version: isVersion });

// the returns a check of an answer that is used as it came.
const the = <T>(isGood: (x: unknown) => x is T) => (raw: unknown): T => {
  need(isGood(raw));
  return raw;
};

const isRefusal = shape<{ error: { code: string; message: string } }>({ error: shape({ code: isStr, message: isStr }) });

// refusal is the error of an answer that is no success. Error bodies have the form
// {"error":{"code","message"}} (PROTOCOL.md §10): the server message is a fixed text per code and
// never contains secrets, but only the code is used by the UI.
function refusal(res: Response, text: string): ApiError {
  const raw = tryJson(text);
  const { code, message } = isRefusal(raw) ? raw.error : { code: "bad_response", message: "" };
  return new ApiError(res.status, code, message, retryAfterSeconds(res));
}

// readText reads the whole body as text and calls onPiece whenever a piece of it arrived.
async function readText(res: Response, onPiece: () => void): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    onPiece();
    text += decoder.decode(value, { stream: true });
  }
}

type RequestOpts = { keepalive?: boolean; timeoutMs?: number };

// inRoom returns the path of something of a room.
function inRoom(roomId: string, rest = ""): string {
  need(validRoomId(roomId));
  return `/rooms/${roomId}${rest}`;
}

// ApiClient talks to one server. One method per endpoint.
export class ApiClient {
  readonly #secret: Uint8Array | null;
  readonly #baseUrl: string;
  private readonly fetchFn: typeof fetch; // not #fetchFn: my-boards-live.test.ts replaces it
  readonly #timeoutMs: number;
  // onGone hears that the server does not have the room any more, before the call that found out fails.
  onGone?: () => void;

  constructor(opts: ApiClientOpts = {}) {
    this.#secret = opts.secret ?? null;
    this.#baseUrl = opts.baseUrl ?? "/api/v1";
    // Bind through globalThis: called as this.fetchFn(...) the receiver would be the client, and
    // the browser's fetch throws "Illegal invocation" for any receiver but the window (found by the
    // P1-13 e2e tests; jsdom/Node never hit it because tests inject fetchFn).
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  // createRoom creates a room and returns its id. No credential is sent. linkVersion is the
  // link version stored on the view/edit credentials (0 = random Phase 1 secrets, 1 = secrets
  // derived from the owner secret, PROTOCOL.md §2/§6.1); omitted means 0. createPassword is the
  // server's room creation password (FR-LIMIT-05); it goes into the body only when non-empty and is
  // sent unchanged (no trimming, no normalization).
  async createRoom(secretHashes: SecretHashes, linkVersion?: number, createPassword?: string): Promise<string> {
    const body = {
      secretHashes: take<SecretHashes>(secretHashes, { view: isHash, edit: isHash, owner: isHash }),
      linkVersion,
      createPassword: createPassword || undefined,
    };
    need([undefined, 0, 1].includes(linkVersion));
    return this.#request("POST", "/rooms", body, 201, (raw) => take<{ roomId: string }>(raw, { roomId: isStr }).roomId);
  }

  // getRoom fetches the room info of roomId.
  async getRoom(roomId: string): Promise<RoomInfo> {
    return this.#get(inRoom(roomId), the(isRoomInfo));
  }

  // patchRoom sets after how many days without activity the room is deleted (7, 30, 90 or 180). Only the
  // owner link may do it. The answer is the new room info.
  async patchRoom(roomId: string, inactivityDays: number): Promise<RoomInfo> {
    return this.#request("PATCH", inRoom(roomId), { inactivityDays }, 200, the(isRoomInfo));
  }

  // deleteRoom burns the room, for the owner link only. An ApiError "files_remain" says that it is burned too, and
  // that the server could not delete its files yet. With ifLastSeq the server refuses with "conflict" when the room
  // has a newer event.
  async deleteRoom(roomId: string, ifLastSeq?: number): Promise<void> {
    need(maybe(isSeq)(ifLastSeq));
    await this.#send("DELETE", inRoom(roomId, ifLastSeq === undefined ? "" : `?ifLastSeq=${ifLastSeq}`));
  }

  // postEvent appends one event. A 200 answer means the same event id was already stored. The post
  // is keepalive so a change already on its way still reaches the server while the tab closes
  // (P2-FIX-03b); the browser refuses keepalive bodies above 64 KiB, so request drops it above
  // 60 000 characters.
  async postEvent(roomId: string, body: NewEvent): Promise<PostEventResult> {
    return this.#request("POST", inRoom(roomId, "/events"), newEvent(body), null, (raw, status) => ({
      ...storedEvent(raw),
      existed: status === 200,
    }), { keepalive: true });
  }

  // postEventsBatch appends 1 to 500 events in order, all or none, and returns where each one is stored
  // (PROTOCOL.md §6.1). The same batch sent again gives the same answer.
  async postEventsBatch(roomId: string, events: NewEvent[]): Promise<StoredEvent[]> {
    return this.#request("POST", inRoom(roomId, "/events/batch"), { events: events.map(newEvent) }, 201, (raw) => {
      const { results } = raw as { results: unknown[] };
      need(results.length === events.length);
      return results.map(storedEvent);
    }, this.#upload());
  }

  // getEvents fetches up to limit events after seq `after`.
  async getEvents(roomId: string, after: number, limit = 500): Promise<EventsPage> {
    need(isSeq(after) && int(1)(limit));
    return this.#get(inRoom(roomId, `/events?after=${after}&limit=${limit}`), (raw) =>
      take<EventsPage>(raw, { events: list(isEnvelope), lastSeq: isNum }));
  }

  // getSnapshot fetches the newest snapshot, or null when the room has none (blob: null). With
  // before it fetches the newest snapshot below that position instead, which is what a client tries
  // when the newest one cannot be read (PROTOCOL.md §6.3).
  async getSnapshot(roomId: string, before?: number): Promise<SnapshotBody | null> {
    need(maybe(int(1))(before));
    return this.#get(inRoom(roomId, `/snapshot${before === undefined ? "" : `?before=${before}`}`), (raw) => {
      const { blob } = take<{ upToSeq: number; blob: string | null }>(raw, { upToSeq: isNum, blob: orNull(isStr) });
      return blob === null ? null : take<SnapshotBody>({ formatVersion: 1, ...(raw as object) }, isSnapshotBody);
    });
  }

  // putSnapshot stores a snapshot with the format version that wrote it (PROTOCOL.md §4.6); the
  // server answers 204, or 409 outdated_client when this app is older than the server.
  async putSnapshot(roomId: string, body: { upToSeq: number; blob: string; formatVersion: number }): Promise<void> {
    await this.#send("PUT", inRoom(roomId, "/snapshot"), take<SnapshotBody>(body, isSnapshotBody), this.#upload());
  }

  // replaceLink resets the join (edit) or view link: it sends the hash of the next derived secret
  // and its version, so the server can refuse a reset that another owner device already made
  // (PROTOCOL.md §2, §6.1). The secret itself never leaves the browser. Answers 204.
  async replaceLink(roomId: string, role: "view" | "edit", secretHash: string, version: number): Promise<void> {
    need((role === "view" || role === "edit") && isHash(secretHash) && int(1, maxLinkVersion)(version));
    await this.#send("POST", inRoom(roomId, `/links/${role}`), { secretHash, version });
  }

  // listTokens fetches the room's active API tokens, oldest first (PROTOCOL.md §6.1). Only an
  // edit or owner link may call it.
  async listTokens(roomId: string): Promise<TokenInfo[]> {
    return this.#get(inRoom(roomId, "/tokens"), (raw) => take<{ tokens: TokenInfo[] }>(raw, { tokens: list(isTokenInfo) }).tokens);
  }

  // createToken registers an API token and returns its id. The request holds the hash of the token
  // secret and the encrypted name, never the secret or the room key; it is built field by field,
  // so nothing else a caller passes can reach the server (tokens have no burn right, OQ-10).
  async createToken(
    roomId: string,
    body: { secretHash: string; kind: "local" | "web"; rights: "read" | "edit"; nameBlob: string },
  ): Promise<{ tokenId: string }> {
    const payload = take<typeof body>(body, { secretHash: isHash, kind: isTokenKind, rights: isRights, nameBlob: isFilled });
    return this.#request("POST", inRoom(roomId, "/tokens"), payload, 201, (raw) =>
      take<{ tokenId: string }>(raw, { tokenId: validShortId }));
  }

  // revokeToken revokes one API token: it stops working at once and its streams end. Answers 204.
  async revokeToken(roomId: string, tokenId: string): Promise<void> {
    need(validShortId(tokenId));
    await this.#send("DELETE", inRoom(roomId, `/tokens/${tokenId}`));
  }

  // setTokenRights changes what a token of an AI connection may do on its board. It counts from the
  // token's next call. Only the owner link may do it. Answers 204.
  async setTokenRights(roomId: string, tokenId: string, rights: "read" | "edit"): Promise<void> {
    need(validShortId(tokenId) && isRights(rights));
    await this.#send("PATCH", inRoom(roomId, `/tokens/${tokenId}`), { rights });
  }

  // The calls below are for one AI connection (PROTOCOL.md §6.4). The secret of the client is the
  // connection's own (crypto/ai.ts aiAuth); no path names the connection.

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
  }): Promise<Version> {
    const payload = take<typeof body>(body, {
      room: validRoomId, roomSecret: isRoomSecret, connectionId: validConnectionId, tokenHash: isHash, wrapped: isBlob, mine: isBlob, list: isBlob,
    });
    return this.#request("POST", "/ai-connection", { ...payload, roomSecret: b64u(body.roomSecret) }, 201, readVersion);
  }

  // getAiConnection reads the connection. It does not count as a use of it.
  async getAiConnection(): Promise<AiConnectionInfo> {
    return this.#get("/ai-connection", the(isAiConnectionInfo));
  }

  // replaceAiList stores a new list; ifVersion is the version it was made from (409 conflict when the
  // stored one is another).
  async replaceAiList(body: { ifVersion: number; list: string }): Promise<Version> {
    const payload = take<typeof body>(body, { ifVersion: isVersion, list: isBlob });
    return this.#request("PUT", "/ai-connection", payload, 200, readVersion);
  }

  // replaceAiToken gives the connection a new token: the old one stops at once.
  async replaceAiToken(body: {
    ifVersion: number;
    tokenHash: string;
    wrapped: string;
    mine: string;
    list: string;
  }): Promise<Version> {
    const payload = take<typeof body>(body, { ifVersion: isVersion, tokenHash: isHash, wrapped: isBlob, mine: isBlob, list: isBlob });
    return this.#request("POST", "/ai-connection/token", payload, 200, readVersion);
  }

  // replaceAiSecret gives the connection a new secret for these calls; its token stays. The secret of
  // this client stops at once.
  async replaceAiSecret(body: { ifVersion: number; newAuthHash: string; mine: string }): Promise<Version> {
    const payload = take<typeof body>(body, { ifVersion: isVersion, newAuthHash: isHash, mine: isBlob });
    return this.#request("POST", "/ai-connection/secret", payload, 200, readVersion);
  }

  // deleteAiConnection deletes the connection: its token stops at once. With ifVersion only when that
  // is the stored version (else 409 conflict). Answers 204.
  async deleteAiConnection(ifVersion?: number): Promise<void> {
    await this.#deleteRecord("/ai-connection", ifVersion);
  }

  // The calls below are for the sealed list of a person's boards (PROTOCOL.md §6.5). The secret of the
  // client comes from the personal code (crypto/code.ts codeAuth); no path names the list.

  // createMyBoards stores a new list. room and roomSecret are any link of a board on this server; the
  // server only checks them.
  async createMyBoards(body: { room: string; roomSecret: Uint8Array; list: string }): Promise<Version> {
    const payload = take<typeof body>(body, { room: validRoomId, roomSecret: isRoomSecret, list: isBlob });
    return this.#request("POST", "/my-boards", { ...payload, roomSecret: b64u(body.roomSecret) }, 201, readVersion, this.#upload());
  }

  // getMyBoards reads the list.
  async getMyBoards(): Promise<Version & { list: string }> {
    return this.#get("/my-boards", (raw) => take<Version & { list: string }>(raw, { version: isVersion, list: isBlob }));
  }

  // replaceMyBoards stores a new list; ifVersion is the version it was made from (409 conflict when the
  // stored one is another).
  async replaceMyBoards(body: { ifVersion: number; list: string }): Promise<Version> {
    const payload = take<typeof body>(body, { ifVersion: isVersion, list: isBlob });
    return this.#request("PUT", "/my-boards", payload, 200, readVersion, this.#upload());
  }

  // replaceMyCode puts the list under a new personal code: list is sealed for the new one, and the code
  // of this client is refused from then on.
  async replaceMyCode(body: { ifVersion: number; newAuthHash: string; list: string }): Promise<Version> {
    const payload = take<typeof body>(body, { ifVersion: isVersion, newAuthHash: isHash, list: isBlob });
    return this.#request("POST", "/my-boards/code", payload, 200, readVersion, this.#upload());
  }

  // deleteMyBoards deletes the list; its code is refused from then on. With ifVersion only when that is
  // the stored version (else 409 conflict). Answers 204.
  async deleteMyBoards(ifVersion?: number): Promise<void> {
    await this.#deleteRecord("/my-boards", ifVersion);
  }

  // The two calls below are for the page an AI app sends a person to (PROTOCOL.md §12). query is that of the page,
  // without its "?".

  // readSignIn reads who asks and where the answer goes.
  async readSignIn(query: string): Promise<SignInRequest> {
    return this.#get(`/oauth/authorize/info?${query}`, (raw) =>
      take<SignInRequest>({ clientName: "", ...(raw as object) }, { clientName: isStr, redirectUri: isStr, redirectTo: maybe(isStr) }));
  }

  // answerSignIn sends what the person decided: the call token of an AI connection, or null for no. It returns the
  // address to go to. That of a request with an error is no answer to the decision.
  async answerSignIn(query: string, token: string | null): Promise<string> {
    const body = token === null ? { query, decision: "deny" } : { query, decision: "allow", token };
    return this.#request("POST", "/oauth/consent", body, 200, (raw) => {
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
    const path = inRoom(roomId, `/stream?after=${after}`);
    need(isSeq(after));
    let res: Response;
    try {
      res = await this.#fetch(path, { method: "GET", headers: { Accept: "text/event-stream" }, signal });
    } catch {
      throw new ApiError(0, "network");
    }
    if (res.status === 200) return res;
    throw refusal(res, await res.text().catch(() => ""));
  }

  // postPresence relays one encrypted presence blob to the room's open streams (PROTOCOL.md §7);
  // the server answers 204 and never stores it.
  async postPresence(roomId: string, blob: string): Promise<void> {
    need(isFilled(blob));
    await this.#send("POST", inRoom(roomId, "/presence"), { blob });
  }

  // withSecret returns a copy of this client that authenticates with the given access secret
  // (same baseUrl, fetchFn and timeout). Used by the room creator to bind the session's client
  // to the owner secret.
  withSecret(secret: Uint8Array): ApiClient {
    return new ApiClient({
      secret,
      baseUrl: this.#baseUrl,
      fetchFn: this.fetchFn,
      timeoutMs: this.#timeoutMs,
    });
  }

  // deleteRecord deletes the sealed record of this client.
  async #deleteRecord(path: string, ifVersion?: number): Promise<void> {
    need(maybe(isVersion)(ifVersion));
    await this.#send("DELETE", ifVersion === undefined ? path : `${path}?ifVersion=${ifVersion}`);
  }

  // upload are the options of a request with a large body.
  #upload(): { timeoutMs: number } {
    return { timeoutMs: Math.max(this.#timeoutMs, uploadTimeoutMs) };
  }

  // get reads, and send writes something to which the server has nothing to say (204).
  #get<T>(path: string, validate: (raw: unknown) => T): Promise<T> {
    return this.#request("GET", path, undefined, 200, validate);
  }

  #send(method: string, path: string, body?: unknown, opts?: RequestOpts): Promise<void> {
    return this.#request(method, path, body, 204, () => undefined, opts);
  }

  // fetch sends one request with the credential of this client. /oauth/ is no part of the API.
  #fetch(path: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
    if (this.#secret) init.headers.Authorization = `Bearer ${b64u(this.#secret)}`;
    return this.fetchFn(path.startsWith("/oauth/") ? path : this.#baseUrl + path, {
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
  async #request<T>(
    method: string,
    path: string,
    body: unknown,
    okStatus: number | null,
    validate: (raw: unknown, status: number) => T,
    opts: RequestOpts = {},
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
      }, opts.timeoutMs ?? this.#timeoutMs);
    };
    wait();
    let res: Response;
    let text = "";
    try {
      res = await this.#fetch(path, {
        method,
        headers,
        body: payload,
        signal: ctrl.signal,
        keepalive: opts.keepalive === true && payload !== undefined && payload.length <= 60_000,
      });
      if (res.status !== 204) text = await readText(res, wait);
    } catch {
      if (timedOut) throw new ApiError(0, "timeout");
      throw new ApiError(0, "network");
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const err = refusal(res, text);
      if (permanentCode(err) === "room_not_found") this.onGone?.();
      throw err;
    }
    if (okStatus !== null && res.status !== okStatus) throw new ApiError(res.status, "bad_response");
    const raw = tryJson(text);
    if (raw === undefined && res.status !== 204) throw new ApiError(res.status, "bad_response");
    try {
      return validate(raw, res.status);
    } catch {
      throw new ApiError(res.status, "bad_response");
    }
  }
}
