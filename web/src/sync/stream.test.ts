import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../api/client";
import type { Envelope } from "../model/types";
import { createSseParser, EventStream } from "./stream";
import type { StreamStatus } from "./stream";

describe("createSseParser", () => {
  function collect(chunks: string[]): { event: string; data: string }[] {
    const out: { event: string; data: string }[] = [];
    const p = createSseParser((m) => out.push(m));
    for (const c of chunks) p.push(c);
    return out;
  }

  it("one message in one chunk", () => {
    expect(collect(['event: event\ndata: {"seq":1}\n\n'])).toEqual([{ event: "event", data: '{"seq":1}' }]);
  });

  it("two messages in one chunk", () => {
    const out = collect(['event: a\ndata: 1\n\nevent: b\ndata: 2\n\n']);
    expect(out).toEqual([
      { event: "a", data: "1" },
      { event: "b", data: "2" },
    ]);
  });

  it("a message split at every character position still parses", () => {
    const text = 'event: event\ndata: {"seq":42}\n\n';
    for (let i = 1; i < text.length; i++) {
      const out = collect([text.slice(0, i), text.slice(i)]);
      expect(out).toEqual([{ event: "event", data: '{"seq":42}' }]);
    }
  });

  it("CRLF and CR line ends", () => {
    expect(collect(["event: a\r\ndata: 1\r\n\r\n"])).toEqual([{ event: "a", data: "1" }]);
    expect(collect(["event: a\rdata: 1\r\r"])).toEqual([{ event: "a", data: "1" }]);
  });

  it("a CRLF split across two chunks ends one line, not two", () => {
    // The CR at the end of the first chunk is the first half of a CRLF: the line must not end
    // there, or the leading LF of the second chunk would end an empty line first (P2-REVIEW).
    const out = collect(["event: event\r", '\ndata: {"seq":1}\r\n\r\n']);
    expect(out).toHaveLength(1);
    expect(out).toEqual([{ event: "event", data: '{"seq":1}' }]);
  });

  it("comment lines are ignored", () => {
    expect(collect([": keep-alive\n\n", "event: a\ndata: 1\n\n"])).toEqual([{ event: "a", data: "1" }]);
  });

  it("data:x without a space keeps the value as-is", () => {
    expect(collect(["data:x\n\n"])).toEqual([{ event: "message", data: "x" }]);
    expect(collect(["data: x\n\n"])).toEqual([{ event: "message", data: "x" }]);
  });

  it("two data: lines join with a newline; no event: defaults to message", () => {
    expect(collect(["data: a\ndata: b\n\n"])).toEqual([{ event: "message", data: "a\nb" }]);
  });

  it("id: and retry: fields are ignored", () => {
    expect(collect(["id: 5\nretry: 100\ndata: x\n\n"])).toEqual([{ event: "message", data: "x" }]);
  });
});

// --- EventStream ---

function sseBody(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

// hangingBody never emits and never closes (until aborted).
function hangingBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start() {} });
}

function res200(body: ReadableStream<Uint8Array>): Response {
  return { status: 200, body } as unknown as Response;
}

type FakeApi = { openStream: ReturnType<typeof vi.fn> };

function fakeApiWith(impl: (after: number) => Promise<Response>): FakeApi {
  const openStream = vi.fn(async (_roomId: string, after: number) => impl(after));
  return { openStream };
}

function makeStream(o: {
  api: FakeApi;
  after?: () => number;
  onEvent?: (env: Envelope) => void;
  onStatus?: (s: StreamStatus) => void;
  onOpen?: () => void;
  onFatal?: (code: string) => void;
  watchdogMs?: number;
  offlineAfterMs?: number;
}) {
  const events: Envelope[] = [];
  const statuses: StreamStatus[] = [];
  const fatals: string[] = [];
  const stream = new EventStream({
    api: o.api as unknown as ApiClient,
    roomId: "AAAAAAAAAAAAAAAAAAAAAA",
    after: o.after ?? (() => 0),
    onEvent: (env) => {
      events.push(env);
      o.onEvent?.(env);
    },
    onPresence: () => {},
    onStatus: (s) => {
      statuses.push(s);
      o.onStatus?.(s);
    },
    onOpen: o.onOpen,
    onFatal: (code) => {
      fatals.push(code);
      o.onFatal?.(code);
    },
    watchdogMs: o.watchdogMs,
    offlineAfterMs: o.offlineAfterMs,
  });
  return { stream, events, statuses, fatals };
}

const ENV1 = '{"seq":1,"id":"AAAAAAAAAAAAAAAAAAAAAA","actor":"link:edit","ts":5,"blob":"AQ"}';

describe("EventStream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers a live event and goes online", async () => {
    const api = fakeApiWith(async () => res200(sseBody([`event: event\ndata: ${ENV1}\n\n`])));
    const { stream, events, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(events.length).toBe(1);
    expect(events[0]?.seq).toBe(1);
    expect(statuses).toContain("online");
    stream.stop();
  });

  it("drops malformed JSON and envelopes with missing fields, counted in droppedMessages", async () => {
    const api = fakeApiWith(async () =>
      res200(sseBody([`event: event\ndata: not json\n\n`, `event: event\ndata: {"seq":0}\n\n`, `event: event\ndata: ${ENV1}\n\n`])),
    );
    const { stream, events } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(events.length).toBe(1);
    expect(stream.droppedMessages).toBe(2);
    stream.stop();
  });

  it("room message → onRoom with the validated fields (P3-02)", async () => {
    const rooms: unknown[] = [];
    const api = fakeApiWith(async () =>
      res200(
        sseBody([
          `event: room\ndata: {"expiresAt":900,"inactivityDays":30,"webConnectorActive":true,"webConnectorSince":120}\n\n`,
          `event: room\ndata: {"expiresAt":950,"inactivityDays":7,"webConnectorActive":false,"webConnectorSince":null}\n\n`,
        ]),
      ),
    );
    const stream = new EventStream({
      api: api as unknown as ApiClient,
      roomId: "AAAAAAAAAAAAAAAAAAAAAA",
      after: () => 0,
      onEvent: () => {},
      onPresence: () => {},
      onRoom: (m) => rooms.push(m),
      onStatus: () => {},
      onFatal: () => {},
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(rooms).toEqual([
      { expiresAt: 900, inactivityDays: 30, webConnectorActive: true, webConnectorSince: 120 },
      { expiresAt: 950, inactivityDays: 7, webConnectorActive: false, webConnectorSince: null },
    ]);
    expect(stream.droppedMessages).toBe(0);
    stream.stop();
  });

  it("reset message → onReset with the server's lastSeq; a malformed one is dropped", async () => {
    const resets: number[] = [];
    const bad = ["not json", "null", "{}", `{"lastSeq":"5"}`, `{"lastSeq":-1}`, `{"lastSeq":1.5}`];
    const api = fakeApiWith(async () =>
      res200(sseBody([...bad.map((d) => `event: reset\ndata: ${d}\n\n`), `event: reset\ndata: {"lastSeq":5}\n\n`])),
    );
    const stream = new EventStream({
      api: api as unknown as ApiClient,
      roomId: "AAAAAAAAAAAAAAAAAAAAAA",
      after: () => 10,
      onEvent: () => {},
      onPresence: () => {},
      onReset: (n) => resets.push(n),
      onStatus: () => {},
      onFatal: () => {},
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(resets).toEqual([5]);
    expect(stream.droppedMessages).toBe(bad.length);
    stream.stop();
  });

  it("malformed room message is dropped without an error; the stream goes on (P3-02)", async () => {
    const rooms: unknown[] = [];
    const bad = [
      "not json",
      "[]",
      "null",
      `{"expiresAt":900,"inactivityDays":30,"webConnectorActive":"yes","webConnectorSince":null}`,
      `{"expiresAt":900,"inactivityDays":30,"webConnectorActive":true}`,
      `{"expiresAt":"soon","inactivityDays":30,"webConnectorActive":true,"webConnectorSince":null}`,
      `{"expiresAt":900,"webConnectorActive":true,"webConnectorSince":null}`,
      `{"expiresAt":900,"inactivityDays":30,"webConnectorActive":true,"webConnectorSince":"today"}`,
    ];
    const api = fakeApiWith(async () =>
      res200(sseBody([...bad.map((d) => `event: room\ndata: ${d}\n\n`), `event: event\ndata: ${ENV1}\n\n`])),
    );
    const events: Envelope[] = [];
    const fatals: string[] = [];
    const stream = new EventStream({
      api: api as unknown as ApiClient,
      roomId: "AAAAAAAAAAAAAAAAAAAAAA",
      after: () => 0,
      onEvent: (env) => events.push(env),
      onPresence: () => {},
      onRoom: (m) => rooms.push(m),
      onStatus: () => {},
      onFatal: (code) => fatals.push(code),
    });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(rooms).toEqual([]);
    expect(fatals).toEqual([]);
    expect(stream.droppedMessages).toBe(bad.length);
    expect(events.length).toBe(1); // the event after the bad messages still arrives
    stream.stop();
  });

  it("room message without an onRoom listener is ignored", async () => {
    const api = fakeApiWith(async () =>
      res200(
        sseBody([
          `event: room\ndata: {"expiresAt":900,"inactivityDays":30,"webConnectorActive":true,"webConnectorSince":120}\n\n`,
          `event: event\ndata: ${ENV1}\n\n`,
        ]),
      ),
    );
    const { stream, events, fatals } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(events.length).toBe(1);
    expect(fatals).toEqual([]);
    expect(stream.droppedMessages).toBe(0);
    stream.stop();
  });

  it("end of body → reconnect after backoff with after = after() at that time", async () => {
    let afterVal = 7;
    let calls = 0;
    const api = fakeApiWith(async () => {
      calls += 1;
      return res200(sseBody(calls === 1 ? ["event: event\ndata: " + ENV1 + "\n\n"] : []));
    });
    const { stream } = makeStream({ api, after: () => afterVal });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);
    expect(api.openStream.mock.calls[0]?.[1]).toBe(7);
    afterVal = 9; // the session confirmed more meanwhile
    await vi.advanceTimersByTimeAsync(1300); // backoff (1.0–1.25 s)
    expect(api.openStream.mock.calls.length).toBe(2);
    expect(api.openStream.mock.calls[1]?.[1]).toBe(9);
    stream.stop();
  });

  it("429 keeps the server wait even across an offline/online pair, then reconnects once", async () => {
    let calls = 0;
    const api = fakeApiWith(async () => {
      if (++calls === 1) throw new ApiError(429, "rate_limited", "wait", 3);
      return res200(hangingBody());
    });
    const { stream, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(500);
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(2499);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(statuses.at(-1)).toBe("online");
    stream.stop();
  });

  it("429 without a delay or with a shorter delay still respects normal backoff", async () => {
    let calls = 0;
    const api = fakeApiWith(async () => {
      calls++;
      if (calls < 3) throw new ApiError(429, "rate_limited", "wait", calls === 1 ? undefined : 1);
      return res200(hangingBody());
    });
    const { stream } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1300);
    expect(calls).toBe(3);
    stream.stop();
  });

  it("500 → retry; network error → retry", async () => {
    let calls = 0;
    const api = fakeApiWith(async () => {
      calls += 1;
      if (calls === 1) throw new ApiError(500, "internal", "x");
      throw new ApiError(0, "network", "x");
    });
    const { stream } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1300);
    expect(api.openStream.mock.calls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(2600);
    expect(api.openStream.mock.calls.length).toBe(3);
    stream.stop();
  });

  it("401 → onFatal(unauthorized) and no second request", async () => {
    const api = fakeApiWith(async () => {
      throw new ApiError(401, "unauthorized", "x");
    });
    const { stream, fatals } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(fatals).toEqual(["unauthorized"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.openStream.mock.calls.length).toBe(1);
    stream.stop();
  });

  it("a burned room: the stream ends, and one more request gets the final 404", async () => {
    let requests = 0;
    const api = fakeApiWith(async () => {
      if (++requests > 1) throw new ApiError(404, "room_not_found", "x");
      return res200(sseBody([`: ok\n\n`, `event: burned\ndata: {}\n\n`]));
    });
    const { stream, fatals } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(requests).toBe(1); // it waits before it connects again
    expect(stream.droppedMessages).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toBe(2);
    expect(fatals).toEqual(["room_not_found"]);
    stream.stop();
  });

  it("404 → room_not_found; 403 → forbidden", async () => {
    const api404 = fakeApiWith(async () => {
      throw new ApiError(404, "room_not_found", "x");
    });
    const s1 = makeStream({ api: api404 });
    s1.stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(s1.fatals).toEqual(["room_not_found"]);
    s1.stream.stop();

    const api403 = fakeApiWith(async () => {
      throw new ApiError(403, "forbidden", "x");
    });
    const s2 = makeStream({ api: api403 });
    s2.stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(s2.fatals).toEqual(["forbidden"]);
    s2.stream.stop();
  });

  it.each([401, 403, 404])("a %i that is not the server's own answer (a proxy's page) is retried, not fatal", async (status) => {
    const api = fakeApiWith(async () => {
      throw new ApiError(status, "bad_response", "unreadable error response");
    });
    const { stream, fatals } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1300);
    expect(api.openStream.mock.calls.length).toBe(2);
    expect(fatals).toEqual([]);
    stream.stop();
  });

  it("watchdog fires after 60 s of silence and reconnects", async () => {
    const api = fakeApiWith(async () => res200(hangingBody()));
    const { stream } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(1300);
    expect(api.openStream.mock.calls.length).toBe(2);
    stream.stop();
  });

  it("window offline event → status offline at once, no reconnect; online → immediate reconnect", async () => {
    const api = fakeApiWith(async () => res200(hangingBody()));
    const { stream, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses).toContain("online");
    window.dispatchEvent(new Event("offline"));
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses[statuses.length - 1]).toBe("offline");
    const callsAfterOffline = api.openStream.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.openStream.mock.calls.length).toBe(callsAfterOffline); // no reconnect while offline
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(callsAfterOffline + 1); // immediate reconnect
    stream.stop();
  });

  // P2-REVIEW: two ways the stream used to end up reconnecting once per second for ever.
  it("offline then online reconnects once: the aborted loop does not reconnect again", async () => {
    const api = fakeApiWith(async () => res200(hangingBody()));
    const { stream, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);

    window.dispatchEvent(new Event("offline"));
    await vi.advanceTimersByTimeAsync(10);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(2);
    expect(statuses[statuses.length - 1]).toBe("online");

    // Without the superseded-controller guard the aborted loop schedules a reconnect, which aborts
    // the new stream, once per second for ever.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.openStream.mock.calls.length).toBe(2);
    expect(statuses[statuses.length - 1]).toBe("online");
    stream.stop();
  });

  it("a duplicate online event reconnects once, then the stream settles", async () => {
    const api = fakeApiWith(async () => res200(hangingBody()));
    const { stream, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(1);

    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect(api.openStream.mock.calls.length).toBe(2); // the wake-from-sleep reconnect
    expect(statuses[statuses.length - 1]).toBe("online");

    // The aborted loop must not connect again: that aborted the new stream and looped for ever.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.openStream.mock.calls.length).toBe(2);
    expect(statuses[statuses.length - 1]).toBe("online");
    stream.stop();
  });

  it("onOpen tells every connect before its first event, a failed one not", async () => {
    const told: string[] = [];
    const api = fakeApiWith(async () => {
      if (api.openStream.mock.calls.length === 2) throw new ApiError(0, "network", "x");
      return res200(sseBody([`event: event\ndata: ${ENV1}\n\n`]));
    });
    const { stream } = makeStream({ api, onOpen: () => told.push("open"), onEvent: () => told.push("event") });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(told).toEqual(["open", "event"]); // then the body ends
    await vi.advanceTimersByTimeAsync(1300);
    expect([api.openStream.mock.calls.length, told.length]).toEqual([2, 2]);
    await vi.advanceTimersByTimeAsync(2600);
    expect(told.slice(0, 4)).toEqual(["open", "event", "open", "event"]);
    stream.stop();
  });

  it("a wake from sleep reconnects without a change of the status, and onOpen tells it", async () => {
    let opens = 0;
    const api = fakeApiWith(async () => res200(hangingBody()));
    const { stream, statuses } = makeStream({ api, onOpen: () => (opens += 1) });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect([opens, statuses.length]).toEqual([1, 2]);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
    expect([opens, statuses.length]).toEqual([2, 2]);
    stream.stop();
  });

  it("status offline only after offlineAfterMs of failed reconnects", async () => {
    const api = fakeApiWith(async () => {
      throw new ApiError(0, "network", "x");
    });
    const { stream, statuses } = makeStream({ api, offlineAfterMs: 2000 });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses[statuses.length - 1]).toBe("connecting");
    await vi.advanceTimersByTimeAsync(2000);
    expect(statuses[statuses.length - 1]).toBe("offline");
    stream.stop();
  });

  it("stays offline through failed reconnects until a stream opens (P3-FIX-01)", async () => {
    let up = false;
    const api = fakeApiWith(async () => {
      if (!up) throw new ApiError(0, "network", "x");
      return res200(hangingBody()); // the stream stays open
    });
    const { stream, statuses } = makeStream({ api, offlineAfterMs: 2000 });
    stream.start();
    await vi.advanceTimersByTimeAsync(2010);
    expect(statuses).toEqual(["connecting", "offline"]);
    // Several failed attempts in a row (backoff 1 s, 2 s, 4 s, 8 s, each at most 125 %).
    await vi.advanceTimersByTimeAsync(20_000);
    const failedCalls = api.openStream.mock.calls.length;
    expect(failedCalls).toBeGreaterThanOrEqual(4);
    // No attempt hid the offline state: the status never went back to "connecting".
    expect(statuses).toEqual(["connecting", "offline"]);
    // The server is back: the next attempt opens a stream and only then is the stream online.
    up = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.openStream.mock.calls.length).toBe(failedCalls + 1);
    expect(statuses).toEqual(["connecting", "offline", "online"]);
    stream.stop();
  });

  it("a stream that ends after being online is connecting first, offline only after offlineAfterMs (P3-FIX-01)", async () => {
    let calls = 0;
    const api = fakeApiWith(async () => {
      calls += 1;
      if (calls === 1) return res200(sseBody([`event: event\ndata: ${ENV1}\n\n`]));
      throw new ApiError(0, "network", "x");
    });
    const { stream, statuses } = makeStream({ api, offlineAfterMs: 2000 });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses).toEqual(["connecting", "online", "connecting"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(statuses).toEqual(["connecting", "online", "connecting", "offline"]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(statuses).toEqual(["connecting", "online", "connecting", "offline"]);
    stream.stop();
  });

  it("stop() → no further requests or callbacks", async () => {
    const api = fakeApiWith(async () => res200(sseBody(["event: event\ndata: " + ENV1 + "\n\n"])));
    const { stream, events, statuses } = makeStream({ api });
    stream.start();
    await vi.advanceTimersByTimeAsync(10);
    stream.stop();
    const calls = api.openStream.mock.calls.length;
    const evts = events.length;
    const stats = statuses.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.openStream.mock.calls.length).toBe(calls);
    expect(events.length).toBe(evts);
    expect(statuses.length).toBe(stats);
  });
});
