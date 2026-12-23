// @vitest-environment node
// P2-17: presence payload encoding, the online list and the sender's timers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodePresence, encodePresence, OnlineList, PresenceSender } from "./presence";
import type { PresenceDoc } from "./presence";
import { importKey, seal } from "../crypto/aead";
import { newKey } from "../crypto/secrets";

const room1 = "AAAAAAAAAAAAAAAAAAAAAA";
const room2 = "BBBBBBBBBBBBBBBBBBBBBB";

async function testKey(): Promise<CryptoKey> {
  return importKey(newKey());
}

describe("encodePresence / decodePresence", () => {
  it("round-trips a payload", async () => {
    const key = await testKey();
    const p = { v: 1 as const, memberId: "memberAna01", name: "Ana", at: 1795770000000 };
    const blob = await encodePresence(key, room1, p);
    expect(await decodePresence(key, room1, blob)).toEqual(p);
  });

  it("cleans a broken character in the name (P2-FIX-58)", async () => {
    const key = await testKey();
    const blob = await encodePresence(key, room1, { v: 1, memberId: "memberAna01", name: "Ana \ud83d", at: 1 });
    expect(await decodePresence(key, room1, blob)).toMatchObject({ name: "Ana \ufffd" });
  });

  it("another room id or another purpose decrypts to null", async () => {
    const key = await testKey();
    const blob = await encodePresence(key, room1, { v: 1, memberId: "memberAna01", name: "Ana", at: 1 });
    expect(await decodePresence(key, room2, blob)).toBeNull();
    const evtBlob = await seal(key, room1, "event", new TextEncoder().encode("{}"));
    expect(await decodePresence(key, room1, evtBlob)).toBeNull();
  });

  it("a damaged blob or a bad shape is null and never throws", async () => {
    const key = await testKey();
    expect(await decodePresence(key, room1, "not-base64url!!")).toBeNull();
    expect(await decodePresence(key, room1, "")).toBeNull();

    const bad = async (payload: unknown): Promise<boolean> => {
      const blob = await seal(key, room1, "presence", new TextEncoder().encode(JSON.stringify(payload)));
      return (await decodePresence(key, room1, blob)) === null;
    };
    expect(await bad({ v: 2, memberId: "memberAna01", name: "Ana", at: 1 })).toBe(true);
    expect(await bad({ v: 1, memberId: "short", name: "Ana", at: 1 })).toBe(true);
    expect(await bad({ v: 1, memberId: "memberAna01", name: "a".repeat(41), at: 1 })).toBe(true);
    expect(await bad({ v: 1, memberId: "memberAna01", name: "Ana", at: "1" })).toBe(true);
    expect(await bad({ v: 1, memberId: "memberAna01", name: 7, at: 1 })).toBe(true);
    expect(await bad("nope")).toBe(true);
  });

  it("trims the name and treats an empty name as a viewer", async () => {
    const key = await testKey();
    const blob = await encodePresence(key, room1, { v: 1, memberId: "memberAna01", name: "  Ana  ", at: 5 });
    expect((await decodePresence(key, room1, blob))?.name).toBe("Ana");
    const empty = await encodePresence(key, room1, { v: 1, memberId: "memberAna01", name: "", at: 5 });
    expect((await decodePresence(key, room1, empty))?.name).toBe("");
  });
});

describe("OnlineList", () => {
  const p = (memberId: string, name: string) => ({ v: 1 as const, memberId, name, at: 0 });

  it("lists two members and keeps only the newer message of the same member", () => {
    const list = new OnlineList();
    list.seen(p("memberAna01", "Ana"), 1000);
    list.seen(p("memberBob01", "Bob"), 2000);
    expect(list.online(2000).map((e) => e.name)).toEqual(["Ana", "Bob"]);
    list.seen(p("memberAna01", "Ana"), 5000);
    const entries = list.online(5000);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.lastSeen).toBe(5000);
  });

  it("expires an entry 60 s after its last message, but not before", () => {
    const list = new OnlineList();
    list.seen(p("memberAna01", "Ana"), 0);
    expect(list.online(59_999)).toHaveLength(1);
    expect(list.online(60_001)).toHaveLength(0);
  });

  it("your own blob coming back on the stream does not downgrade your entry", () => {
    const list = new OnlineList();
    list.setSelf("memberMe00001", "Me");
    list.seen(p("memberMe00001", "Me"), 0);
    const entries = list.online(10_000_000); // long after: still listed, still yours
    expect(entries).toHaveLength(1);
    expect(entries[0]!.self).toBe(true);
    expect(entries[0]!.lastSeen).toBe(Number.POSITIVE_INFINITY);
  });

  it("your own entry never expires and sorts first; viewers come last", () => {    const list = new OnlineList();
    list.setSelf("memberMe00001", "Zed"); // sorts before the others by name, but is self
    list.seen(p("memberBob01", "Bob"), 0);
    list.seen(p("memberVie0001", ""), 0);
    const entries = list.online(30_000);
    expect(entries.map((e) => e.name)).toEqual(["Zed", "Bob", ""]);
    expect(entries[0]!.self).toBe(true);
    expect(entries[1]!.self).toBe(false);
    // long after the others went quiet you are still listed
    expect(list.online(10_000_000).map((e) => e.name)).toEqual(["Zed"]);
  });
  it("deletes an entry past the TTL from the map, so a clock that moves back cannot revive it", () => {
    const list = new OnlineList();
    list.seen(p("memberAna01", "Ana"), 0);
    expect(list.online(60_001)).toHaveLength(0);
    expect(list.online(0)).toHaveLength(0); // gone from the map, not only filtered out
  });

  it("ignores a presence message more than 10 minutes old and lists a 9-minute-old one", () => {
    const list = new OnlineList();
    const now = 10 * 60_000;
    list.seen({ ...p("memberOld01", "Old"), at: now - 11 * 60_000 }, now);
    expect(list.online(now)).toHaveLength(0);
    list.seen({ ...p("memberNew01", "New"), at: now - 9 * 60_000 }, now);
    expect(list.online(now).map((e) => e.name)).toEqual(["New"]);
  });
});

describe("PresenceSender", () => {
  type FakeDoc = PresenceDoc & { listeners: Array<() => void>; flip(state: string): void };

  function fakeDoc(): FakeDoc {
    const d: FakeDoc = {
      visibilityState: "visible",
      listeners: [] as Array<() => void>,
      addEventListener: (_t: "visibilitychange", l: () => void) => {
        d.listeners.push(l);
      },
      removeEventListener: (_t: "visibilitychange", l: () => void) => {
        d.listeners = d.listeners.filter((x) => x !== l);
      },
      flip(state: string) {
        d.visibilityState = state;
        for (const l of d.listeners) l();
      },
    };
    return d;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends at start, 20 s and 40 s; hidden stops, visible sends at once again", async () => {
    vi.useFakeTimers();
    const post = vi.fn(async () => {});
    const doc = fakeDoc();
    const sender = new PresenceSender({ post, build: async () => "blob", doc });
    sender.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(post).toHaveBeenCalledTimes(3);

    doc.visibilityState = "hidden";
    doc.flip("hidden");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(post).toHaveBeenCalledTimes(3); // no sends while hidden

    doc.flip("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(4); // immediate send on becoming visible
    await vi.advanceTimersByTimeAsync(20_000);
    expect(post).toHaveBeenCalledTimes(5); // the timer runs again
    sender.stop();
  });

  it("a failed post is ignored; the next tick still sends", async () => {
    vi.useFakeTimers();
    const post = vi.fn(async () => {
      throw new Error("network");
    });
    const doc = fakeDoc();
    const sender = new PresenceSender({ post, build: async () => "blob", doc });
    sender.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(post).toHaveBeenCalledTimes(2);
    sender.stop();
  });

  it("stop clears the timer and the visibility listener", async () => {
    vi.useFakeTimers();
    const post = vi.fn(async () => {});
    const doc = fakeDoc();
    const sender = new PresenceSender({ post, build: async () => "blob", doc });
    sender.start();
    await vi.advanceTimersByTimeAsync(0);
    sender.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(doc.listeners).toHaveLength(0);
    doc.flip("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1); // no listener left
  });
});
