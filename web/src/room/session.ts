// RoomSession is the open room in the browser: it holds the link (key + secret in memory only),
// decrypts the event log into a BoardState and sends new events. Phase 2 adds the live layer:
// an SSE stream (sync/stream.ts) feeds confirmed events, a pending queue (sync/queue.ts) sends own
// events with idempotent retry, and the displayed state is confirmed + pending re-applied, so own
// changes show at once and remote changes arrive within a second (FR-SYNC-01/02/03).
import { importKey, open as aeadOpen, seal } from "../crypto/aead";
import { CryptoError } from "../crypto/errors";
import { getRoom, updateRoom } from "../device/rooms";
import type { Link } from "../crypto/link";
import { newId } from "../crypto/secrets";
import { ApiClient, ApiError, permanentCode } from "../api/client";
import type { RoomInfo, SnapshotBody, TokenInfo } from "../api/client";
import { messageFor } from "../api/messages";
import { checkCanCreate } from "../model/limits";
import type { BoardLimits } from "../model/limits";
import { decodeUtf8, encodeUtf8 } from "../model/json";
import { apply, applyToDraft, DEFAULT_LIMITS, draftOf, initialState } from "../model/reducer";
import { decryptEnvelope, encryptPayload, isFutureEvent, validatePayload } from "../model/codec";
import { wellFormed } from "../model/json";
import { FORMAT_VERSION } from "../model/format";
import { entryBefore, entryDetail } from "../model/activity";
import type { EntryDetail } from "../model/activity";
import { parseSnapshotState, serializeState } from "../model/snapshot";
import { T_CARD_CREATED, T_COLUMN_CREATED, T_MEMBER_JOINED } from "../model/types";
import type { BoardState, Envelope, Payload } from "../model/types";
import { TOKEN_MEMBER_ID_RE } from "../model/validate";
import { DAY_MS } from "./timer";
import { EventStream } from "../sync/stream";
import type { EventStreamOptions, RoomMessage, StreamStatus } from "../sync/stream";
import { PendingQueue } from "../sync/queue";
import type { PendingItem, QueueOutcome } from "../sync/queue";
import { isDone, isRelated, replacedTexts, seenTexts, unseenTexts } from "./change";
import type { Change } from "./change";
import { backoffDelay } from "../sync/backoff";
import { decodePresence, encodePresence, PresenceSender } from "../sync/presence";
import type { PresenceDoc, PresencePayload } from "../sync/presence";

// snapshotWriteThreshold is how far the log must run ahead of the last written snapshot before a
// client with edit rights writes a new one (PROTOCOL.md §6.3).
export const SNAPSHOT_WRITE_THRESHOLD = 500;

// MAX_SNAPSHOT_BLOB is the skip guard for the write: the server accepts bodies up to 8 MiB (§6.1),
// so a bigger blob can never be stored. Until the board gets smaller the room is not compacted;
// snapshotTooLarge tells the board so.
export const MAX_SNAPSHOT_BLOB = 8 * 1024 * 1024 - 1024;

// snapshotRetryMs is the wait after a snapshot write that failed on the way (offline, a timeout, a
// 5xx): the blob can be several megabytes, so it is not sent again with every event.
const snapshotRetryMs = 60_000;

// MAX_EVENT_BLOB is the largest encoded event the server stores (PROTOCOL.md §4.1).
export const MAX_EVENT_BLOB = 64 * 1024;

// confirmTimeoutMs: after a stored outcome, if the event is not confirmed on the stream within
// this time, the session catches up (the stream may be down or slow).
const confirmTimeoutMs = 3000;

// SETUP_EVENTS are the events the app itself puts into a new room. A room without another one is unused and
// has a shorter time (PROTOCOL.md §8).
const SETUP_EVENTS = 2;

// An API token's member id is "tok_" + the token id (PROTOCOL.md §1).
const TOKEN_MEMBER_PREFIX_LENGTH = "tok_".length;

// SessionError is a room-level failure with a stable code (see api/messages.ts).
export class SessionError extends Error {
  readonly code: "key_mismatch" | "read_only" | "no_member" | "invalid_event" | "storage_full" | "room_full" | "bad_origin" | "log_replaced";

  constructor(code: SessionError["code"]) {
    super(code);
    this.name = "SessionError";
    this.code = code;
  }
}

// GoneCode says why a room is gone (GoneReason in views/burned.ts); room_not_found: the server does not say.
export type GoneCode = "burned-by-you" | "files-remain" | "room_not_found";

// SendResult is what send resolves with: ok with the new event id, or a refusal with a stable
// code and a plain-words message.
export type SendResult = { ok: true; id: string } | { ok: false; code: string; message: string };

// Batch is what a run of stored events makes of a state. It is built apart, so that a failure leaves
// the session unchanged.
type Batch = {
  state: BoardState; // a draft: nobody sees it before the batch is taken
  lastMark: string | null; // markOf the event at state.lastSeq
  gapFrom: number | null;
  fetched: number;
  decryptFails: number;
  unreadable: number;
  details: Map<number, EntryDetail>;
  ignored: string[]; // the ids of the events the reducer did not apply
  seen: Map<string, number>; // the events: id to seq
};

const batchOn = (base: BoardState, lastMark: string | null, gapFrom: number | null): Batch => ({
  state: draftOf(base),
  lastMark,
  gapFrom,
  fetched: 0,
  decryptFails: 0,
  unreadable: 0,
  details: new Map(),
  ignored: [],
  seen: new Map(),
});

// changeOf is a queued item as a change.
const changeOf = ({ payload: { type, data }, seen }: PendingItem): Change => ({ type, data, seen });

// markOf names one stored event. An event that is sent again after a restored backup keeps its id and
// can even get its old seq, after other events than before; its ts is new.
function markOf(env: Envelope): string {
  return `${env.id}@${env.ts}`;
}

// applyRecording applies one event to a draft (draftOf), or returns false when the reducer ignores it. It
// records in details what the event says beyond its stored entry (the assignee, the changed fields, old
// and new name, the column setting) under its seq (P2-FIX-25).
function applyRecording(draft: BoardState, env: Envelope, payload: Payload, details: Map<number, EntryDetail>): boolean {
  const before = entryBefore(draft, payload);
  if (!applyToDraft(draft, env, payload)) return false;
  const d = entryDetail(before, draft, payload);
  if (d !== null) details.set(env.seq, d);
  return true;
}

// canEdit reports whether the session's role may change the board (edit or owner). A view link is
// read-only everywhere in the UI (P2-05, FR-LINK-01); every edit control uses this.
export function canEdit(session: RoomSession): boolean {
  return session.role !== "view";
}

// SessionEvent is one session-level notification for subscribers. "rejected" is an own change that
// was taken into the queue and did not come to the board: the server refused it, or it came after
// somebody else's change that made it impossible. change is that change, for the text in it.
export type SessionEvent =
  | { kind: "state"; rollback?: boolean }
  | { kind: "status"; status: StreamStatus }
  | { kind: "presence"; actor: string; blob: string }
  | { kind: "rejected"; message: string; code?: string; change?: Change }
  // An own change was stored after a change of the same text that its author had not seen, and took its
  // place. change is the own one, with the replaced texts in its data.
  | { kind: "replaced"; change: Change }
  | { kind: "sync" } // Catch-up error or pending-save countdown changed.
  | { kind: "outdated" } // this page is older than the server's format version
  | { kind: "size" } // snapshotTooLarge changed
  | { kind: "room" } // info changed: the room's timer or its web connector state (P3-02)
  | { kind: "fatal"; code: string };

// RoomStream is the part of EventStream the session drives (a fake in tests).
export interface RoomStream {
  start(): void;
  stop(): void;
}

export type SessionDeps = {
  api?: ApiClient;
  now?: () => number;
  stream?: (o: EventStreamOptions) => RoomStream; // testing seam
  doc?: PresenceDoc; // the document the presence sender watches (a fake in tests)
};

// PassedChange is an own change that came to the log, with its place there.
type PassedChange = { id: string; payload: Payload; seq: number };

// roomFields are the parts of the room info that a "room" message has too.
const roomFields = ({ expiresAt, inactivityDays, webConnectorActive, webConnectorSince }: RoomMessage | RoomInfo) =>
  ({ expiresAt, inactivityDays, webConnectorActive, webConnectorSince });

// RoomSession is one opened room. Create it with RoomSession.open, then start() the live stream.
// Private members are #private: esbuild shortens those names, it cannot shorten "private" ones. The
// four with "private" are read or set by session.test.ts.
export class RoomSession {
  readonly link: Link;
  readonly roomId: string;
  readonly #key: CryptoKey;
  readonly api: ApiClient; // for every request about this room: a view that uses it shows no room that is gone
  readonly #now: () => number;
  #info!: RoomInfo; // takeInfo
  #clockAhead = 0; // how far the server's clock is before the one of this device
  private _confirmed: BoardState; // events applied from the server, in seq order
  #displayed: BoardState; // confirmed + pending re-applied (what the UI shows)
  // The EntryDetail of each applied event, by seq (P2-FIX-25): confirmed events and the pending
  // own events of the displayed state. Memory only; events loaded from a snapshot have none.
  readonly #confirmedDetails = new Map<number, EntryDetail>();
  #pendingDetails = new Map<number, EntryDetail>();
  // The agent members whose API token is gone from the room's token list (P2-FIX-36). No event
  // says that a token was revoked (PROTOCOL.md §9), so the session asks the server (checkTokens).
  // A revoked token never comes back: the set only grows. Memory only.
  readonly #revoked = new Set<string>();
  // The token of each agent member, as this session first saw it in the same list: its kind and the time it was made
  // tell two agents of one name apart.
  readonly tokenOf = new Map<string, TokenInfo>();
  #tokenCheck: Promise<void> | null = null;
  private _status: StreamStatus = "online";
  #memberId: string | null = null;
  #unreadable = 0;
  // lastMark is markOf the event at lastSeq, by which the page knows its log again (PROTOCOL.md §7);
  // null when the log did not show that event.
  #lastMark: string | null = null;
  // opens counts the connects of the stream, checkedOpen is the last one after which the page asked
  // whether the server still has its log. No stream event is applied before that answer.
  #opens = 0;
  #checkedOpen = 0;
  // restores counts how often the page loaded a restored backup.
  #restores = 0;
  // askedAfter is the position from which the newest stream request asked for events.
  #askedAfter = 0;
  // passed are the own changes that came to the log while others still waited (renewOvertaken).
  #passed: PassedChange[] = [];
  #fetchedTotal = 0;
  #decryptFailsTotal = 0;
  #snapshotSeq = 0;
  #snapshotWrite: Promise<void> | null = null;
  // No snapshot is tried below this seq: the last one was too large to store, and each attempt
  // serialises and encrypts the whole board.
  #snapshotSkipUntil = 0;
  #snapshotRetryAt = 0; // Date.now() before which a failed write is not repeated
  #snapshotTooLarge = false;
  #historyGapFrom: number | null = null;
  #snapshotDecrypted = false;
  readonly #listeners = new Set<(e: SessionEvent) => void>();
  #sendChain: Promise<unknown> = Promise.resolve();
  // applyChain runs every event apply in one serial chain (see enqueue).
  private applyChain: Promise<void> = Promise.resolve();
  #arriving = 0; // the received events that wait in it
  #untold = false; // the state changed and the subscribers do not know yet (tellState)
  #syncError: string | null = null;
  #rateLimitMessage: string | null = null;
  // outdated is set when the server's format version is newer than this page's: no snapshot is
  // written any more and the board asks the user to reload (PROTOCOL.md §4.6).
  #outdated = false;
  // checksFormat: a request is running that decides whether an unknown event came from a newer format
  // version.
  #checksFormat = false;
  // futureSeen is set by an event that decrypted but has an unknown type or version; while it is
  // set, no snapshot is written (PROTOCOL.md §4.6).
  #futureSeen = false;
  // snapshotSeen is set when the server answered with a snapshot at all, readable or not. open
  // uses it to tell a wrong key from an empty room.
  #snapshotSeen = false;
  #syncAttempts = 0;
  #syncTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  #fatalCode: string | null = null;
  readonly #queue: PendingQueue;
  #stream: RoomStream | null = null;
  #presenceSender: PresenceSender | null = null;
  readonly #streamFactory: ((o: EventStreamOptions) => RoomStream) | null;
  readonly #presenceDoc: PresenceDoc | undefined;
  // whenGone is set while this page itself burns the room. It hears that the room is gone in place of the board: the
  // stream can tell of the burn before the answer to it is here, and only the page that burns can say what
  // happened. It ends the session with end.
  whenGone?: () => void;
  readonly #confirmTimers: Record<string, ReturnType<typeof setTimeout>> = {};

  private constructor(link: Link, key: CryptoKey, api: ApiClient, now: () => number, info: RoomInfo, deps: SessionDeps) {
    this.link = link;
    this.roomId = link.roomId;
    this.#key = key;
    this.api = api;
    api.onGone = () => this.#fatal("room_not_found");
    this.#now = now;
    this.#takeInfo(info);
    this.#streamFactory = deps.stream ?? null;
    this.#presenceDoc = deps.doc;
    this._confirmed = initialState(info.limits);
    this.#displayed = this._confirmed;
    this.#queue = new PendingQueue({
      post: async (id, blob) => {
        const from = this.lastSeq;
        const res = await this.api.postEvent(this.roomId, { id, blob });
        // The page read the log past this seq in the meantime and did not see the change. Either a
        // snapshot covers it, or the answer is from before a restored backup and the log holds another
        // event there. Asked again, the server says where the change is now, or stores it.
        const missed = res.seq > from && res.seq <= this.lastSeq && this.#queue.items().some((x) => x.id === id);
        return missed ? this.api.postEvent(this.roomId, { id, blob }) : res;
      },
      onOutcome: (o, rejected) => this.#onQueueOutcome(o, rejected),
      onRateLimit: (message) => {
        this.#rateLimitMessage = message;
        if (!this.#stopped) this.#emit({ kind: "sync" });
      },
    });
  }

  // open imports the room key, fetches the room info, loads the newest snapshot when there is one
  // and then the events after it (PROTOCOL.md §6.3), and loads the rest of the log. A broken
  // snapshot is ignored and the board loads from the events; when the newest one
  // cannot be read, the one behind it is tried. A server of a newer format version makes the
  // session outdated. When the snapshot and every fetched event fail to decrypt with this key, the
  // link's key is wrong for the room and open throws SessionError("key_mismatch").
  static async open(link: Link, deps: SessionDeps = {}): Promise<RoomSession> {
    const key = await importKey(link.key);
    const api = deps.api ?? new ApiClient({ secret: link.secret });
    const now = deps.now ?? (() => Date.now());
    const info = await api.getRoom(link.roomId);
    const session = new RoomSession(link, key, api, now, info, deps);
    // A member id stored on this device (rooms on this device, P2-03) is picked up here.
    session.#memberId = getRoom(link.roomId)?.memberId ?? null;
    // A server of a newer format version than this page: the board still loads, but this tab
    // writes no snapshot and asks the user to reload (PROTOCOL.md §4.6).
    if ((info.formatVersion ?? 1) > FORMAT_VERSION) session.#markOutdated();
    // Newest snapshot first; null = none, the room loads from the first event.
    const restored = await session.#loadSnapshot();
    if (restored !== null) {
      session._confirmed = restored.state;
      session.#snapshotSeq = restored.upToSeq;
    }
    await session.#loadNow();
    // key_mismatch only when nothing at all could be decrypted with this key: a snapshot or a
    // single event that decrypted proves the key is right, and the rest is corruption, shown as
    // unreadable (PROTOCOL.md §3, FR-E2E-05).
    const noEventDecrypted = session.#decryptFailsTotal === session.#fetchedTotal;
    const hadData = session.#fetchedTotal > 0 || session.#snapshotSeen;
    if (hadData && noEventDecrypted && !session.#snapshotDecrypted) {
      throw new SessionError("key_mismatch");
    }
    return session;
  }

  get info(): RoomInfo {
    return this.#info;
  }

  // setLinkVersions records the link versions the server answered to the owner's Share dialog, so
  // the next dialog of this page starts from them and not from the versions of the page load.
  setLinkVersions(versions: { view: number; edit: number }): void {
    this.#info = { ...this.#info, linkVersions: versions };
  }

  // takeInfo keeps an answer with the room info. The request was room activity, so lastActivityAt is the time
  // on the server right now. A slow answer can be older than a "room" message that came meanwhile: what the
  // message said stays then.
  #takeInfo(info: RoomInfo): void {
    const last = this.#info as RoomInfo | undefined;
    this.#info = last && this.#usedAt(last) > this.#usedAt(info) ? { ...info, ...roomFields(last) } : info;
    this.#clockAhead = info.lastActivityAt - this.#now();
    this.#emit({ kind: "room" });
  }

  // usedAt orders what the server said about the timer by the last activity it counts from. A change of the limit is
  // activity too. The time of an unused room does not depend on the limit.
  #usedAt({ expiresAt, inactivityDays }: RoomInfo): number {
    return this.isUnused ? expiresAt : expiresAt - inactivityDays * DAY_MS;
  }

  // refreshInfo asks for the room info again and says whether it came. It is room activity: only for a person
  // who comes back to the board (views/board.ts), never on a timer (FR-TTL-01).
  async refreshInfo(): Promise<boolean> {
    try {
      this.#takeInfo(await this.api.getRoom(this.roomId));
      return true;
    } catch {
      return false;
    }
  }

  // keepFor sets after how many days without activity the room is deleted (owner only).
  async keepFor(days: number): Promise<void> {
    this.#takeInfo(await this.api.patchRoom(this.roomId, days));
  }

  // isUnused says that nobody changed anything since the room was made.
  get isUnused(): boolean {
    return this.lastSeq <= SETUP_EVENTS;
  }

  // expiresAt is when the server deletes the room if nobody uses it any more, as far as this page knows: the
  // newest change in the log counts from its time on the server. The time of an unused room is the server's setting.
  get expiresAt(): number {
    const { expiresAt, inactivityDays } = this.#info;
    const changedAt = Number(this.#lastMark?.split("@")[1] ?? 0);
    return this.isUnused ? expiresAt : Math.max(expiresAt, changedAt + inactivityDays * DAY_MS);
  }

  // serverNow is the time on the server, whatever the clock of this device says. The time left is never more
  // than the limit.
  serverNow(): number {
    return Math.max(this.#now() + this.#clockAhead, this.expiresAt - this.#info.inactivityDays * DAY_MS);
  }

  // Use the latest room info, including a refresh after an unknown event.
  get limits(): BoardLimits {
    return this.#info.limits ?? DEFAULT_LIMITS;
  }

  get role(): RoomInfo["role"] {
    return this.#info.role;
  }

  // state is the displayed state: confirmed events plus pending own events re-applied on top.
  get state(): BoardState {
    return this.#displayed;
  }

  // confirmedState is the state built only from server events.
  get confirmedState(): BoardState {
    return this._confirmed;
  }

  // lastSeq is the confirmed last applied seq (the stream resumes with after=lastSeq).
  get lastSeq(): number {
    return this._confirmed.lastSeq;
  }

  // status is the connection status of the room stream.
  get status(): StreamStatus {
    return this._status;
  }

  // pendingCount is the number of own events queued or awaiting confirmation.
  get pendingCount(): number {
    return this.#queue.items().length;
  }

  // unsentCount is the number of own events the server has no answer for yet (queued or in a retry
  // wait). P2-FIX-03b warns before the tab closes while one is unsent.
  get unsentCount(): number {
    return this.#queue.unsentCount;
  }

  // unsentChanges are the changes unsentCount counts, in the order they were made.
  get unsentChanges(): Change[] {
    return this.#queue.items().filter((x) => x.sentSeq === null).map(changeOf);
  }

  // rateLimitMessage is the queue's countdown while the server asks us to pause.
  get rateLimitMessage(): string | null {
    return this.#rateLimitMessage;
  }

  // syncError is the stable code (see api/messages.ts) of the last failed catch-up or reload, or
  // null while syncing works. The session retries by itself; P2-FIX-03b shows it on the board.
  get syncError(): string | null {
    return this.#syncError;
  }

  // fatalCode is the code of the permanent failure that ended this session, or null. The "fatal"
  // event tells it once; a view that subscribes later reads it here.
  get fatalCode(): string | null {
    return this.#fatalCode;
  }

  // outdated reports that the server has a newer format version than this page (PROTOCOL.md
  // §4.6). The board then asks the user to reload and this page writes no snapshot.
  get outdated(): boolean {
    return this.#outdated;
  }

  // actor is the envelope actor of this link ("link:view" | "link:edit" | "link:owner").
  get actor(): string {
    return `link:${this.#info.role}`;
  }

  get memberId(): string | null {
    return this.#memberId;
  }

  setMemberId(id: string): void {
    this.#memberId = id;
    // The member id arrived after start() (a fresh room joins later): show this tab at once.
    this.#presenceSender?.postNow();
  }

  // unreadable is the number of events that failed to decrypt or validate.
  get unreadable(): number {
    return this.#unreadable;
  }

  // historyGapFrom is the first seq that is missing because older events were compacted on the
  // server and no usable snapshot covers them (PROTOCOL.md §6.3), or null when the history is
  // complete.
  get historyGapFrom(): number | null {
    return this.#historyGapFrom;
  }

  // snapshotTooLarge reports that this board is too large for a snapshot (PROTOCOL.md §6.3): the
  // server then keeps every event and the room only grows until content is deleted.
  get snapshotTooLarge(): boolean {
    return this.#snapshotTooLarge;
  }

  // pendingSnapshot is the background snapshot write started by the last load, or null. load()
  // never awaits it; tests await it to observe the write.
  get pendingSnapshot(): Promise<void> | null {
    return this.#snapshotWrite;
  }

  // start opens the live stream (PROTOCOL.md §7): events arrive via receive, the connection status
  // via the status events, presence via handlePresence. It also starts this tab's own encrypted
  // presence (P2-17). Idempotent.
  async start(): Promise<void> {
    if (this.#stream !== null) return;
    const makeStream = this.#streamFactory ?? ((o: EventStreamOptions) => new EventStream(o));
    this.#stream = makeStream({
      api: this.api,
      roomId: this.roomId,
      after: () => (this.#askedAfter = this.lastSeq),
      onEvent: (env) => {
        this.receive(env).catch(this.#onSyncFailure);
      },
      onPresence: (msg) => this.handlePresence(msg),
      onRoom: (msg) => this.handleRoom(msg),
      onReset: (lastSeq) => {
        const restores = this.#restores;
        this.#enqueue(() => this.#resetNow(lastSeq, restores)).catch(this.#onSyncFailure);
      },
      onStatus: (s) => {
        this._status = s;
        if (s === "online") this.#sendWaiting();
        this.#emit({ kind: "status", status: s });
      },
      onOpen: () => {
        this.#opens += 1;
        void this.#sync(async () => {
          if (this.#checked) return; // sendWaiting can have done it
          // The board can have been loaded again since the request, to a lower lastSeq. The stream then
          // leaves out the events up to askedAfter. And it brings nothing for an answered change that a
          // snapshot covers. A whole catch-up settles both.
          const wholeStream = this.#askedAfter <= this.lastSeq && this.unsentCount === this.pendingCount;
          await this.#catchUpNow(wholeStream);
        });
      },
      onFatal: (code) => this.#fatal(code),
    });
    this.#stream.start();
    this.#startPresence();
  }

  // sendWaiting sends the queued changes when the connection is back: they do not wait out the backoff
  // of the time without it. The server can have come back with an older backup that lacks a change it
  // had answered (PROTOCOL.md §7). While one is not confirmed yet the log is read first, so that such
  // a change is sent again before the ones made after it.
  #sendWaiting(): void {
    if (this.unsentCount === 0 || this.unsentCount === this.pendingCount) this.#queue.retryNow();
    else void this.retrySync().then(() => this.#queue.retryNow());
  }

  // handlePresence forwards one stream presence message to the subscribers; the view decodes it with
  // the room key (the session never parses presence content, P2-17).
  handlePresence(msg: { actor: string; blob: string }): void {
    this.#emit({ kind: "presence", actor: msg.actor, blob: msg.blob });
  }

  // handleRoom takes one "room" stream message (PROTOCOL.md §7), of a change or of a stream that just opened: the
  // room info follows the server and the subscribers are told, so the header's AI connector badge changes at once (P3-02).
  handleRoom(msg: RoomMessage): void {
    this.#info = { ...this.#info, ...roomFields(msg) };
    this.#emit({ kind: "room" });
    void this.checkTokens(); // a web connector token that came or went changes the token list
  }

  // isRevoked says whether the member is an agent whose API token was revoked (P2-FIX-36), as far
  // as this session knows (checkTokens). An arrow property: views hand it on as a lookup.
  readonly isRevoked = (memberId: string): boolean => this.#revoked.has(memberId);

  // checkTokens asks the server for the room's active API tokens and marks every agent member
  // whose token is not among them as revoked. Subscribers get a "state" event when a mark was
  // added or a token got known, so every open view shows it. It runs on a "room" message (one comes when the stream opens) and
  // when a view that shows or offers agents opens (People, Assign, Activity, the tokens page).
  // No request is made in a room without agent members, and none with a view link: the server
  // gives the list to edit and owner links only, so a view link never shows the mark. A failed
  // request leaves the names as they are — the mark is extra information, not a state the page
  // depends on — and the next check asks again. Calls that overlap share one request.
  checkTokens(): Promise<void> {
    if (this.#tokenCheck !== null) return this.#tokenCheck;
    if (this.#stopped || this.#info.role === "view") return Promise.resolve();
    // Only agents that are members now are judged: a token is registered before its member joins,
    // so a member that joins while the list is on its way is never taken for revoked.
    const agents = Object.keys(this.#displayed.members).filter((id) => TOKEN_MEMBER_ID_RE.test(id) && !this.#revoked.has(id));
    if (agents.length === 0) return Promise.resolve();
    const log = this.#restores;
    this.#tokenCheck = Promise.resolve()
      .then(() => this.api.listTokens(this.roomId))
      .then((tokens) => {
        if (log !== this.#restores) return; // the answer can be of before the restored backup
        const active = new Map(tokens.map((t) => [t.tokenId, t]));
        let added = false;
        for (const id of agents) {
          const token = active.get(id.slice(TOKEN_MEMBER_PREFIX_LENGTH));
          if (token === undefined) this.#revoked.add(id);
          else if (this.tokenOf.has(id)) continue;
          else this.tokenOf.set(id, token);
          added = true;
        }
        if (added && !this.#stopped) this.#emit({ kind: "state" });
      })
      .catch(() => {
        // offline or refused: see above
      })
      .finally(() => {
        this.#tokenCheck = null;
        if (log !== this.#restores) void this.checkTokens();
      });
    return this.#tokenCheck;
  }

  // startPresence posts one "I am here" blob now and every 20 s while the tab is visible. Presence
  // is best effort: it never queues, retries or reports an error (PROTOCOL.md §7).
  #startPresence(): void {
    if (this.#presenceSender !== null) return;
    this.#presenceSender = new PresenceSender({
      post: async (blob) => {
        // A post cannot succeed while the stream is offline: skip it, the next tick tries again.
        if (this._status === "offline") return;
        await this.api.postPresence(this.roomId, blob);
      },
      build: () => this.#buildPresence(),
      doc: this.#presenceDoc,
    });
    this.#presenceSender.start();
  }

  // answerPresence says "I am here" to somebody who just came; people is how many are online now.
  answerPresence(people: number): void {
    this.#presenceSender?.answer(people);
  }

  // buildPresence seals this member's presence payload: the member id, the device's display name
  // ("" for a view link, shown as "Viewer") and this page's clock.
  #buildPresence(): Promise<string> {
    const memberId = this.#memberId;
    if (memberId === null) return Promise.reject(new SessionError("no_member"));
    const name = getRoom(this.roomId)?.memberName ?? "";
    return encodePresence(this.#key, this.roomId, { v: 1, memberId, name, at: this.#now() });
  }

  // readPresence decodes one presence blob with the room key. The session owns the key, so the view
  // gets the parsed payload and never touches crypto itself (P2-17).
  readPresence(blob: string): Promise<PresencePayload | null> {
    return decodePresence(this.#key, this.roomId, blob);
  }

  // flush resolves when every queued event got a server answer, or with false after timeoutMs
  // (persistent network failure). Used by the room creator, which must not finish before the
  // first two events are stored.
  async flush(timeoutMs = 15_000): Promise<boolean> {
    const drained = this.#queue.drained();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([drained.then(() => true as const), timeout]);
    } finally {
      clearTimeout(timer); // a drain must not leave the 15 s timer armed
    }
  }

  // stop ends the stream, own presence and the queue (router navigation away from the board).
  stop(): void {
    this.#stopped = true;
    this.#stream?.stop();
    this.#stream = null;
    this.#presenceSender?.stop();
    this.#presenceSender = null;
    this.#queue.stop();
    this.#clearSyncTimer();
    for (const id of Object.keys(this.#confirmTimers)) this.#clearConfirmTimer(id);
  }

  #clearSyncTimer(): void {
    clearTimeout(this.#syncTimer);
    this.#syncTimer = undefined;
  }

  // enqueue runs task after every earlier task on the apply chain. A failure rejects the returned
  // promise but never blocks later tasks. Every event apply goes through here, so no two applies
  // overlap and lastSeq never goes back (P2-FIX-03a).
  #enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.applyChain.then(() => (this.#fatalCode === null ? task() : undefined)); // no request after the end
    this.applyChain = run.catch(() => undefined);
    return run;
  }

  get #checked(): boolean {
    return this.#checkedOpen === this.#opens;
  }

  // load fetches every event after lastSeq and applies them in seq order, then notifies the
  // subscribers once. A network error rejects and leaves the session unchanged.
  load(): Promise<void> {
    return this.#enqueue(() => this.#loadNow());
  }

  // fetchEvents loads every event after base onto it, without touching the session; a network
  // error rejects and leaves the session unchanged. When the first stored event is beyond the next seq
  // the older events were compacted: gapFrom is set (PROTOCOL.md §6.3). Every page also holds the event
  // at lastSeq, which lastMark names (null: not known yet). null when the log does not hold it: an older
  // backup was restored since.
  async #fetchEvents(base: BoardState, lastMark: string | null, gapFrom: number | null): Promise<Batch | null> {
    const b = batchOn(base, lastMark, gapFrom); // one copy for all pages
    let after = Math.max(0, base.lastSeq - 1);
    for (;;) {
      const start = b.state.lastSeq;
      const page = await this.api.getEvents(this.roomId, after, 500);
      const at = page.events.find((env) => env.seq === start);
      const mark = at === undefined ? null : markOf(at);
      if (page.lastSeq < start || (after < start && b.lastMark !== null && mark !== b.lastMark)) return null;
      b.lastMark = mark ?? b.lastMark;
      for (const env of page.events) {
        if (env.seq <= b.state.lastSeq) continue;
        if (env.seq > b.state.lastSeq + 1) b.gapFrom ??= env.seq;
        await this.#applyStored(b, env);
      }
      const { lastSeq } = b.state;
      if (page.events.length === 0 || lastSeq >= page.lastSeq) return b;
      after = lastSeq > start ? lastSeq - 1 : lastSeq; // a page with nothing new is not asked for again
    }
  }

  // applyStored applies one event of the log to a batch. An event that cannot be read counts as
  // unreadable and still moves lastSeq on, so one bad event never blocks the rest (FR-E2E-05): the
  // board shows "Some data could not be read".
  async #applyStored(b: Batch, env: Envelope): Promise<void> {
    b.fetched += 1;
    b.lastMark = markOf(env);
    b.seen.set(env.id, env.seq);
    try {
      const payload = await decryptEnvelope(this.#key, this.roomId, env);
      // The log is in the order of the server, so what an own change finds here is what it replaces.
      const items = this.#queue.items();
      const own = items.find((x) => x.id === env.id);
      if (own !== undefined) own.replaced = unseenTexts(replacedTexts(b.state, changeOf(own)), own.seen, items.map(changeOf));
      if (!applyRecording(b.state, env, payload, b.details)) b.ignored.push(env.id);
    } catch (err) {
      b.state.lastSeq = Math.max(b.state.lastSeq, env.seq);
      b.unreadable += 1;
      if (err instanceof CryptoError && err.code === "decrypt") b.decryptFails += 1;
      this.#onUnreadable(err);
    }
  }

  // take makes a batch the confirmed state. A seq names one event for ever, so a detail never goes stale.
  #take(b: Batch): void {
    this._confirmed = b.state;
    for (const [seq, d] of b.details) this.#confirmedDetails.set(seq, d);
    this.#lastMark = b.lastMark;
    this.#historyGapFrom = b.gapFrom;
    this.#fetchedTotal += b.fetched;
    this.#decryptFailsTotal += b.decryptFails;
    this.#unreadable += b.unreadable;
  }

  // loadNow is load inside the apply chain: applies the fetched events, confirms the own events
  // they cover, rebuilds the displayed state and triggers the background snapshot write.
  async #loadNow(): Promise<void> {
    const open = this.#opens;
    const b = await this.#fetchEvents(this._confirmed, this.#lastMark, this.#historyGapFrom);
    if (b === null) return this.#reloadFromSnapshot(true);
    this.#take(b);
    this.#checkedOpen = open;
    this.#settle(b.ignored);
    this.#snapshotRetryAt = 0; // a load is a new start: it does not wait out an earlier failure
    this.#maybeWriteSnapshot();
  }

  // receive applies one envelope coming from the stream (or a catch-up page). Duplicates are
  // ignored; a gap triggers a catch-up first. Exported for tests; it joins the apply chain like the
  // stream callback does. The last one that waits tells the state, whatever becomes of it.
  receive(env: Envelope): Promise<void> {
    const open = this.#opens;
    this.#arriving++;
    return this.#enqueue(async () => {
      this.#arriving--;
      try {
        // An event of an earlier connection can belong to a log that is gone; this one sends it again.
        if (open === this.#opens) await this.#receiveNow(env);
      } finally {
        this.#tellState();
      }
    });
  }

  // tellState tells the subscribers once about many events that came together: every "state" draws the whole
  // board (P3-FIX-13).
  #tellState(): void {
    if (this.#untold && this.#arriving === 0) this.#emit({ kind: "state" });
  }

  // receiveNow is receive inside the apply chain: no other apply runs while it awaits its decrypt,
  // so an event is never applied twice and lastSeq never goes back (P2-FIX-03a).
  async #receiveNow(env: Envelope): Promise<void> {
    if (!Number.isInteger(env.seq) || env.seq <= this.lastSeq) return;
    if (!this.#checked) return; // the check failed: its retry catches up
    const restores = this.#restores;
    if (env.seq > this.lastSeq + 1) await this.#catchUpNow();
    if (this.#restores !== restores) return; // it is from the log that is gone, or the reload read it
    if (env.seq <= this.lastSeq) return; // the catch-up applied it already
    if (this.#isReplaced(env)) return this.#reloadFromSnapshot(true);
    const b = batchOn(this._confirmed, this.#lastMark, this.#historyGapFrom);
    await this.#applyStored(b, env);
    this.#take(b);
    this.#settle(b.ignored, b.seen);
    this.#maybeWriteSnapshot();
  }

  // resetNow reloads the board when the server's log ends before this page's state: the operator
  // restored an older backup, so events this page shows are gone and their seqs are given out
  // again (PROTOCOL.md §7). restores is the count when the message came: the check of the log on the
  // same connect can have loaded the backup since, whose log can be past lastSeq already. Runs only
  // inside the apply chain.
  async #resetNow(lastSeq: number, restores: number): Promise<void> {
    if (lastSeq < this.lastSeq && restores === this.#restores) await this.#reloadFromSnapshot(true);
  }

  // isReplaced says whether the event shows that the log was replaced by an older backup and has grown
  // again since (PROTOCOL.md §7): another event stands where the server stored a change of this page,
  // or an own change stands below one that was sent before it.
  #isReplaced(env: Envelope): boolean {
    const items = this.#queue.items();
    const own = items.findIndex((x) => x.id === env.id);
    return items.some((x, i) => x.sentSeq !== null && i !== own && (x.sentSeq === env.seq || (i < own && x.sentSeq > env.seq)));
  }

  // catchUpNow fetches the missed events after lastSeq and applies them through the same rules as
  // receiveNow. When the first stored event is beyond lastSeq + 1 the older events were compacted:
  // reload from the snapshot exactly like the first load, then re-apply pending. Runs only inside
  // the apply chain. Every page also holds the event at lastSeq: another one there shows an older
  // backup whose log has grown past this page since. checkOnly asks for that event alone: the stream
  // that was just opened sends the newer ones.
  async #catchUpNow(checkOnly = false): Promise<void> {
    const open = this.#opens;
    let after = Math.max(0, this.lastSeq - 1);
    for (;;) {
      const answered = this.#queue.items().filter((x) => x.sentSeq !== null);
      const page = await this.api.getEvents(this.roomId, after, checkOnly ? 1 : 500);
      const start = this.lastSeq;
      const at = page.events.find((env) => env.seq === start);
      const newer = page.events.filter((env) => env.seq > start);
      // The log ends before this page's state or before a change the server had answered already:
      // an older backup (resetNow). The second case is a backup that lacks only what this page has
      // not seen on the stream yet.
      const end = page.lastSeq;
      const lastMark = at === undefined ? this.#lastMark : markOf(at);
      const otherLast = this.#lastMark !== null && lastMark !== this.#lastMark;
      if (end < start || otherLast || answered.some((x) => (x.sentSeq ?? 0) > end) || newer.some((env) => this.#isReplaced(env))) {
        return this.#reloadFromSnapshot(true);
      }
      // Without the event at lastSeq nothing shows that this is still the same log.
      const lastGone = after < start && at === undefined && this.#lastMark !== null;
      if (lastGone || (newer.length > 0 && newer[0]!.seq > start + 1)) return this.#reloadFromSnapshot(false);
      this.#lastMark = lastMark;
      if (checkOnly) {
        this.#checkedOpen = open;
        return;
      }
      const b = batchOn(this._confirmed, lastMark, this.#historyGapFrom);
      for (const env of newer) await this.#applyStored(b, env);
      this.#take(b);
      this.#settle(b.ignored, b.seen);
      if (page.events.length === 0 || this.lastSeq >= page.lastSeq) break;
      after = newer.length > 0 ? this.lastSeq - 1 : this.lastSeq; // a page with nothing new is not asked for again
    }
    this.#checkedOpen = open;
    this.#maybeWriteSnapshot();
  }

  // reloadFromSnapshot rebuilds the confirmed state from the snapshot and the events after it like
  // open() does (PROTOCOL.md §6.3), then re-applies pending on top. Everything is built in local
  // variables and assigned at once, so a failed call leaves the old board on screen. restoredLog says
  // that the log was replaced by an older backup: the answers to own changes that are not in it no
  // longer hold, so these changes are sent again. Runs only inside the apply chain.
  async #reloadFromSnapshot(restoredLog: boolean): Promise<void> {
    const open = this.#opens;
    // The same loader as the first load: the newest snapshot, else the one behind it, else the
    // events (PROTOCOL.md §6.3).
    const restored = await this.#loadSnapshot();
    const upToSeq = restored?.upToSeq ?? 0;
    const b = await this.#fetchEvents(restored?.state ?? initialState(this.#info.limits), null, null);
    if (b === null) throw new SessionError("log_replaced");
    const passed = await this.#stillStored(b.seen, upToSeq);
    // After a restored backup neither the old snapshot position nor the old details hold.
    const wentBack = restoredLog || b.state.lastSeq < this.lastSeq;
    if (wentBack) {
      this.#confirmedDetails.clear();
      this.#restores += 1;
      this.#revoked.clear(); // a token that was revoked since the backup works again
    }
    if (restored !== null || wentBack) this.#snapshotSeq = upToSeq;
    this.#unreadable = 0; // only the reloaded range counts
    this.#take(b);
    this.#checkedOpen = open;
    this.#passed = passed;
    this.#settle(b.ignored, b.seen, wentBack);
    if (wentBack) void this.checkTokens(); // a check that is on its way asks again by itself
    this.#maybeWriteSnapshot();
  }

  // stillStored gives the passed changes that the loaded log holds. The seq of one can belong to a log
  // that is gone, also when the snapshot reaches past it. So those the snapshot can cover are looked up,
  // with one request; one that is not found no longer counts. seen are the loaded events after upToSeq.
  async #stillStored(seen: ReadonlyMap<string, number>, upToSeq: number): Promise<PassedChange[]> {
    const places = new Map(seen);
    const covered = this.#passed.filter((p) => p.seq <= upToSeq).map((p) => p.seq);
    if (covered.length > 0) {
      const after = Math.min(...covered) - 1;
      const page = await this.api.getEvents(this.roomId, after, Math.min(500, Math.max(...covered) - after));
      for (const env of page.events) places.set(env.id, env.seq);
    }
    return this.#passed.flatMap((p) => {
      const seq = places.get(p.id);
      return seq === undefined ? [] : [{ ...p, seq }];
    });
  }

  // settle ends the apply of confirmed events: the own events among them leave the queue, the
  // displayed state is built again and the subscribers are told. seen are the events that arrived (id
  // to seq), ignored the ids of those the reducer did not apply. An own change among the
  // ignored ones lost against a change that was stored first (its column was deleted, say): it is
  // reported as rejected, not as saved, unless the board is as it wanted anyway. sendAgain sends the
  // own events that are not among seen once more: their seqs belong to a log that is gone.
  // What becomes of an own change is told at once, the changes of others when no more events wait.
  #settle(ignored: string[], seen: ReadonlyMap<string, number> = new Map(), sendAgain = false): void {
    let lost: PendingItem[] = [];
    let replaced: Change[] = [];
    const pending = this.pendingCount;
    this.#queue.batch(() => {
      this.#renewOvertaken(ignored, seen, sendAgain);
      const items = this.#queue.items();
      lost = items.filter((x) => ignored.includes(x.id) && !isDone(this._confirmed, x.payload));
      replaced = items.flatMap((x) =>
        x.replaced !== undefined && seen.has(x.id) && !ignored.includes(x.id) ? [{ type: x.payload.type, data: { ...x.payload.data, ...x.replaced } }] : [],
      );
      for (const id of items.map((x) => x.id)) {
        if (!seen.has(id)) continue;
        this.#queue.confirm(id);
        this.#clearConfirmTimer(id);
      }
      if (sendAgain) this.#queue.sendAgain();
      this.#confirmApplied();
    });
    this.#recompute();
    this.#untold = true;
    if (lost.length > 0) this.#emit({ kind: "state", rollback: true });
    else if (this.pendingCount < pending) this.#emit({ kind: "state" });
    else this.#tellState();
    for (const item of lost) this.#reject(item, "not_applied", messageFor("not_applied"));
    for (const change of replaced) this.#emit({ kind: "replaced", change });
  }

  // renewOvertaken keeps the order in which this person made their changes. After a restored backup an
  // own change can be in the log already while one that was made before it is missing, or stands after
  // it. The earlier one would undo it (an older title over the newer one), or was needed by it (a new
  // card and its description). Such a change is sent once more, as a new event after the earlier one.
  // A change that has nothing to do with the earlier one, or that would change nothing any more,
  // stays as it is. A reload does not see the changes its snapshot covers: only the answer to sending
  // such a change again says where it stands. The earlier one can have left the queue by then, so
  // passed remembers it for as long as others wait.
  #renewOvertaken(ignored: string[], seen: ReadonlyMap<string, number>, restoredLog: boolean): void {
    const earlier: { id: string; payload: Payload; seq: number | null }[] = [...this.#passed]; // seq null: not in the log
    for (const { id, payload, sentSeq } of [...this.#queue.items()]) {
      const answered = restoredLog || sentSeq === null || sentSeq > this.lastSeq ? null : sentSeq;
      let seq = seen.get(id) ?? answered;
      const at = seq;
      const late = at === null ? [] : earlier.filter((e) => e.seq === null || e.seq > at);
      if (late.length > 0 && (ignored.includes(id) || late.some((e) => isRelated(e.payload, payload)))) {
        const waiting = earlier.filter((e) => e.seq === null).map((e) => e.payload);
        if (this.#appliesAfter(waiting, payload)) {
          this.#queue.renew(id, newId(16));
          this.#clearConfirmTimer(id);
          seq = null;
        }
      }
      earlier.push({ id, payload, seq });
    }
    const stored = earlier.flatMap((e) => (e.seq === null ? [] : [{ ...e, seq: e.seq }]));
    this.#passed = stored.length < earlier.length ? stored : [];
  }

  // appliesAfter says whether the reducer would apply a change once the waiting ones are stored.
  #appliesAfter(waiting: Payload[], payload: Payload): boolean {
    const s = draftOf(this._confirmed);
    waiting.forEach((p, i) => applyToDraft(s, this.#pendingEnvelope("", p, i), p));
    return applyToDraft(s, this.#pendingEnvelope("", payload, waiting.length), payload);
  }

  // reject tells the subscribers that an own change did not come to the board.
  #reject(item: PendingItem, code: string, message: string): void {
    this.#emit({ kind: "rejected", message, code, change: changeOf(item) });
  }

  // loadSnapshot reads the newest snapshot of the room and returns the state it holds, or null
  // when there is none or none can be read (PROTOCOL.md §6.3). It assigns no board state: the
  // callers do that once their own steps succeeded. It records the flags the board shows and marks
  // the session outdated when a snapshot comes from a newer format version. When the newest
  // snapshot does not decrypt or parse, the snapshot behind it is tried once.
  async #loadSnapshot(): Promise<{ state: BoardState; upToSeq: number } | null> {
    let before: number | undefined;
    for (let tries = 0; tries < 2; tries++) {
      const snap = await this.api.getSnapshot(this.roomId, before);
      if (snap === null) return null;
      this.#snapshotSeen = true;
      if (snap.formatVersion > FORMAT_VERSION) {
        // A newer app wrote it: this page cannot read it and an older snapshot would not be better.
        this.#markOutdated();
        return null;
      }
      const state = await this.#readSnapshot(snap);
      if (state !== null) return { state, upToSeq: snap.upToSeq };
      before = snap.upToSeq;
    }
    return null;
  }

  // readSnapshot decrypts and parses one snapshot body into a board state, or null when it does
  // not decrypt, does not parse or does not cover its own position. A successful decrypt proves
  // the key matches the room, so it is recorded even when parsing then fails.
  async #readSnapshot(snap: SnapshotBody): Promise<BoardState | null> {
    try {
      const plaintext = await aeadOpen(this.#key, this.roomId, "snapshot", snap.blob);
      this.#snapshotDecrypted = true;
      const parsed = parseSnapshotState(decodeUtf8(plaintext), this.limits);
      return parsed?.lastSeq === snap.upToSeq ? parsed : null;
    } catch {
      return null;
    }
  }

  // onUnreadable records one event this client could not decrypt or validate. It changes neither
  // the counting nor the lastSeq advance of the caller. A payload that decrypted but has an
  // unknown type or version may come from a newer format version: snapshots wait until the
  // server's version is known (PROTOCOL.md §4.6).
  #onUnreadable(err: unknown): void {
    if (!isFutureEvent(err)) return;
    this.#futureSeen = true;
    void this.#checkFormat();
  }

  // checkFormat asks the server for its format version, one request at a time, after an event of
  // an unknown kind (PROTOCOL.md §4.6). A newer version makes this page outdated; the same version
  // means the event was junk and snapshots resume. A failed request keeps them stopped until the
  // next unknown event tries again.
  async #checkFormat(): Promise<void> {
    if (this.#checksFormat) return;
    this.#checksFormat = true;
    // Without an answer futureSeen stays set, so no snapshot is written meanwhile.
    if (await this.refreshInfo()) {
      if ((this.#info.formatVersion ?? 1) > FORMAT_VERSION) this.#markOutdated();
      else this.#futureSeen = false;
    }
    this.#checksFormat = false;
  }

  // markOutdated records once that this page is older than the server's format version and tells
  // the board, which shows the reload note.
  #markOutdated(): void {
    if (this.#outdated) return;
    this.#outdated = true;
    this.#emit({ kind: "outdated" });
  }

  // pendingEnvelope builds the display-only envelope of a pending event (seq = confirmed lastSeq
  // + position, never stored, blob empty).
  #pendingEnvelope(id: string, payload: Payload, index: number): Envelope {
    return { seq: this._confirmed.lastSeq + index + 1, id, actor: this.actor, ts: payload.at, blob: "" };
  }

  // recompute rebuilds the displayed state: confirmed + pending re-applied in queue order.
  #recompute(): void {
    const items = this.#queue.items();
    const s = items.length === 0 ? this._confirmed : draftOf(this._confirmed);
    const pending = new Map<number, EntryDetail>();
    items.forEach((item, i) => {
      applyRecording(s, this.#pendingEnvelope(item.id, item.payload, i), item.payload, pending);
    });
    this.#displayed = s;
    this.#pendingDetails = pending;
  }

  // entryDetail returns what the event with that seq said beyond its stored history or audit
  // entry, or undefined when this page did not apply it from the event (older than the snapshot
  // the board loaded from). A seq above the confirmed lastSeq is a pending own event.
  entryDetail(seq: number): EntryDetail | undefined {
    return seq > this._confirmed.lastSeq ? this.#pendingDetails.get(seq) : this.#confirmedDetails.get(seq);
  }

  // emit calls every listener synchronously in subscription order; a throwing listener is caught
  // and does not stop the others. After "fatal" nothing is told any more: a page has taken the board's place.
  #emit(e: SessionEvent): void {
    if (this.#fatalCode !== null && e.kind !== "fatal") return;
    if (e.kind === "state") this.#untold = false;
    for (const listener of this.#listeners) {
      try {
        listener(e);
      } catch {
        // A broken listener must not break the others.
      }
    }
  }

  #clearConfirmTimer(id: string): void {
    clearTimeout(this.#confirmTimers[id]);
    delete this.#confirmTimers[id];
  }

  // confirmApplied removes every queued item whose event is now in the confirmed state, by server
  // seq, and clears its confirm timer. A load or reload covers own events that the stream never
  // sent back, so a pending item never survives its own event (P2-FIX-03a).
  #confirmApplied(): void {
    for (const id of this.#queue.confirmUpTo(this.lastSeq)) this.#clearConfirmTimer(id);
  }

  // onSyncFailure records a failed catch-up or reload and retries it by itself with the reconnect
  // backoff. A missing or forbidden credential is permanent: the stream and the queue stop and the
  // board shows the failure (hard rule 4). The error code is never content (FR-E2E-05).
  readonly #onSyncFailure = (err: unknown): void => {
    if (this.#stopped) return;
    const permanent = permanentCode(err);
    if (permanent !== null) {
      this.#fatal(permanent);
      return;
    }
    this.#syncError = err instanceof ApiError ? err.code : "network";
    this.#emit({ kind: "sync" });
    // retrySync clears the timer.
    this.#syncTimer ??= setTimeout(() => void this.retrySync(), backoffDelay(this.#syncAttempts++));
  };

  // retrySync catches up at once and clears the sync error when it works. It never rejects: a
  // failure goes back through onSyncFailure. The board's retry control uses it (P2-FIX-03b).
  retrySync(): Promise<void> {
    return this.#sync(() => this.#catchUpNow());
  }

  // sync is retrySync for any task of the apply chain that catches up.
  #sync(catchUp: () => Promise<void>): Promise<void> {
    this.#clearSyncTimer();
    if (this.#stopped) return Promise.resolve();
    return this.#enqueue(catchUp).then(
      () => {
        if (this.#syncError !== null) {
          this.#syncError = null;
          this.#syncAttempts = 0;
          this.#emit({ kind: "sync" });
        }
      },
      this.#onSyncFailure,
    );
  }

  // retryPending sends the queued events at once instead of waiting out the backoff (the room
  // creator's "Try again"). The session does the same itself when the stream is online again.
  retryPending(): void {
    this.#queue.retryNow();
  }

  #onQueueOutcome(o: QueueOutcome, rejected?: PendingItem): void {
    if (o.kind === "stored") {
      // Still shown optimistically until the event arrives on the stream; if it does not within
      // confirmTimeoutMs, catch up (the stream may be down or slow).
      this.#clearConfirmTimer(o.id);
      this.#confirmTimers[o.id] = setTimeout(() => {
        delete this.#confirmTimers[o.id];
        if (this.#queue.items().some((x) => x.id === o.id)) {
          this.#enqueue(() => this.#catchUpNow()).catch(this.#onSyncFailure);
        }
      }, confirmTimeoutMs);
      return;
    }
    if (o.kind === "rejected") {
      this.#clearConfirmTimer(o.id);
      this.#recompute();
      this.#emit({ kind: "state", rollback: true });
      if (rejected !== undefined) this.#reject(rejected, o.code, o.message);
      return;
    }
    this.#fatal(o.code);
  }

  // end ends the session as when the server says that the room is gone, with the code of the page to show.
  end(code: GoneCode): void {
    this.whenGone = undefined;
    this.#fatal(code);
  }

  // fatal stops the live layer and reports a permanent failure (the board shows the error page). A change that
  // still waits to be told comes first: the page gives back what was typed on the board as the views know it.
  #fatal(code: string): void {
    if (this.#stopped) return;
    if (code === "room_not_found" && this.whenGone) return this.whenGone();
    if (this.#untold) this.#emit({ kind: "state" });
    this.#fatalCode = code;
    this.stop();
    this.#emit({ kind: "fatal", code });
  }

  // maybeWriteSnapshot starts a background snapshot write when this client may write one: role is
  // not view, no write is running, the log ran SNAPSHOT_WRITE_THRESHOLD ahead of the last written
  // snapshot and the history has no gap (never snapshot an incomplete state). Errors never reach
  // the UI and are never logged with content; they are retried after the next load or, on an open
  // board, with the first event after snapshotRetryMs. A board that is too large for a snapshot is
  // tried again only after SNAPSHOT_WRITE_THRESHOLD more events (PROTOCOL.md §6.3).
  // Everybody loads the board from the snapshot, so the log is asked right before the upload whether
  // it still holds the last event: a page can wake up long after its last check.
  #maybeWriteSnapshot(): void {
    if (this.#info.role === "view") return;
    if (this.#snapshotWrite !== null) return;
    if (this.#historyGapFrom !== null) return;
    // This page is out of date, or an event of an unknown kind is not resolved yet: the snapshot
    // could lack a change this page skipped (PROTOCOL.md §4.6).
    if (this.#outdated || this.#futureSeen) return;
    if (this._confirmed.lastSeq - this.#snapshotSeq < SNAPSHOT_WRITE_THRESHOLD) return;
    if (this._confirmed.lastSeq < this.#snapshotSkipUntil || Date.now() < this.#snapshotRetryAt) return;
    const state = this._confirmed;
    const upToSeq = state.lastSeq;
    const lastMark = this.#lastMark;
    const run = (async () => {
      try {
        const blob = await seal(this.#key, this.roomId, "snapshot", encodeUtf8(serializeState(state)));
        if (blob.length > MAX_SNAPSHOT_BLOB) {
          this.#setSnapshotTooLarge(upToSeq);
          return;
        }
        if (this.#fatalCode !== null) return;
        const { events } = await this.api.getEvents(this.roomId, upToSeq - 1, 1);
        if (events[0]?.seq !== upToSeq || markOf(events[0]) !== lastMark) throw new SessionError("log_replaced");
        await this.api.putSnapshot(this.roomId, { upToSeq, blob, formatVersion: FORMAT_VERSION });
        this.#snapshotSeq = upToSeq;
        this.#setSnapshotTooLarge(null);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          // This page is older than the server's format version and must not write snapshots any
          // more (PROTOCOL.md §4.6). Otherwise another client wrote a newer snapshot (or ours was
          // ahead); either way this one is not retried.
          if (err.code === "outdated_client") this.#markOutdated();
          this.#snapshotSeq = upToSeq;
        } else if (err instanceof ApiError && err.status === 413) {
          this.#setSnapshotTooLarge(upToSeq); // a proxy with a lower body limit than the server
        } else {
          // Any other error keeps snapshotSeq unchanged and is retried later.
          this.#snapshotRetryAt = Date.now() + snapshotRetryMs;
        }
      } finally {
        this.#snapshotWrite = null;
      }
    })();
    this.#snapshotWrite = run;
  }

  // setSnapshotTooLarge records that the snapshot at upToSeq was too large to store, or with null
  // that one was stored, and tells the board when that changed.
  #setSnapshotTooLarge(upToSeq: number | null): void {
    const tooLarge = upToSeq !== null;
    this.#snapshotSkipUntil = tooLarge ? upToSeq + SNAPSHOT_WRITE_THRESHOLD : 0;
    if (this.#snapshotTooLarge === tooLarge) return;
    this.#snapshotTooLarge = tooLarge;
    this.#emit({ kind: "size" });
  }

  // send applies one own change optimistically, then queues it for sending (serialised, so the
  // server order is the order of the calls). The result tells the caller whether the change was
  // accepted into the pending queue; server rejections arrive as a "rejected" session event.
  send(type: string, raw: Record<string, unknown>, eventId?: string): Promise<SendResult> {
    const data = wellFormed(raw); // this page shows the text that everybody else will read
    // Read now, as the person who presses Save sees it: a change by someone else can arrive while
    // this one is encrypted.
    const replaced = replacedTexts(this.#displayed, { type, data });
    const run = this.#sendChain.then(() => this.#doSend(type, data, replaced, eventId));
    this.#sendChain = run.catch(() => undefined);
    return run;
  }

  // refuse is the answer to a change that is not taken: a stable code and plain words.
  #refuse(code: string, message = messageFor(code)): SendResult {
    return { ok: false, code, message };
  }

  // refusedAsStopped is the answer to a send after the session ended: the queue sends nothing any
  // more, so taking the change would only make it look saved. The caller keeps the text.
  #refusedAsStopped(): SendResult {
    return this.#refuse(this.#fatalCode ?? "closed");
  }

  async #doSend(type: string, data: Record<string, unknown>, replaced: Record<string, string>, eventId?: string): Promise<SendResult> {
    if (this.#stopped) return this.#refusedAsStopped();
    if (this.#info.role === "view") return this.#refuse("forbidden", "This link is view-only.");
    if (this._status === "offline") return this.#refuse("offline");
    let by = this.#memberId;
    if (by === null) {
      // member.joined may be the first event of a fresh device: it carries its own member id.
      if (type === T_MEMBER_JOINED && typeof data.memberId === "string") by = data.memberId;
      else return this.#refuse("no_member");
    }
    const payload: Payload = { v: 1, type, by, at: this.#now(), data };
    const v = validatePayload(payload);
    if (!v.ok) return this.#refuse("bad_request", "This change is not valid.");
    const id = eventId ?? newId(16);
    // Optimistic check: would the reducer apply it on the displayed state?
    const env = this.#pendingEnvelope(id, payload, this.#queue.items().length);
    if (!apply(this.#displayed, env, payload).applied) return this.#refuse("ignored");
    let blob: string;
    try {
      blob = await encryptPayload(this.#key, this.roomId, v.payload);
    } catch {
      this.#emit({ kind: "rejected", message: messageFor("encrypt") });
      return this.#refuse("encrypt");
    }
    // The server would refuse it after the form let go of the text; here the form still keeps it.
    if (blob.length > MAX_EVENT_BLOB) return this.#refuse("payload_too_large");
    if (this.#stopped) return this.#refusedAsStopped(); // it ended while the change was encrypted
    // Another submission or an incoming event may have taken the last slot since the UI
    // checked. Include pending changes and leave no await between this check and enqueue.
    if (type === T_CARD_CREATED || type === T_COLUMN_CREATED) {
      const kind = type === T_CARD_CREATED ? "card" : "column";
      const message = checkCanCreate(this.#displayed, this.limits, kind);
      if (message !== null) return this.#refuse(`${kind}_limit`, message);
    }
    const earlier = this.#queue.items().map(changeOf);
    const seen = seenTexts(replaced, { type, data }, earlier);
    this.#queue.enqueue({ id, payload: v.payload, blob, attempts: 0, sentSeq: null, seen });
    this.#recompute();
    this.#emit({ kind: "state" });
    return { ok: true, id };
  }

  // join creates a fresh member id, sends member.joined and stores the id (session + the device
  // record, when there is one) on success. On failure the session keeps memberId = null.
  async join(name: string, kind: "human" | "agent" = "human"): Promise<void> {
    const memberId = newId(8);
    const res = await this.send(T_MEMBER_JOINED, { memberId, name, kind });
    if (!res.ok) throw new SessionError(res.code === "forbidden" ? "read_only" : "invalid_event");
    this.#memberId = memberId;
    await updateRoom(this.roomId, { memberId, memberName: name, joined: true });
  }

  // subscribe registers a listener for session events and returns an unsubscribe function.
  subscribe(listener: (e: SessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}
