// Encrypted presence (P2-17, FR-LINK-06 / FR-E2E-02): each open board posts a small encrypted
// "I am here" blob every 20 s; the server only relays it (PROTOCOL.md §6.1, §7) and never stores
// it. Names travel encrypted and are never logged or stored here either.
import { open, seal } from "../crypto/aead";
import { validShortId } from "../crypto/secrets";
import { isStr, wellFormed } from "../model/json";
import { isNum, oneOf, shape } from "../model/shape";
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

const isPayload = shape<PresencePayload>({ v: oneOf(1), memberId: validShortId, name: isStr, at: isNum });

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
  if (!isPayload(raw)) return null;
  const name = trimAscii(raw.name);
  return codePoints(name) > MAX_NAME ? null : { v: 1, memberId: raw.memberId, name, at: raw.at };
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
  readonly #ttlMs: number;
  readonly #entries = new Map<string, OnlineEntry>();

  constructor(ttlMs: number = DEFAULT_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  // seen records one presence message at receipt time now. A message whose own time is more than
  // MAX_PRESENCE_AGE_MS before now is ignored: it is a replay, or the sender's clock is far behind
  // (OQ-27). Your own blob comes back on the stream too: it must not downgrade your own entry,
  // which never expires and is shown as yours (the view takes your name from the state anyway).
  // The answer is true for somebody who was not in the list.
  seen(p: PresencePayload, now: number): boolean {
    if (now - p.at > MAX_PRESENCE_AGE_MS) return false;
    const existing = this.#entries.get(p.memberId);
    if (existing !== undefined && existing.self) return false;
    this.#entries.set(p.memberId, { memberId: p.memberId, name: p.name, lastSeen: now, self: false });
    return existing === undefined;
  }

  // setSelf always lists this device, whatever its last message was.
  setSelf(memberId: string, name: string): void {
    this.#entries.set(memberId, { memberId, name, lastSeen: Number.POSITIVE_INFINITY, self: true });
  }

  // online returns the live entries: yourself first, then people by name, then viewers ("" names).
  // Entries past the TTL are deleted, so the map never grows with members who left (P2-FIX-03b).
  online(now: number): OnlineEntry[] {
    const live: OnlineEntry[] = [];
    for (const [id, e] of [...this.#entries]) {
      if (!e.self && now - e.lastSeen > this.#ttlMs) {
        this.#entries.delete(id);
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

// SHARE_MS keeps the answers of everybody in a room under the server's limit of 120 presence posts a
// minute for a link: with n people online, one of them answers at most every n * SHARE_MS, so that all
// of them together send at most 60,000 / SHARE_MS, about 86, a minute.
const SHARE_MS = 700;

export interface PresenceSenderOpts {
  post: (blob: string) => Promise<void>;
  build: () => Promise<string>;
  intervalMs?: number;
  doc?: PresenceDoc;
}

// PresenceSender posts one blob at start, then every intervalMs while the page is visible. A hidden
// tab stops the timer; showing it again sends at once. Failed posts are ignored (best effort).
// Every post starts the interval again, so an answer to a newcomer takes the place of the next post.
export class PresenceSender {
  readonly #o: PresenceSenderOpts;
  readonly #doc: PresenceDoc;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #answer: ReturnType<typeof setTimeout> | undefined;
  #last = 0; // when the last post was
  #started = false;

  constructor(o: PresenceSenderOpts) {
    this.#o = o;
    this.#doc = o.doc ?? document;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#doc.addEventListener("visibilitychange", this.#onVisibility);
    this.#sendNow();
  }

  stop(): void {
    this.#started = false;
    this.#doc.removeEventListener("visibilitychange", this.#onVisibility);
    this.#clear();
  }

  #clear(): void {
    clearTimeout(this.#timer);
    clearTimeout(this.#answer);
    this.#answer = undefined;
  }

  readonly #onVisibility = (): void => {
    if (this.#doc.visibilityState === "visible") this.#sendNow();
    else this.#clear();
  };

  // sendIfVisible is what both timers do. A tab that opened in the background sent its first post only.
  readonly #sendIfVisible = (): void => {
    if (this.#doc.visibilityState === "visible") this.#sendNow();
  };

  #sendNow(): void {
    this.#clear();
    this.#timer = setTimeout(this.#sendIfVisible, this.#o.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#last = Date.now();
    void (async () => {
      try {
        await this.#o.post(await this.#o.build());
      } catch {
        // best effort: the next tick tries again
      }
    })();
  }

  // postNow sends one blob at once, outside the interval: the member id or name just became known,
  // so the others should see this tab without waiting for the next tick.
  postNow(): void {
    if (this.#started) this.#sendNow();
  }

  // answer tells somebody who just came that this tab is here too; people is how many are online now.
  // One post answers everybody who came meanwhile. The random part spreads the answers of a full room.
  answer(people: number): void {
    if (!this.#started || this.#answer !== undefined) return;
    const wait = Math.max(this.#last + people * SHARE_MS - Date.now(), 250 + Math.random() * 150 * people);
    this.#answer = setTimeout(this.#sendIfVisible, wait);
  }
}
