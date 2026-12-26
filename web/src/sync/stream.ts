// The Server-Sent Events reader of the web app (PROTOCOL.md §7). The browser uses fetch with a
// streaming body, not EventSource, because the stream needs the Authorization header. EventStream
// reconnects with backoff, resumes with after=lastSeq, watches a keep-alive timeout and follows the
// browser's online/offline events.
import { listen } from "../listen";
import { ApiClient, ApiError, permanentCode } from "../api/client";
import { isStr, tryJson } from "../model/json";
import { int, isBool, isNum, orNull, pick, shape, type Fields } from "../model/shape";
import type { Envelope } from "../model/types";
import { backoffDelay } from "./backoff";

// SseMessage is one dispatched SSE message.
export type SseMessage = { event: string; data: string };

// createSseParser returns a parser fed with text chunks; it calls onMessage once per complete
// message. Line ends are \n, \r\n or \r; a chunk may end mid-line; ":"-lines are comments; "event:"
// and "data:" strip one leading space; several data: lines join with \n; an empty line dispatches
// when data is present; the event name defaults to "message"; id:/retry: and other fields are
// ignored.
export function createSseParser(onMessage: (m: SseMessage) => void): { push(chunk: string): void } {
  let buf = "";
  let event = "";
  let data: string[] = [];
  // A CR at the end of a chunk may be the first half of a CRLF: the line is delivered at once, and
  // the LF of the next chunk is swallowed instead of ending an empty line early (P2-REVIEW).
  let afterCr = false;
  return {
    push(chunk: string): void {
      buf += afterCr && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
      afterCr = buf.endsWith("\r");
      const lines = buf.split(/\r\n|\r|\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          if (data.length > 0) onMessage({ event: event || "message", data: data.join("\n") });
          event = "";
          data = [];
          continue;
        }
        // A comment (keep-alive) has an empty field name.
        const [, field, value = ""] = /^([^:]*)(?:: ?(.*))?$/s.exec(line) ?? [];
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    },
  };
}

// RoomMessage is the data of a "room" stream message (PROTOCOL.md §7): the room's timer and its
// web connector state. The server sends it when a web connector token is created or revoked.
export type RoomMessage = {
  expiresAt: number;
  inactivityDays: number;
  webConnectorActive: boolean;
  webConnectorSince: number | null;
};

const roomMessage: Fields<RoomMessage> = {
  expiresAt: isNum,
  inactivityDays: isNum,
  webConnectorActive: isBool,
  webConnectorSince: orNull(isNum),
};
type PresenceMessage = { actor: string; blob: string };
const presenceMessage: Fields<PresenceMessage> = { actor: isStr, blob: isStr };
const isReset = shape<{ lastSeq: number }>({ lastSeq: int(0) });
const isEnvelope = shape<Envelope>({ seq: int(1), id: isStr, actor: isStr, ts: isNum, blob: isStr });

// StreamStatus is the connection status of the room stream.
export type StreamStatus = "connecting" | "online" | "offline";

// EventStreamOptions are the callbacks and knobs of an EventStream.
export interface EventStreamOptions {
  api: ApiClient;
  roomId: string;
  after: () => number; // read on every (re)connect: the session's confirmed lastSeq
  onEvent: (env: Envelope) => void;
  onPresence: (msg: PresenceMessage) => void;
  onRoom?: (msg: RoomMessage) => void; // the room's timer and web connector state changed (P3-02)
  onReset?: (lastSeq: number) => void; // the server's log ends at lastSeq, before this client's
  onStatus: (s: StreamStatus) => void;
  onOpen?: () => void; // every (re)connect, before its first message; onStatus tells only changes
  onFatal: (code: string) => void; // "unauthorized" | "room_not_found" | "forbidden"
  watchdogMs?: number; // default 60_000; keep-alive is 25 s (PROTOCOL.md §7)
  offlineAfterMs?: number; // default 2_000
}

// EventStream keeps one room's SSE stream open, reconnecting until stop() or a fatal error.
export class EventStream {
  readonly #o: EventStreamOptions;

  #running = false;
  #browserOffline = false;
  #attempt = 0;
  #rateLimitUntil = 0;
  #status: StreamStatus = "connecting";
  #statusInit = false;
  #ctrl: AbortController | null = null;
  #backoffTimer: ReturnType<typeof setTimeout> | undefined;
  #offlineTimer: ReturnType<typeof setTimeout> | undefined;
  #watchdog: ReturnType<typeof setTimeout> | undefined;
  #stopListening = (): void => {};
  #dropped = 0;

  readonly #onWindowOffline = (): void => {
    this.#browserOffline = true;
    clearTimeout(this.#backoffTimer);
    this.#ctrl?.abort();
    this.#setStatus("offline");
  };
  readonly #onWindowOnline = (): void => {
    this.#browserOffline = false;
    clearTimeout(this.#backoffTimer);
    this.#clearOfflineTimer();
    if (Date.now() >= this.#rateLimitUntil) this.#attempt = 0;
    // A fresh connection also covers the wake from sleep, when the old socket looks live but is
    // dead; the superseded-controller guard in connect() is what stops a reconnect loop
    // (P2-REVIEW).
    this.#connect();
  };

  constructor(o: EventStreamOptions) {
    this.#o = o;
  }

  // droppedMessages counts stream messages that were malformed and dropped.
  get droppedMessages(): number {
    return this.#dropped;
  }

  // start begins connecting; it is idempotent.
  start(): void {
    if (this.#running) return;
    this.#running = true;
    const stops = [listen(window, "offline", this.#onWindowOffline), listen(window, "online", this.#onWindowOnline)];
    this.#stopListening = () => {
      for (const stop of stops) stop();
    };
    this.#setStatus("connecting");
    this.#connect();
  }

  // stop aborts everything and removes the window listeners; nothing fires afterwards.
  stop(): void {
    this.#running = false;
    clearTimeout(this.#backoffTimer);
    this.#clearOfflineTimer();
    clearTimeout(this.#watchdog);
    this.#ctrl?.abort();
    this.#ctrl = null;
    this.#stopListening();
  }

  #setStatus(s: StreamStatus): void {
    if (this.#status === s && this.#statusInit) return;
    this.#status = s;
    this.#statusInit = true;
    this.#o.onStatus(s);
  }

  #clearOfflineTimer(): void {
    clearTimeout(this.#offlineTimer);
    this.#offlineTimer = undefined;
  }

  #resetWatchdog(): void {
    clearTimeout(this.#watchdog);
    // silence → reconnect
    this.#watchdog = setTimeout(() => this.#ctrl?.abort(), this.#o.watchdogMs ?? 60_000);
  }

  // markConnecting enters the connecting state and arms the offline timer. Once the status is
  // offline it stays offline until a stream opens: a new reconnect attempt is no sign that the
  // server is back. Before P3-FIX-01 every failed attempt went back to "connecting", which hid the
  // offline banner for offlineAfterMs and showed it again, so the page looked online between
  // attempts while nothing was connected.
  #markConnecting(): void {
    if (this.#status === "offline") return;
    this.#setStatus("connecting");
    this.#offlineTimer ??= setTimeout(() => {
      this.#offlineTimer = undefined;
      if (this.#running && this.#status === "connecting") this.#setStatus("offline");
    }, this.#o.offlineAfterMs ?? 2_000);
  }

  #scheduleReconnect(retryAfter?: number): void {
    if (!this.#running || this.#browserOffline) return;
    clearTimeout(this.#watchdog);
    const wait = Math.max(backoffDelay(this.#attempt++), (retryAfter ?? 0) * 1000);
    if (retryAfter !== undefined) this.#rateLimitUntil = Date.now() + wait;
    this.#reconnectIn(wait);
  }

  #reconnectIn(ms: number): void {
    clearTimeout(this.#backoffTimer);
    this.#markConnecting();
    // The browser's timer uses a signed 32-bit delay. Recheck a longer wait on wake.
    this.#backoffTimer = setTimeout(() => this.#connect(), Math.min(ms, 2_147_483_647));
  }

  #fatal(code: string): void {
    if (!this.#running) return;
    this.stop();
    this.#o.onFatal(code);
  }

  #connect(): void {
    if (!this.#running) return;
    // Waking from sleep or coming online must not skip the server's wait.
    const remaining = this.#rateLimitUntil - Date.now();
    if (remaining > 0) {
      this.#reconnectIn(remaining);
      return;
    }
    this.#rateLimitUntil = 0;
    this.#ctrl?.abort();
    const ctrl = new AbortController();
    this.#ctrl = ctrl;
    const signal = ctrl.signal;
    // A superseded loop (a newer connect took over, or stop()) must not schedule another one: only
    // the controller that currently owns the stream may reconnect (P2-REVIEW).
    const superseded = (): boolean => this.#ctrl !== ctrl;
    this.#resetWatchdog();
    // The watchdog, window-offline, stop() and a newer connect abort this one: catch decides.
    const checkAborted = (): void => {
      if (signal.aborted) throw new Error("aborted");
    };
    void (async () => {
      try {
        const res = await this.#o.api.openStream(this.#o.roomId, this.#o.after(), signal);
        checkAborted();
        this.#attempt = 0;
        this.#clearOfflineTimer();
        this.#setStatus("online");
        this.#o.onOpen?.();
        this.#resetWatchdog();
        const parser = createSseParser((m) => this.#onSse(m));
        const reader = res.body?.getReader();
        if (reader === undefined) throw new Error("no body");
        const dec = new TextDecoder();
        // Race every read against the abort signal: the watchdog, window-offline and stop() abort
        // the controller, and the read loop must notice even when the body itself never errors.
        const aborted = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), aborted]);
          if (done) break;
          checkAborted();
          this.#resetWatchdog();
          parser.push(dec.decode(value, { stream: true }));
        }
        // The server ended the stream: reconnect with catch-up.
        this.#scheduleReconnect();
      } catch (err) {
        if (!this.#running || this.#browserOffline || superseded()) return;
        if (err instanceof ApiError) {
          if (err.status === 429) return this.#scheduleReconnect(err.retryAfter ?? 0);
          const permanent = permanentCode(err);
          if (permanent !== null) return this.#fatal(permanent);
        }
        // Abort (watchdog), network failure, 5xx, a proxy's own error page: retry with backoff.
        this.#scheduleReconnect();
      }
    })();
  }

  #onSse(m: SseMessage): void {
    if (!this.#running) return;
    const raw = tryJson(m.data);
    if (m.event === "event") {
      if (isEnvelope(raw)) return this.#o.onEvent(raw);
    } else if (m.event === "presence") {
      const msg = pick(raw, presenceMessage);
      if (msg !== null) return this.#o.onPresence(msg);
    } else if (m.event === "room") {
      const msg = pick(raw, roomMessage);
      if (msg !== null) return this.#o.onRoom?.(msg);
    } else if (m.event === "reset") {
      if (isReset(raw)) return this.#o.onReset?.(raw.lastSeq);
    } else {
      return; // other names are ignored (after "burned" the stream ends, and the next answer is 404)
    }
    this.#dropped += 1;
  }
}
