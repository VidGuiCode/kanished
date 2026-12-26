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

describe("PresenceSender", () => {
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

// A room of people who each run a sender and a list, as a page does: what one posts reaches everybody
// who is there 50 ms later. Every post is written down with its time.
describe("people answer somebody who comes (P3-FIX-11)", () => {
  interface Person {
    id: string;
    list: OnlineList;
    sender: PresenceSender;
    doc: ReturnType<typeof fakeDoc>;
  }
  const knows = (p: Person): number => p.list.online(Date.now()).length;

  function room() {
    vi.useFakeTimers();
    let seed = 7; // the same "random" numbers in every run
    vi.spyOn(crypto, "getRandomValues").mockImplementation((buf) => {
      seed = (seed * 16807) % 2147483647;
      if (buf instanceof Uint32Array) buf[0] = (seed / 2147483647) * 2 ** 32;
      return buf;
    });
    const people: Person[] = [];
    const posts: { id: string; at: number }[] = [];
    function relay(id: string): void {
      posts.push({ id, at: Date.now() });
      setTimeout(() => {
        for (const p of people) {
          if (p.list.seen({ v: 1, memberId: id, name: id, at: Date.now() }, Date.now())) p.sender.answer(knows(p));
        }
      }, 50);
    }
    function come(id: string): Person {
      const doc = fakeDoc();
      const person: Person = { id, list: new OnlineList(), doc, sender: new PresenceSender({ post: async () => relay(id), build: async () => "blob", doc }) };
      person.list.setSelf(id, id);
      people.push(person);
      person.sender.start();
      return person;
    }
    // busiest is the largest number of posts in any 60 s.
    const busiest = (): number => Math.max(...posts.map((a) => posts.filter((b) => b.at >= a.at && b.at < a.at + 60_000).length));
    return { people, posts, relay, come, busiest };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("somebody who comes knows the other one within two seconds, after one answer", async () => {
    const { come, posts } = room();
    come("ana");
    await vi.advanceTimersByTimeAsync(8_000);
    posts.length = 0;
    const bo = come("bo");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(knows(bo)).toBe(2);
    expect(posts.filter((p) => p.id === "ana")).toHaveLength(1);
    // Nobody is new any more: only the posts of every 20 s go on.
    posts.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts).toHaveLength(6);
  });

  it("with 20 people everybody is known within 20 seconds, and no minute has more posts than allowed", async () => {
    const { come, posts, busiest } = room();
    for (let i = 0; i < 19; i++) {
      come(`p${String(i)}`);
      await vi.advanceTimersByTimeAsync(700);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    const last = come("last");
    const before = posts.length;
    await vi.advanceTimersByTimeAsync(14_500);
    expect(knows(last)).toBe(20);
    expect(posts.length - before).toBeLessThanOrEqual(45); // 20 of the usual ones, 19 answers, and the last one's own
    await vi.advanceTimersByTimeAsync(120_000);
    expect(busiest()).toBeLessThanOrEqual(120);
  });

  it("20 people who come at the same moment stay under the limit too", async () => {
    const { come, people, busiest } = room();
    for (let i = 0; i < 20; i++) come(`p${String(i)}`);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(people.map(knows)).toEqual(people.map(() => 20));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(busiest()).toBeLessThanOrEqual(120);
  });

  it("a stream of new ids cannot make the room answer without end", async () => {
    const { come, posts, relay } = room();
    for (let i = 0; i < 5; i++) come(`p${String(i)}`);
    await vi.advanceTimersByTimeAsync(5_000);
    posts.length = 0;
    for (let i = 0; i < 120; i++) {
      relay(`stranger${String(i)}`);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(posts.filter((p) => !p.id.startsWith("stranger")).length).toBeLessThanOrEqual(90);
  });

  it("a hidden tab and a stopped one do not answer", async () => {
    const { come, posts } = room();
    const ana = come("ana");
    const cy = come("cy");
    await vi.advanceTimersByTimeAsync(5_000);
    ana.sender.answer(2);
    ana.doc.flip("hidden");
    ana.sender.answer(2);
    cy.sender.answer(2);
    cy.sender.stop();
    cy.sender.answer(2);
    posts.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(posts).toEqual([]);
  });
});
