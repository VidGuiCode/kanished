import { describe, expect, it } from "vitest";
import { backoffDelay, cryptoRandom } from "./backoff";

describe("backoffDelay", () => {
  it("attempt 0 with random 0 → 1000, with 0.999 → 1250", () => {
    expect(backoffDelay(0, () => 0)).toBe(1000);
    expect(backoffDelay(0, () => 0.999)).toBe(1250);
  });

  it("attempt 3 with random 0.5 → 8000", () => {
    expect(backoffDelay(3, () => 0.5)).toBe(8000);
  });

  it("attempt 5 and 100 stay within [22500, 30000]", () => {
    for (const a of [5, 100]) {
      for (const r of [0, 0.25, 0.5, 0.999]) {
        const d = backoffDelay(a, () => r);
        expect(d).toBeGreaterThanOrEqual(22500);
        expect(d).toBeLessThanOrEqual(30000);
      }
    }
  });

  it("attempt −1 and NaN behave like 0", () => {
    expect(backoffDelay(-1, () => 0)).toBe(1000);
    expect(backoffDelay(Number.NaN, () => 0)).toBe(1000);
    expect(backoffDelay(-1, () => 0.999)).toBe(1250);
  });

  it("never leaves [1000, 30000] over many attempts and randoms", () => {
    for (let a = 0; a < 200; a++) {
      // Deterministic pseudo-randoms (production code uses cryptoRandom, never Math.random).
      const d = backoffDelay(a, () => ((a * 2654435761) % 2 ** 32) / 2 ** 32);
      expect(d).toBeGreaterThanOrEqual(1000);
      expect(d).toBeLessThanOrEqual(30000);
    }
  });
});

describe("cryptoRandom", () => {
  it("returns values in [0, 1) over 1000 calls", () => {
    for (let i = 0; i < 1000; i++) {
      const v = cryptoRandom();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
