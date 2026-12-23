// The Server-Sent Events reader of the web app (PROTOCOL.md §7). The browser uses fetch with a
// streaming body, not EventSource, because the stream needs the Authorization header. EventStream
// reconnects with backoff, resumes with after=lastSeq, watches a keep-alive timeout and follows the
// browser's online/offline events.
import { ApiClient, ApiError, permanentCode } from "../api/client";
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
  let pendingCr = false;
  return {
    push(chunk: string): void {
      let next = chunk;
      if (pendingCr) {
        pendingCr = false;
        if (next.startsWith("\n")) next = next.slice(1);
      }
      buf += next;
      for (;;) {
        let end = -1;
        let len = 0;
        for (let i = 0; i < buf.length; i++) {
          const c = buf.charCodeAt(i);
          if (c === 10) {
            end = i;
            len = 1;
            break;
          }
          if (c === 13) {
            end = i;
            if (i === buf.length - 1) {
              len = 1;
              pendingCr = true;
            } else {
              len = buf.charCodeAt(i + 1) === 10 ? 2 : 1;
            }
            break;
          }
        }
        if (end < 0) break;
        const line = buf.slice(0, end);
        buf = buf.slice(end + len);
        if (line === "") {
          if (data.length > 0) {
            onMessage({ event: event === "" ? "message" : event, data: data.join("\n") });
          }
          event = "";
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue; // comment (keep-alive)
        const colon = line.indexOf(":");
        let field: string;
        let value: string;
        if (colon < 0) {
          field = line;
          value = "";
        } else {
          field = line.slice(0, colon);
          value = line[colon + 1] === " " ? line.slice(colon + 2) : line.slice(colon + 1);
        }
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

// parseRoomMessage reads the data of a "room" message, or returns null when a field is missing or
// has the wrong type.
function parseRoomMessage(raw: unknown): RoomMessage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  if (!num(r.expiresAt) || !num(r.inactivityDays) || typeof r.webConnectorActive !== "boolean") return null;
  if (r.webConnectorSince !== null && !num(r.webConnectorSince)) return null;
  return {
    expiresAt: r.expiresAt,
    inactivityDays: r.inactivityDays,
    webConnectorActive: r.webConnectorActive,
    webConnectorSince: r.webConnectorSince,
  };
}

// parseReset reads the data of a "reset" message, or returns null when it is malformed.
function parseReset(data: string): number | null {
  try {
    const raw = JSON.parse(data) as { lastSeq?: unknown } | null;
    const n = raw?.lastSeq;
    return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

// StreamStatus is the connection status of the room stream.
export type StreamStatus = "connecting" | "online" | "offline";

// EventStreamOptions are the callbacks and knobs of an EventStream.
export interface EventStreamOptions {
  api: ApiClient;
  roomId: string;
  after: () => number; // read on every (re)connect: the session's confirmed lastSeq
  onEvent: (env: Envelope) => void;
  onPresence: (msg: { actor: string; blob: string }) => void;
  onRoom?: (msg: RoomMessage) => void; // the room's timer and web connector state changed (P3-02)
  onReset?: (lastSeq: number) => void; // the server's log ends at lastSeq, before this client's
  onStatus: (s: StreamStatus) => void;
  onOpen?: () => void; // every (re)connect, before its first message; onStatus tells only changes
  onFatal: (code: string) => void; // "unauthorized" | "room_not_found" | "forbidden"
  watchdogMs?: number; // default 60_000; keep-alive is 25 s (PROTOCOL.md §7)
  offlineAfterMs?: number; // default 2_000
}

function isEnvelopeShape(x: unknown): x is Envelope {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.seq === "number" && Number.isInteger(r.seq) && r.seq >= 1 &&
    typeof r.id === "string" && typeof r.actor === "string" && typeof r.blob === "string" &&
    typeof r.ts === "number" && Number.isFinite(r.ts)
  );
}

// EventStream keeps one room's SSE stream open, reconnecting until stop() or a fatal error.
export class EventStream {
  private readonly api: ApiClient;
  private readonly roomId: string;
  private readonly after: () => number;
  private readonly onEvent: (env: Envelope) => void;
  private readonly onPresence: (msg: { actor: string; blob: string }) => void;
  private readonly onRoom: ((msg: RoomMessage) => void) | null;
  private readonly onReset: ((lastSeq: number) => void) | null;
  private readonly onStatus: (s: StreamStatus) => void;
  private readonly onOpen: (() => void) | null;
  private readonly onFatal: (code: string) => void;
  private readonly watchdogMs: number;
  private readonly offlineAfterMs: number;

  private running = false;
  private browserOffline = false;
  private attempt = 0;
  private rateLimitUntil = 0;
  private status: StreamStatus = "connecting";
  private statusInit = false;
  private ctrl: AbortController | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private _dropped = 0;

  private readonly onWindowOffline = (): void => {
    if (!this.running) return;
    this.browserOffline = true;
    this.clearBackoff();
    this.ctrl?.abort();
    this.setStatus("offline");
  };
  private readonly onWindowOnline = (): void => {
    if (!this.running) return;
    this.browserOffline = false;
    this.clearBackoff();
    this.clearOfflineTimer();
    if (Date.now() >= this.rateLimitUntil) this.attempt = 0;
    // A fresh connection also covers the wake from sleep, when the old socket looks live but is
    // dead; the superseded-controller guard in connect() is what stops a reconnect loop
    // (P2-REVIEW).
    this.connect();
  };

  constructor(o: EventStreamOptions) {
    this.api = o.api;
    this.roomId = o.roomId;
    this.after = o.after;
    this.onEvent = o.onEvent;
    this.onPresence = o.onPresence;
    this.onRoom = o.onRoom ?? null;
    this.onReset = o.onReset ?? null;
    this.onStatus = o.onStatus;
    this.onOpen = o.onOpen ?? null;
    this.onFatal = o.onFatal;
    this.watchdogMs = o.watchdogMs ?? 60_000;
    this.offlineAfterMs = o.offlineAfterMs ?? 2_000;
  }

  // droppedMessages counts stream messages that were malformed and dropped.
  get droppedMessages(): number {
    return this._dropped;
  }

  // start begins connecting; it is idempotent.
  start(): void {
    if (this.running) return;
    this.running = true;
    window.addEventListener("offline", this.onWindowOffline);
    window.addEventListener("online", this.onWindowOnline);
    this.setStatus("connecting");
    this.connect();
  }

  // stop aborts everything and removes the window listeners; nothing fires afterwards.
  stop(): void {
    this.running = false;
    this.clearBackoff();
    this.clearOfflineTimer();
    this.clearWatchdog();
    this.ctrl?.abort();
    this.ctrl = null;
    window.removeEventListener("offline", this.onWindowOffline);
    window.removeEventListener("online", this.onWindowOnline);
  }

  private setStatus(s: StreamStatus): void {
    if (this.status === s && this.statusInit) return;
    this.status = s;
    this.statusInit = true;
    this.onStatus(s);
  }

  private clearBackoff(): void {
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private clearOfflineTimer(): void {
    if (this.offlineTimer !== null) {
      clearTimeout(this.offlineTimer);
      this.offlineTimer = null;
    }
  }

  private clearWatchdog(): void {
    if (this.watchdog !== null) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private resetWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      this.ctrl?.abort(); // silence → reconnect
    }, this.watchdogMs);
  }

  // markConnecting enters the connecting state and arms the offline timer. Once the status is
  // offline it stays offline until a stream opens: a new reconnect attempt is no sign that the
  // server is back. Before P3-FIX-01 every failed attempt went back to "connecting", which hid the
  // offline banner for offlineAfterMs and showed it again, so the page looked online between
  // attempts while nothing was connected.
  private markConnecting(): void {
    if (this.status === "offline") return;
    this.setStatus("connecting");
    if (this.offlineTimer === null) {
      this.offlineTimer = setTimeout(() => {
        this.offlineTimer = null;
        if (this.running && this.status === "connecting") this.setStatus("offline");
      }, this.offlineAfterMs);
    }
  }

  private scheduleReconnect(retryAfter?: number): void {
    if (!this.running || this.browserOffline) return;
    this.clearWatchdog();
    const wait = Math.max(backoffDelay(this.attempt++), (retryAfter ?? 0) * 1000);
    if (retryAfter !== undefined) this.rateLimitUntil = Date.now() + wait;
    this.reconnectIn(wait);
  }

  private reconnectIn(ms: number): void {
    this.clearBackoff();
    this.markConnecting();
    // The browser's timer uses a signed 32-bit delay. Recheck a longer wait on wake.
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null;
      this.connect();
    }, Math.min(ms, 2_147_483_647));
  }

  private fatal(code: string): void {
    if (!this.running) return;
    this.running = false;
    this.clearBackoff();
    this.clearOfflineTimer();
    this.clearWatchdog();
    this.ctrl?.abort();
    this.ctrl = null;
    window.removeEventListener("offline", this.onWindowOffline);
    window.removeEventListener("online", this.onWindowOnline);
    this.onFatal(code);
  }

  private connect(): void {
    if (!this.running) return;
    // Waking from sleep or coming online must not skip the server's wait.
    const remaining = this.rateLimitUntil - Date.now();
    if (remaining > 0) {
      this.reconnectIn(remaining);
      return;
    }
    this.rateLimitUntil = 0;
    this.ctrl?.abort();
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    const signal = ctrl.signal;
    // A superseded loop (a newer connect took over, or stop()) must not schedule another one: only
    // the controller that currently owns the stream may reconnect (P2-REVIEW).
    const superseded = (): boolean => this.ctrl !== ctrl;
    this.resetWatchdog();
    void (async () => {
      try {
        const res = await this.api.openStream(this.roomId, this.after(), signal);
        if (!this.running) return;
        if (signal.aborted) {
          // Aborted while connecting (watchdog): reconnect as if the request had failed — unless a
          // newer connect already owns the stream.
          if (!superseded()) this.scheduleReconnect();
          return;
        }
        this.attempt = 0;
        this.clearOfflineTimer();
        this.setStatus("online");
        this.onOpen?.();
        this.resetWatchdog();
        const parser = createSseParser((m) => this.onSse(m));
        const reader = res.body?.getReader();
        if (reader === undefined) {
          this.scheduleReconnect();
          return;
        }
        const dec = new TextDecoder();
        // Race every read against the abort signal: the watchdog, window-offline and stop() abort
        // the controller, and the read loop must notice even when the body itself never errors.
        const aborted = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), aborted]);
          if (done) break;
          if (!this.running) return;
          if (signal.aborted) {
            if (!superseded()) this.scheduleReconnect();
            return;
          }
          this.resetWatchdog();
          parser.push(dec.decode(value, { stream: true }));
        }
        // The server ended the stream: reconnect with catch-up.
        this.scheduleReconnect();
      } catch (err) {
        if (!this.running || this.browserOffline || superseded()) return;
        if (err instanceof ApiError) {
          if (err.status === 429) {
            this.scheduleReconnect(err.retryAfter ?? 0);
            return;
          }
          const permanent = permanentCode(err);
          if (permanent !== null) {
            this.fatal(permanent);
            return;
          }
        }
        // Abort (watchdog), network failure, 5xx, a proxy's own error page: retry with backoff.
        this.scheduleReconnect();
      }
    })();
  }

  private onSse(m: SseMessage): void {
    if (!this.running) return;
    if (m.event === "event") {
      let raw: unknown;
      try {
        raw = JSON.parse(m.data);
      } catch {
        this._dropped += 1;
        return;
      }
      if (!isEnvelopeShape(raw)) {
        this._dropped += 1;
        return;
      }
      this.onEvent(raw);
      return;
    }
    if (m.event === "presence") {
      let raw: unknown;
      try {
        raw = JSON.parse(m.data);
      } catch {
        this._dropped += 1;
        return;
      }
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const r = raw as Record<string, unknown>;
        if (typeof r.actor === "string" && typeof r.blob === "string") {
          this.onPresence({ actor: r.actor, blob: r.blob });
          return;
        }
      }
      this._dropped += 1;
      return;
    }
    if (m.event === "room") {
      let raw: unknown;
      try {
        raw = JSON.parse(m.data);
      } catch {
        this._dropped += 1;
        return;
      }
      const msg = parseRoomMessage(raw);
      if (msg === null) {
        this._dropped += 1;
        return;
      }
      this.onRoom?.(msg);
      return;
    }
    if (m.event === "reset") {
      const lastSeq = parseReset(m.data);
      if (lastSeq === null) {
        this._dropped += 1;
        return;
      }
      this.onReset?.(lastSeq);
      return;
    }
    // Other event names (Phase 4 adds burned) are ignored.
  }
}
