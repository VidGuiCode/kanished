import { describe, expect, it } from "vitest";
import { afterForIndex } from "./order";

describe("afterForIndex", () => {
  const ids = ["a", "b", "c"];

  it("move to position 0 → null (the top)", () => {
    expect(afterForIndex(ids, "b", 0)).toBeNull();
    expect(afterForIndex(ids, "a", 0)).toBeNull(); // already first: rest without a, index 0 → top
  });

  it("move one position up and down", () => {
    expect(afterForIndex(ids, "c", 1)).toBe("a"); // between a and b
    expect(afterForIndex(ids, "a", 1)).toBe("b"); // directly after b
    expect(afterForIndex(ids, "a", 2)).toBe("c"); // directly after c (the end)
    expect(afterForIndex(ids, "a", 0)).toBeNull(); // a stays top (index in the rest is 0)
  });

  it("move to the end → the last other id", () => {
    expect(afterForIndex(ids, "a", 3)).toBe("c");
    expect(afterForIndex(ids, "b", 2)).toBe("c");
  });

  it("index beyond the end clamps; negative clamps to 0", () => {
    expect(afterForIndex(ids, "b", 99)).toBe("c");
    expect(afterForIndex(ids, "b", -3)).toBeNull();
  });

  it("a list with only the moving id → null", () => {
    expect(afterForIndex(["only0000001"], "only0000001", 0)).toBeNull();
    expect(afterForIndex(["only0000001"], "only0000001", 5)).toBeNull(); // rest is empty
  });

  it("excludes the moving id wherever it sits", () => {
    expect(afterForIndex(["x", "a", "y", "b"], "a", 2)).toBe("y");
    expect(afterForIndex(["x", "a", "y", "b"], "b", 1)).toBe("x");
  });
});
