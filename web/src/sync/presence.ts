// Encrypted presence (P2-17, FR-LINK-06 / FR-E2E-02): each open board posts a small encrypted
// "I am here" blob every 20 s; the server only relays it (PROTOCOL.md §6.1, §7) and never stores
// it. Names travel encrypted and are never logged or stored here either.
import { open, seal } from "../crypto/aead";
import { validShortId } from "../crypto/secrets";
import { wellFormed } from "../model/json";
import { codePoints, trimAscii } from "../model/validate";

export interface PresencePayload {
  v: 1;
  memberId: string;
  name: string; // display name, "" for view links
  at: number; // ms, the sender's clock
}

const MAX_NAME = 40; // code points (PROTOCOL.md §7)

// encodePresence seals a presence payload with the room key, purpose "presence".
export async function encodePresence(key: CryptoKey, roomId: string, p: PresencePayload): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(wellFormed(p)));
  return seal(key, roomId, "presence", bytes);
}

// decodePresence opens a presence blob and checks its shape. Any decrypt, parse or shape error
// yields null — the caller ignores the message (presence is best effort).
export async function decodePresence(key: CryptoKey, roomId: string, blob: string): Promise<PresencePayload | null> {
  let raw: unknown;
  try {
    const bytes = await open(key, roomId, "presence", blob);
    raw = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (typeof r.memberId !== "string" || !validShortId(r.memberId)) return null;
  if (typeof r.name !== "string") return null;
  const name = trimAscii(r.name);
  if (codePoints(name) > MAX_NAME) return null;
  if (typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
  return { v: 1, memberId: r.memberId, name, at: r.at };
}

export interface OnlineEntry {
  memberId: string;
  name: string;
  lastSeen: number;
  self: boolean;
}

const DEFAULT_TTL_MS = 60_000;

// MAX_PRESENCE_AGE_MS is how old a presence message may be before the receiver ignores it: an
// older one is a replay, or the sender's clock is far behind. Proposed value, see OQ-27.
export const MAX_PRESENCE_AGE_MS = 10 * 60_000;

// OnlineList is who is on the board right now: one entry per member id, keyed by the receipt time
// (not the sender's clock, so a wrong clock still expires correctly). Your own entry never expires.
export class OnlineList {
  private readonly ttlMs: number;
  private readonly entries = new Map<string, OnlineEntry>();

  constructor(ttlMs: number = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  // seen records one presence message at receipt time now. A message whose own time is more than
  // MAX_PRESENCE_AGE_MS before now is ignored: it is a replay, or the sender's clock is far behind
  // (OQ-27). Your own blob comes back on the stream too: it must not downgrade your own entry,
  // which never expires and is shown as yours (the view takes your name from the state anyway).
  seen(p: PresencePayload, now: number): void {
    if (now - p.at > MAX_PRESENCE_AGE_MS) return;
    const existing = this.entries.get(p.memberId);
    if (existing !== undefined && existing.self) return;
    this.entries.set(p.memberId, { memberId: p.memberId, name: p.name, lastSeen: now, self: false });
  }

  // setSelf always lists this device, whatever its last message was.
  setSelf(memberId: string, name: string): void {
    this.entries.set(memberId, { memberId, name, lastSeen: Number.POSITIVE_INFINITY, self: true });
  }

  // online returns the live entries: yourself first, then people by name, then viewers ("" names).
  // Entries past the TTL are deleted, so the map never grows with members who left (P2-FIX-03b).
  online(now: number): OnlineEntry[] {
    const live: OnlineEntry[] = [];
    for (const [id, e] of [...this.entries]) {
      if (!e.self && now - e.lastSeen > this.ttlMs) {
        this.entries.delete(id);
        continue;
      }
      live.push(e);
    }
    live.sort((a, b) => {
      if (a.self !== b.self) return a.self ? -1 : 1;
      const av = a.name === "" ? 1 : 0;
      const bv = b.name === "" ? 1 : 0;
      if (av !== bv) return av - bv; // viewers last
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0;
    });
    return live;
  }
}

// PresenceDoc is the slice of Document the sender needs (a fake in tests).
export interface PresenceDoc {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

const DEFAULT_INTERVAL_MS = 20_000;

export interface PresenceSenderOpts {
  post: (blob: string) => Promise<void>;
  build: () => Promise<string>;
  intervalMs?: number;
  doc?: PresenceDoc;
}

// PresenceSender posts one blob at start, then every intervalMs while the page is visible. A hidden
// tab stops the timer; showing it again sends at once. Failed posts are ignored (best effort).
export class PresenceSender {
  private readonly post: (blob: string) => Promise<void>;
  private readonly build: () => Promise<string>;
  private readonly intervalMs: number;
  private readonly doc: PresenceDoc;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(o: PresenceSenderOpts) {
    this.post = o.post;
    this.build = o.build;
    this.intervalMs = o.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.doc = o.doc ?? document;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.doc.addEventListener("visibilitychange", this.onVisibility);
    this.sendNow();
    this.startTimer();
  }

  stop(): void {
    this.started = false;
    this.doc.removeEventListener("visibilitychange", this.onVisibility);
    this.clearTimer();
  }

  private readonly onVisibility = (): void => {
    if (!this.started) return;
    if (this.doc.visibilityState === "visible") {
      this.sendNow();
      this.startTimer();
    } else {
      this.clearTimer();
    }
  };

  private sendNow(): void {
    void (async () => {
      try {
        const blob = await this.build();
        await this.post(blob);
      } catch {
        // best effort: the next tick tries again
      }
    })();
  }

  // postNow sends one blob at once, outside the interval: the member id or name just became known,
  // so the others should see this tab without waiting for the next tick.
  postNow(): void {
    if (!this.started) return;
    this.sendNow();
  }

  private startTimer(): void {
    this.clearTimer();
    this.timer = setInterval(() => {
      if (this.doc.visibilityState !== "visible") return;
      this.sendNow();
    }, this.intervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
