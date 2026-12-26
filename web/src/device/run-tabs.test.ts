// What a tab does with the storage that another tab has just written (D-044). The copy of localStorage that a tab
// reads can be old, also when the tab has the lock already: Firefox and Safari do that.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import { newId, newSecret } from "../crypto/secrets";
import { FakeLocks } from "../testutil/ai-server";
import { FakeDatabase, LateStorage } from "../testutil/tabs";
import { changeCode, CODE_KEY } from "./code";
import type { DeviceRoom } from "./rooms";
import { ROOMS_KEY, saveRoom, updateRoom } from "./rooms";
import { inStorage } from "./run";

const MARK = "kanished.mark";
const mine = { ...board("Mine"), role: "owner" as const };
const theirs = { ...board("Theirs"), role: "owner" as const };

let storage: LateStorage;
let database: FakeDatabase;

function board(name: string): DeviceRoom {
  const roomId = newId(16);
  return {
    roomId, host: location.origin, link: formatLink({ host: location.origin, roomId, key: newSecret(), secret: newSecret() }), role: "view",
    name, memberId: newId(8), memberName: "", joined: false, ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
  };
}

const names = (): string[] => (JSON.parse(storage.stored.get(ROOMS_KEY) ?? "[]") as DeviceRoom[]).map((r) => r.name).sort();

// otherTab writes as a tab does that this one has not heard of yet: the mark in the database, the change, the mark.
function otherTab(key: string, value: unknown, mark = "of the other tab"): void {
  database.values.set(0, mark);
  storage.other(key, JSON.stringify(value));
  storage.other(MARK, mark);
}

// catchUpAt lets this tab see the writes of the other one at its nth question to the database.
function catchUpAt(n: number): () => number {
  let asked = 0;
  database.onGet = () => {
    if (++asked === n) storage.catchUp();
  };
  return () => asked;
}

beforeEach(() => {
  storage = new LateStorage();
  database = new FakeDatabase();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("indexedDB", database);
  vi.stubGlobal("navigator", { locks: new FakeLocks() });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a change of the storage after one of another tab", () => {
  it.each([["with", true], ["without", false]])("waits until this tab sees it, %s a lock: no board is lost", async (_, has) => {
    if (!has) vi.stubGlobal("navigator", {});
    otherTab(ROOMS_KEY, [theirs]);
    const asked = catchUpAt(4);
    await expect(saveRoom(mine)).resolves.toBe(true);
    expect(names()).toEqual(["Mine", "Theirs"]);
    expect(asked()).toBe(4);
  });

  it("keeps what the other tab changed in the same board", async () => {
    await saveRoom(mine);
    otherTab(ROOMS_KEY, [{ ...mine, name: "New name" }]);
    catchUpAt(2);
    await updateRoom(mine.roomId, { lastOpenedAt: 7 });
    expect(JSON.parse(storage.stored.get(ROOMS_KEY) ?? "")).toEqual([{ ...mine, name: "New name", lastOpenedAt: 7 }]);
  });

  it("keeps what the other tab changed with the personal code", async () => {
    await inStorage(() => changeCode((s) => s.only.push("a")));
    otherTab(CODE_KEY, { ...(JSON.parse(storage.stored.get(CODE_KEY) ?? "") as object), only: ["a", "b"] });
    catchUpAt(3);
    await inStorage(() => changeCode((s) => s.only.push("c")));
    expect(JSON.parse(storage.stored.get(CODE_KEY) ?? "")).toMatchObject({ only: ["a", "b", "c"] });
  });

  it("does not wait when nothing was written since the last change that it knows", async () => {
    const asked = catchUpAt(0);
    await saveRoom(theirs);
    await saveRoom(mine);
    expect(asked()).toBe(2);
    expect(names()).toEqual(["Mine", "Theirs"]);
  });

  it("also ends the wait when the other tab was closed before it wrote", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    database.values.set(0, "of a closed tab");
    let asked = 0;
    database.onGet = () => {
      asked++;
      vi.setSystemTime(Date.now() + 250);
    };
    await expect(saveRoom(mine)).resolves.toBe(true);
    expect([asked, names()]).toEqual([4, ["Mine"]]);
    await saveRoom(theirs); // and only once
    expect([asked, names()]).toEqual([5, ["Mine", "Theirs"]]);
  });
});

describe("the mark of a change", () => {
  const marks = (): unknown[] => [database.values.get(0), storage.stored.get(MARK)];

  it("is in the database before the change and in localStorage after it, and says nothing about it", async () => {
    let during: unknown[] = [];
    await inStorage(() => {
      during = marks();
      storage.setItem(ROOMS_KEY, "[]");
    });
    expect(during).toEqual([expect.stringMatching(/^[\w-]{11}$/), MARK]); // the key itself only takes the space
    expect(marks()).toEqual([during[0], during[0]]);
    expect(storage.writes).toEqual([MARK, ROOMS_KEY, MARK]);
    await inStorage(() => {});
    expect(marks()[0]).not.toBe(during[0]);
  });

  it("is there too when the change fails, so that the next one does not wait", async () => {
    await expect(inStorage(() => { throw new Error("x"); })).rejects.toThrow("x");
    expect(marks()[1]).toBe(marks()[0]);
    expect(marks()[1]).toBeDefined();
  });

  it("takes its space in localStorage before it is in the database", async () => {
    storage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 100)); // a wait would ask the database again and again
    let asked = 0;
    database.onGet = () => void asked++;
    for (const n of [1, 2, 3]) {
      await expect(inStorage(() => marks())).resolves.toEqual([undefined, undefined]);
      expect(asked).toBe(n);
    }
  });

  it("is given up when it was in localStorage and there is no space for it any more: one change waits, not all", async () => {
    otherTab(ROOMS_KEY, [theirs]);
    storage.stored.delete(MARK);
    storage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 250));
    let asked = 0;
    database.onGet = () => void asked++;
    await inStorage(() => 1);
    expect(asked).toBe(4);
    await inStorage(() => 1);
    expect(asked).toBe(5);
  });

  it("is not needed when localStorage is switched off: the change says that it failed, at once", async () => {
    otherTab(ROOMS_KEY, []);
    vi.stubGlobal("localStorage", null); // Firefox
    let asked = 0;
    database.onGet = () => void asked++;
    await expect(saveRoom(mine)).resolves.toBe(false);
    await expect(saveRoom(mine)).resolves.toBe(false);
    expect([asked, database.values.get(0)]).toEqual([2, undefined]);
  });
});

describe("a browser without a database to use", () => {
  it.each([
    ["has none", () => vi.stubGlobal("indexedDB", undefined)],
    ["refuses it", () => (database.opens = "with an error")],
    ["takes the transaction back", () => (database.onGet = () => { throw new Error("x"); })],
  ])("that %s keeps the change all the same", async (_, spoil) => {
    spoil();
    await expect(saveRoom(mine)).resolves.toBe(true);
    expect([names(), storage.writes]).toEqual([["Mine"], [ROOMS_KEY]]);
  });

  // tab is a page of its own: what the app keeps in its memory belongs to one page.
  const tab = async (): Promise<typeof saveRoom> => {
    vi.resetModules();
    return (await import("./rooms")).saveRoom;
  };

  it("that never answers keeps the changes of all tabs after 3 seconds, one after the other", async () => {
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    const tabs: (typeof saveRoom)[] = [];
    while (tabs.length < 10) tabs.push(await tab()); // at the same time they would get the same page
    const { setItem } = storage;
    const held: boolean[] = [];
    storage.setItem = (key, value) => {
      held.push(locks.isHeld("kanished.storage"));
      setItem.call(storage, key, value);
    };
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    database.opens = "never";
    const saved = Promise.all(tabs.map((save, i) => save(board(`${i}`))));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(names()).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(names()).toEqual([..."0123456789"]);
    expect(held).toEqual(Array(10).fill(true));
    await expect(saved).resolves.toEqual(Array(10).fill(true));
  });

  it("that did not answer is not asked again before it does", async () => {
    const save = await tab();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    database.opens = "never";
    const saved = save(mine);
    await vi.advanceTimersByTimeAsync(3_000);
    await saved;
    await expect(save(theirs)).resolves.toBe(true); // with no time in between
    expect([database.opened, storage.stored.has(MARK)]).toEqual([1, false]);
    vi.useRealTimers();
    database.answer();
    await new Promise((resolve) => setTimeout(resolve));
    await save({ ...mine, name: "Again" });
    expect([database.opened, storage.stored.get(MARK)]).toEqual([2, database.values.get(0)]);
    expect(names()).toEqual(["Again", "Theirs"]);
  });

  it("that answered in time is asked again at every later change", async () => {
    const save = await tab();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    await save(mine);
    await vi.advanceTimersByTimeAsync(10_000);
    await save(theirs);
    expect(database.opened).toBe(2);
  });

  it("that opens but does not answer a question gives the lock back after 3 seconds", async () => {
    const save = await tab();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    database.opens = "without an answer";
    const saved = Promise.all([save(mine), save(theirs)]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(names()).toContain("Mine");
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(saved).resolves.toEqual([true, true]);
    expect(names()).toEqual(["Mine", "Theirs"]);
  });
});
