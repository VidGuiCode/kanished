// The pending event queue (PROTOCOL.md §4.1, §7): own events are sent serially, retried with the
// same event id and blob until the server stores them (the server dedupes by id), and stay visible
// as "pending" until their event comes back on the stream. Offline editing is a non-goal (PRD §3):
// the session refuses new sends while offline; queued ones go out when the connection returns.
import { ApiError, permanentCode } from "../api/client";
import { messageFor } from "../api/messages";
import type { Payload } from "../model/types";
import type { SeenTexts } from "../room/change";
import { backoffDelay } from "./backoff";

// PendingItem is one queued event. sentSeq is set once the server answered 200/201; the item stays
// queued until confirm(id) (its event arrived on the stream).
export type PendingItem = {
  id: string;
  payload: Payload;
  blob: string;
  attempts: number;
  sentSeq: number | null;
  seen?: SeenTexts; // what its author knew of the texts it replaces (room/change.ts)
};

// QueueOutcome is what the queue reports per item.
export type QueueOutcome =
  | { kind: "stored"; id: string; seq: number }
  | { kind: "rejected"; id: string; code: string; message: string }
  | { kind: "fatal"; code: string };

export type PendingQueueOptions = {
  post: (id: string, blob: string) => Promise<{ seq: number }>;
  // onOutcome gets the item too when it was rejected: it has left the queue by then.
  onOutcome: (o: QueueOutcome, rejected?: PendingItem) => void;
  onNetworkError: () => void;
  onRateLimit: (message: string | null) => void;
};

// rejectedStatuses are permanent rejections: the item is dropped and reported. A 403 counts only
// with the server's own code: a proxy's 403 page says nothing about this change.
const rejectedStatuses = new Set([400, 403, 409, 413, 507]);

// PendingQueue sends queued events one at a time, in enqueue order.
export class PendingQueue {
  private readonly o: PendingQueueOptions;
  private readonly items_: PendingItem[] = [];
  private running = false;
  private rateLimited = false;
  private stopped = false;
  private held = false; // batch is changing the queue: nothing is sent before it is done
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly waiters: Array<() => void> = [];

  // drop removes a resolver that already fired, so the list cannot grow with every wait (P2-REVIEW).
  private drop(resolve: () => void): void {
    const i = this.waiters.indexOf(resolve);
    if (i >= 0) this.waiters.splice(i, 1);
  }

  constructor(o: PendingQueueOptions) {
    this.o = o;
  }

  // enqueue appends an item and starts the pump when idle.
  enqueue(item: PendingItem): void {
    this.items_.push(item);
    this.pump();
  }

  // confirm removes the item whose event came back from the server; true when it was queued.
  confirm(id: string): boolean {
    const i = this.items_.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.items_.splice(i, 1);
    this.checkDrained();
    this.pump();
    return true;
  }

  // confirmUpTo removes every item the server stored at or below seq and returns their ids in
  // queue order. A load or reload covers own events that never came back on the stream, so the
  // session confirms by server seq as well as by id.
  confirmUpTo(seq: number): string[] {
    const removed: string[] = [];
    for (const item of [...this.items_]) {
      if (item.sentSeq !== null && item.sentSeq <= seq) {
        removed.push(item.id);
        this.remove(item.id);
      }
    }
    if (removed.length > 0) {
      this.checkDrained();
      this.pump();
    }
    return removed;
  }

  // retryNow ends a running backoff wait and sends the next unsent item at once (the board's
  // "retry" action). It does nothing after stop().
  retryNow(): void {
    // A reconnect or a manual retry must not shorten a server-requested pause.
    if (this.stopped || this.rateLimited) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const w of this.waiters.splice(0)) w();
    this.pump();
  }

  // sendAgain takes the server's answers back and sends every item once more, with the same id and
  // blob: the log was replaced by an older backup, so what an answer said about it no longer holds.
  // An event the backup does hold is not stored twice, because the server knows its id.
  sendAgain(): void {
    for (const item of this.items_) {
      item.sentSeq = null;
      item.attempts = 0;
    }
    this.pump();
  }

  // renew gives a queued item a new id and takes its answer back, so the server stores the change a
  // second time: its first event stands in the log before a change that was made earlier.
  renew(id: string, newId: string): void {
    const i = this.items_.findIndex((x) => x.id === id);
    const item = this.items_[i];
    if (item === undefined) return;
    // A new object: a request with the old id that is still running answers for the old one.
    this.items_[i] = { ...item, id: newId, sentSeq: null, attempts: 0 };
    this.pump();
  }

  // batch runs several changes of the queue as one: the next item is sent when all are made, so a
  // half-changed queue never decides which one that is.
  batch(change: () => void): void {
    this.held = true;
    try {
      change();
    } finally {
      this.held = false;
    }
    this.pump();
  }

  // unsentCount is the number of items the server has no answer for yet (never sent, or waiting
  // after a network error).
  get unsentCount(): number {
    return this.items_.filter((x) => x.sentSeq === null).length;
  }

  // items returns the queued items in send order.
  items(): readonly PendingItem[] {
    return this.items_;
  }

  // drained resolves when every queued item got a server answer (sentSeq set), or immediately when
  // none is unsent. Items awaiting confirm still count as sent.
  drained(): Promise<void> {
    if (this.stopped || this.items_.every((x) => x.sentSeq !== null)) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  private readonly drainWaiters: Array<() => void> = [];

  private checkDrained(): void {
    if (this.items_.every((x) => x.sentSeq !== null)) {
      for (const w of this.drainWaiters.splice(0)) w();
    }
  }

  // stop ends all retries; queued items stay queued.
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const w of this.waiters.splice(0)) w();
  }

  private remove(id: string): void {
    const i = this.items_.findIndex((x) => x.id === id);
    if (i >= 0) this.items_.splice(i, 1);
  }

  // pump starts sending the first item that has no server answer yet.
  private pump(): void {
    if (this.running || this.stopped || this.held) return;
    if (this.nextItem() === undefined) return;
    this.running = true;
    void this.sendNext();
  }

  private nextItem(): PendingItem | undefined {
    return this.items_.find((x) => x.sentSeq === null);
  }

  // wait resolves after ms or immediately when stop() is called.
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drop(resolve);
        resolve();
      }, ms);
      this.waiters.push(resolve);
    });
  }

  // Reuse the cancellable queue timer. Recalculate after each tick so a
  // background tab that wakes late does not wait the whole interval again.
  private async waitForRateLimit(ms: number): Promise<void> {
    this.rateLimited = true;
    const until = Date.now() + ms;
    let left = ms;
    while (!this.stopped && left > 0) {
      const tick = this.wait(left % 1000 || 1000);
      this.o.onRateLimit(`Too many changes at once. Saving again in ${Math.ceil(left / 1000)} s.`);
      await tick;
      left = until - Date.now();
    }
    this.rateLimited = false;
    this.o.onRateLimit(null);
  }

  // sendNext sends the first item without an answer until one gets a final answer. It looks for that
  // item before every attempt: during a wait, sendAgain can put an earlier change back.
  private async sendNext(): Promise<void> {
    for (;;) {
      const item = this.nextItem();
      if (this.stopped || item === undefined) {
        this.running = false;
        return;
      }
      try {
        const res = await this.o.post(item.id, item.blob);
        item.sentSeq = res.seq;
        this.running = false;
        this.o.onOutcome({ kind: "stored", id: item.id, seq: res.seq });
        this.checkDrained();
        this.pump();
        return;
      } catch (err) {
        if (this.stopped) {
          this.running = false;
          return;
        }
        if (err instanceof ApiError) {
          const permanent = permanentCode(err);
          if (permanent === "unauthorized" || permanent === "room_not_found") {
            this.running = false;
            this.o.onOutcome({ kind: "fatal", code: permanent });
            return; // stop sending; items stay queued
          }
          if (rejectedStatuses.has(err.status) && (err.status !== 403 || permanent !== null)) {
            this.running = false;
            this.remove(item.id);
            // The room-size refusal includes the configured number of MB.
            const message = err.code === "room_full" && err.message !== "" ? err.message : messageFor(err.code);
            this.o.onOutcome({ kind: "rejected", id: item.id, code: err.code, message }, item);
            this.checkDrained();
            this.pump();
            return;
          }
          if (err.status === 429) {
            // Missing or malformed header: normal backoff. Zero still waits a second.
            const ms = err.retryAfter === undefined ? backoffDelay(item.attempts++) : Math.max(1, err.retryAfter) * 1000;
            await this.waitForRateLimit(ms);
            continue;
          }
        }
        // Network error (status 0), timeout, 5xx: retry the same id and blob after backoff.
        this.o.onNetworkError();
        await this.wait(backoffDelay(item.attempts++));
      }
    }
  }
}
