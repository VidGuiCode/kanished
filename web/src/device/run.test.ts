// How operations wait for each other and for the server.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { ListFullError } from "../crypto/record";
import { FakeLocks } from "../testutil/ai-server";
import { DeviceError } from "./errors";
import { Again, codeOf, failure, inStorage, isOffline, oneAtATime, refused, retry } from "./run";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("oneAtATime", () => {
  it.each([["with", true], ["without", false]])("keeps one line for each lock %s navigator.locks", async (_, has) => {
    vi.stubGlobal("navigator", has ? { locks: new FakeLocks() } : {});
    const order: string[] = [];
    let end = (): void => {};
    const waits = new Promise<void>((resolve) => (end = resolve));
    const first = oneAtATime("kanished.ai", "ai_busy", async () => {
      await oneAtATime("kanished.code", "code_busy", async () => order.push("code in ai")); // no deadlock
      await waits;
      order.push("ai 1");
    });
    const second = oneAtATime("kanished.ai", "ai_busy", async () => order.push("ai 2"));
    await oneAtATime("kanished.code", "code_busy", async () => order.push("code"));
    end();
    await Promise.all([first, second]);
    expect(order.slice(-2)).toEqual(["ai 1", "ai 2"]);
    expect(order).toHaveLength(4);
    // A failure does not hold up the next one.
    await expect(oneAtATime("kanished.ai", "ai_busy", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(oneAtATime("kanished.ai", "ai_busy", async () => 5)).resolves.toBe(5);
  });

  it("gives up after 30 seconds with the code of the caller", async () => {
    vi.useFakeTimers();
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    void oneAtATime("kanished.code", "code_busy", () => new Promise(() => {}));
    const waiting = expect(oneAtATime("kanished.code", "code_busy", async () => 1)).rejects.toMatchObject({ code: "code_busy" });
    await vi.advanceTimersByTimeAsync(30_000);
    await waiting;
    locks.closeTab(); // the browser gives the lock of a closed tab to the next one
    await expect(oneAtATime("kanished.code", "code_busy", async () => 1)).resolves.toBe(1);
  });
});

describe("inStorage", () => {
  const waitsFor = (locks: FakeLocks): void => {
    vi.stubGlobal("navigator", { locks });
    void oneAtATime("kanished.storage", "", () => new Promise(() => {}));
  };

  it("runs work alone, also inside the two other locks, and gives back what it returns or throws", async () => {
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    const held = (): boolean => locks.isHeld("kanished.storage");
    const got = oneAtATime("kanished.ai", "ai_busy", () => oneAtATime("kanished.code", "code_busy", () => inStorage(held)));
    await expect(got).resolves.toBe(true);
    let n = 0;
    await expect(inStorage(() => { n++; throw new DeviceError("browser_storage"); })).rejects.toMatchObject({ code: "browser_storage" });
    expect([n, held()]).toEqual([1, false]); // not a second time without the lock
  });

  it("waits for the tab that writes", async () => {
    const locks = new FakeLocks();
    waitsFor(locks);
    let done = false;
    const mine = inStorage(() => (done = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toBe(false);
    locks.closeTab();
    await expect(mine).resolves.toBe(true);
  });

  it("goes on without the lock after 5 seconds: a tab that sleeps must not keep a board from opening", async () => {
    vi.useFakeTimers();
    waitsFor(new FakeLocks());
    const work = vi.fn(() => 1);
    const mine = inStorage(work);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await expect(mine).resolves.toBe(1);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["has no locks", {}],
    ["refuses them", { locks: { request: () => Promise.reject(new DOMException("blocked", "SecurityError")) } }],
  ])("runs work in a browser that %s", async (_, navigator) => {
    vi.stubGlobal("navigator", navigator);
    await expect(inStorage(() => 1)).resolves.toBe(1);
  });
});

describe("retry", () => {
  it("tries at most 6 times and then says why", async () => {
    let n = 0;
    const why = new ApiError(409, "conflict", "m");
    await expect(retry(async () => { n++; throw new Again(why); })).rejects.toBe(why);
    expect(n).toBe(6);
    await expect(retry(async () => { n++; throw new DeviceError("x"); })).rejects.toThrow("x");
    expect(n).toBe(7);
    await retry(async () => { if (++n < 9) throw new Again(why); });
    expect(n).toBe(9);
  });
});

describe("failures", () => {
  it("have a code, a text and what the caller has to know", () => {
    expect(failure(new DeviceError("code_busy"))).toEqual({
      ok: false, code: "code_busy", message: "Another tab is updating your boards right now. Try again in a moment.",
    });
    expect(failure(new DeviceError("network", { roomId: "r", text: "t", unsure: true }))).toEqual({
      ok: false, code: "network", message: "t", roomId: "r", unsure: true,
    });
    expect(failure(new ApiError(429, "rate_limited", "Wait 3 s."))).toMatchObject({ message: "Wait 3 s." });
    expect(codeOf(new ListFullError())).toBe("list_full");
    expect(codeOf(new Error("x"))).toBe("unknown");
  });

  it("only an answer of the server itself says that nothing happened", () => {
    const sure = [new ApiError(403, "forbidden", "m"), new ApiError(507, "storage_full", "m"), new ApiError(0, "bad_request", "m"), new Error("x")];
    const unsure = [new ApiError(0, "network", "m"), new ApiError(409, "conflict", "m"), new ApiError(500, "internal", "m"), new ApiError(404, "bad_response", "m")];
    expect(sure.map(refused)).toEqual([true, true, true, true]);
    expect(unsure.map(refused)).toEqual([false, false, false, false]);
    expect([new ApiError(0, "timeout", "m"), new ApiError(503, "x", "m")].map(isOffline)).toEqual([true, false]);
  });
});
