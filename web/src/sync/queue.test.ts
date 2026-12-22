import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { messageFor } from "../api/messages";
import type { Payload } from "../model/types";
import { PendingQueue } from "./queue";
import type { PendingItem, QueueOutcome } from "./queue";

const payload: Payload = { v: 1, type: "card.updated", by: "AAAAAAAAAAA", at: 1, data: { cardId: "CCCCCCCCCCC" } };

function item(id: string): PendingItem {
  return { id, payload, blob: `blob-${id}`, attempts: 0, sentSeq: null };
}

function makeQueue(post: (id: string, blob: string) => Promise<{ seq: number }>) {
  const outcomes: QueueOutcome[] = [];
  const networkErrors: number[] = [];
  const notices: (string | null)[] = [];
  const q = new PendingQueue({
    post,
    onOutcome: (o) => outcomes.push(o),
    onNetworkError: () => networkErrors.push(1),
    onRateLimit: (message) => notices.push(message),
  });
  return { q, outcomes, networkErrors, notices };
}

describe("PendingQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serial: the second item is not posted before the first resolves", async () => {
    const posted: string[] = [];
    let resolveFirst: ((v: { seq: number }) => void) | null = null;
    const { q, outcomes } = makeQueue((id) => {
      posted.push(id);
      if (posted.length === 1) return new Promise((r) => (resolveFirst = r));
      return Promise.resolve({ seq: 2 });
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    q.enqueue(item("BBBBBBBBBBBBBBBBBBBBBB"));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual(["AAAAAAAAAAAAAAAAAAAAAA"]);
    resolveFirst!({ seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(posted).toEqual(["AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBB"]);
    expect(outcomes).toEqual([
      { kind: "stored", id: "AAAAAAAAAAAAAAAAAAAAAA", seq: 1 },
      { kind: "stored", id: "BBBBBBBBBBBBBBBBBBBBBB", seq: 2 },
    ]);
    q.stop();
  });

  it("network error twice then 201 → three posts with identical id and blob", async () => {
    const posts: { id: string; blob: string }[] = [];
    let n = 0;
    const { q, outcomes, networkErrors } = makeQueue((id, blob) => {
      posts.push({ id, blob });
      n += 1;
      if (n <= 2) return Promise.reject(new ApiError(0, "network", "x"));
      return Promise.resolve({ seq: 5 });
    });
    q.enqueue(item("CCCCCCCCCCCCCCCCCCCCCC"));
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1300); // backoff attempt 0: 1.0–1.25 s
    expect(posts.length).toBe(2);
    await vi.advanceTimersByTimeAsync(2600); // backoff attempt 1: 2.0–2.5 s
    expect(posts.length).toBe(3);
    expect(posts[0]).toEqual(posts[1]);
    expect(posts[1]).toEqual(posts[2]);
    expect(outcomes).toEqual([{ kind: "stored", id: "CCCCCCCCCCCCCCCCCCCCCC", seq: 5 }]);
    expect(networkErrors.length).toBe(2);
    // The stored item stays queued until confirm.
    expect(q.items().length).toBe(1);
    expect(q.confirm("CCCCCCCCCCCCCCCCCCCCCC")).toBe(true);
    expect(q.items().length).toBe(0);
    q.stop();
  });

  it("a zero Retry-After cannot start a tight loop", async () => {
    const post = vi.fn().mockRejectedValue(new ApiError(429, "rate_limited", "x", 0));
    const { q } = makeQueue(post);
    q.enqueue(item("DDDDDDDDDDDDDDDDDDDDDD"));
    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    q.stop();
  });

  it("429 waits three seconds, counts down and retries the same event before the next", async () => {
    const post = vi.fn().mockRejectedValueOnce(new ApiError(429, "rate_limited", "wait", 3))
      .mockResolvedValueOnce({ seq: 1 }).mockResolvedValueOnce({ seq: 2 });
    const { q, notices, outcomes } = makeQueue(post);
    const first = item("AAAAAAAAAAAAAAAAAAAAAA");
    const second = item("BBBBBBBBBBBBBBBBBBBBBB");
    q.enqueue(first);
    q.enqueue(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices).toEqual(["Too many changes at once. Saving again in 3 s."]);
    q.retryNow();
    await vi.advanceTimersByTimeAsync(2999);
    expect(post).toHaveBeenCalledTimes(1);
    expect(notices.at(-1)).toBe("Too many changes at once. Saving again in 1 s.");
    await vi.advanceTimersByTimeAsync(1);
    expect(notices.at(-1)).toBeNull();
    expect(post.mock.calls).toEqual([[first.id, first.blob], [first.id, first.blob], [second.id, second.blob]]);
    expect(outcomes).toEqual([{ kind: "stored", id: first.id, seq: 1 }, { kind: "stored", id: second.id, seq: 2 }]);
    q.stop();
  });

  it("a long server wait is not cut to 30 s and stopping cancels the countdown", async () => {
    const post = vi.fn().mockRejectedValue(new ApiError(429, "rate_limited", "wait", 60));
    const { q, notices } = makeQueue(post);
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(31000);
    expect(notices.at(-1)).toBe("Too many changes at once. Saving again in 29 s.");
    q.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(notices.at(-1)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a 429 without a delay uses the normal first backoff", async () => {
    const post = vi.fn().mockRejectedValueOnce(new ApiError(429, "rate_limited", "wait")).mockResolvedValue({ seq: 1 });
    const { q, notices } = makeQueue(post);
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(251);
    expect(post).toHaveBeenCalledTimes(2);
    expect(notices.at(-1)).toBeNull();
    q.stop();
  });

  it("429 with Retry-After: 2 waits 2 s", async () => {
    let n = 0;
    const { q } = makeQueue(() => {
      n += 1;
      if (n === 1) return Promise.reject(new ApiError(429, "rate_limited", "x", 2));
      return Promise.resolve({ seq: 1 });
    });
    q.enqueue(item("DDDDDDDDDDDDDDDDDDDDDD"));
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(n).toBe(2);
    q.stop();
  });

  it("400 → rejected with messageFor(bad_request); the next item is still sent", async () => {
    const posted: string[] = [];
    const { q, outcomes } = makeQueue((id) => {
      posted.push(id);
      if (id === "AAAAAAAAAAAAAAAAAAAAAA") return Promise.reject(new ApiError(400, "bad_request", "no"));
      return Promise.resolve({ seq: 2 });
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    q.enqueue(item("BBBBBBBBBBBBBBBBBBBBBB"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([
      { kind: "rejected", id: "AAAAAAAAAAAAAAAAAAAAAA", code: "bad_request", message: messageFor("bad_request") },
      { kind: "stored", id: "BBBBBBBBBBBBBBBBBBBBBB", seq: 2 },
    ]);
    expect(posted).toEqual(["AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBB"]);
    expect(q.items().map((i) => i.id)).toEqual(["BBBBBBBBBBBBBBBBBBBBBB"]); // rejected one removed
    q.stop();
  });

  it.each(["This room has reached its size limit (1 MB). No more changes can be saved.", ""])(
    "507 room_full shows the configured size or fallback and stops retrying: %s", async (text) => {
      const id = "AAAAAAAAAAAAAAAAAAAAAA";
      const { q, outcomes } = makeQueue(() => Promise.reject(new ApiError(507, "room_full", text)));
      q.enqueue(item(id));
      await vi.advanceTimersByTimeAsync(0);
      const message = text || "This room is full. No more changes can be saved.";
      expect(outcomes).toEqual([{ kind: "rejected", id, code: "room_full", message }]);
      expect(q.items()).toHaveLength(0);
      q.stop();
    },
  );

  it("507 storage_full → rejected with the plain storage-full text; the next item is still sent (P3-15)", async () => {
    const { q, outcomes } = makeQueue((id) => {
      if (id === "AAAAAAAAAAAAAAAAAAAAAA") {
        return Promise.reject(new ApiError(507, "storage_full", "This server's storage is full. Your change was not saved."));
      }
      return Promise.resolve({ seq: 3 });
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    q.enqueue(item("BBBBBBBBBBBBBBBBBBBBBB"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([
      {
        kind: "rejected",
        id: "AAAAAAAAAAAAAAAAAAAAAA",
        code: "storage_full",
        message: "The server's storage is full. Your change was not saved.",
      },
      { kind: "stored", id: "BBBBBBBBBBBBBBBBBBBBBB", seq: 3 },
    ]);
    q.stop();
  });

  it("401 → fatal, nothing more posted, items stay queued", async () => {
    const { q, outcomes } = makeQueue(() => Promise.reject(new ApiError(401, "unauthorized", "x")));
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    q.enqueue(item("BBBBBBBBBBBBBBBBBBBBBB"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([{ kind: "fatal", code: "unauthorized" }]);
    expect(q.items().length).toBe(2); // items stay
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcomes.length).toBe(1); // nothing more
    q.stop();
  });

  it.each([401, 403, 404])("a %i that is a proxy's page keeps the change and retries it", async (status) => {
    let calls = 0;
    const { q, outcomes } = makeQueue(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new ApiError(status, "bad_response", "x")) : Promise.resolve({ seq: 7 });
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual([]);
    expect(q.items().length).toBe(1);
    await vi.advanceTimersByTimeAsync(1300);
    expect(outcomes).toEqual([{ kind: "stored", id: "AAAAAAAAAAAAAAAAAAAAAA", seq: 7 }]);
    q.stop();
  });

  it("confirm of an unknown id → false", () => {
    const { q } = makeQueue(() => Promise.resolve({ seq: 1 }));
    expect(q.confirm("zzzzzzzzzzzzzzzzzzzzzz")).toBe(false);
    q.stop();
  });

  it("confirmUpTo removes every sent item at or below seq and returns their ids in queue order", () => {
    const { q } = makeQueue(() => new Promise<{ seq: number }>(() => {}));
    q.enqueue({ ...item("AAAAAAAAAAAAAAAAAAAAAA"), sentSeq: 1 });
    q.enqueue({ ...item("BBBBBBBBBBBBBBBBBBBBBB"), sentSeq: 3 });
    q.enqueue({ ...item("CCCCCCCCCCCCCCCCCCCCCC"), sentSeq: 2 });
    q.enqueue(item("DDDDDDDDDDDDDDDDDDDDDD")); // no server answer: never confirmed by seq
    expect(q.confirmUpTo(2)).toEqual(["AAAAAAAAAAAAAAAAAAAAAA", "CCCCCCCCCCCCCCCCCCCCCC"]);
    expect(q.items().map((i) => i.id)).toEqual(["BBBBBBBBBBBBBBBBBBBBBB", "DDDDDDDDDDDDDDDDDDDDDD"]);
    expect(q.unsentCount).toBe(1);
    expect(q.confirmUpTo(1)).toEqual([]); // nothing left at or below 1
    q.stop();
  });

  it("sendAgain posts the answered items once more, in order and with the same id and blob", async () => {
    const posts: string[] = [];
    let seq = 5;
    const { q } = makeQueue((id, blob) => {
      posts.push(`${id} ${blob}`);
      return Promise.resolve({ seq: ++seq });
    });
    q.enqueue(item("A"));
    q.enqueue(item("B"));
    await vi.advanceTimersByTimeAsync(0);
    expect(q.unsentCount).toBe(0);
    q.sendAgain();
    expect(q.unsentCount).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toEqual(["A blob-A", "B blob-B", "A blob-A", "B blob-B"]);
    expect(q.items().map((x) => x.sentSeq)).toEqual([8, 9]);
    q.stop();
  });

  it("an earlier item that is put back during a wait goes before the waiting one", async () => {
    const posts: string[] = [];
    let down = false;
    const { q } = makeQueue((id) => {
      posts.push(id);
      return down ? Promise.reject(new ApiError(0, "network", "x")) : Promise.resolve({ seq: posts.length });
    });
    q.enqueue(item("A"));
    await vi.advanceTimersByTimeAsync(0);
    down = true;
    q.enqueue(item("B"));
    await vi.advanceTimersByTimeAsync(0);
    down = false;
    q.sendAgain();
    await vi.advanceTimersByTimeAsync(1300); // the wait after B's failed request
    expect(posts).toEqual(["A", "B", "A", "B"]);
    q.stop();
  });

  it("renew sends an item under a new id; a late answer to the old id does not count for it", async () => {
    const posts: string[] = [];
    let answer: () => void = () => {};
    const { q } = makeQueue(async (id, blob) => {
      posts.push(`${id} ${blob}`);
      if (id === "A") await new Promise<void>((resolve) => (answer = resolve));
      return { seq: posts.length };
    });
    q.enqueue(item("A"));
    await vi.advanceTimersByTimeAsync(0);
    q.renew("A", "A2");
    q.renew("unknown", "X");
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toEqual(["A blob-A", "A2 blob-A"]);
    expect(q.items().map((x) => [x.id, x.sentSeq])).toEqual([["A2", 2]]);
    q.renew("A2", "A3"); // an answered item goes out again too
    await vi.advanceTimersByTimeAsync(0);
    expect(posts[2]).toBe("A3 blob-A");
    q.stop();
  });

  it("batch sends nothing before its last change is made", async () => {
    const posts: string[] = [];
    const { q } = makeQueue((id) => {
      posts.push(id);
      return Promise.resolve({ seq: posts.length });
    });
    q.enqueue({ ...item("A"), sentSeq: 1 });
    q.enqueue({ ...item("B"), sentSeq: 2 });
    q.batch(() => {
      q.enqueue(item("C"));
      q.confirm("A");
      q.sendAgain();
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toEqual(["B", "C"]);
    q.stop();
  });

  it("a fired wait timer leaves no stale waiter behind (P2-REVIEW)", async () => {
    const { q } = makeQueue(() => Promise.reject(new ApiError(503, "internal", "x")));
    // The waiters are private; read them through a cast, as the other tests do with session fields.
    const waiting = (): number => (q as unknown as { waiters: Array<() => void> }).waiters.length;
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting()).toBe(1); // the first backoff wait is pending
    await vi.advanceTimersByTimeAsync(1300); // attempt 0: 1.0–1.25 s
    expect(waiting()).toBe(1); // it fired and the next one replaced it
    await vi.advanceTimersByTimeAsync(2600); // attempt 1: 2.0–2.5 s
    expect(waiting()).toBe(1);
    await vi.advanceTimersByTimeAsync(6000); // attempt 2, 3: 4–5 s, 8–10 s
    expect(waiting()).toBe(1); // a long retry run does not grow the list
    q.stop();
  });

  it("retryNow posts at once during a backoff wait, without advancing the clock", async () => {
    const posted: string[] = [];
    let n = 0;
    const { q } = makeQueue((id) => {
      posted.push(id);
      n += 1;
      if (n === 1) return Promise.reject(new ApiError(503, "internal", "x"));
      return Promise.resolve({ seq: 1 });
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted.length).toBe(1); // waiting out the backoff
    q.retryNow();
    await vi.advanceTimersByTimeAsync(0); // no time passes
    expect(posted.length).toBe(2);
    expect(q.unsentCount).toBe(0);
    q.stop();
  });

  it("retryNow after stop posts nothing", async () => {
    const posted: string[] = [];
    const { q } = makeQueue((id) => {
      posted.push(id);
      return Promise.reject(new ApiError(503, "internal", "x"));
    });
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted.length).toBe(1);
    q.stop();
    q.retryNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posted.length).toBe(1);
  });

  it("unsentCount counts the items the server has no answer for", () => {
    const { q } = makeQueue(() => new Promise<{ seq: number }>(() => {}));
    expect(q.unsentCount).toBe(0);
    q.enqueue(item("AAAAAAAAAAAAAAAAAAAAAA"));
    expect(q.unsentCount).toBe(1);
    q.enqueue({ ...item("BBBBBBBBBBBBBBBBBBBBBB"), sentSeq: 7 });
    expect(q.unsentCount).toBe(1); // stored items are not counted
    q.stop();
  });
});
