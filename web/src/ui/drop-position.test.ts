import { describe, expect, it } from "vitest";
import { afterFor, columnUnderPointer, dropIndex, isNoop } from "./drop-position";

describe("dropIndex", () => {
  it("counts midpoints below the pointer", () => {
    expect(dropIndex([], 50)).toBe(0);
    expect(dropIndex([10, 30, 50, 70], 0)).toBe(0); // above all
    expect(dropIndex([10, 30, 50, 70], 20)).toBe(1); // between
    expect(dropIndex([10, 30, 50, 70], 100)).toBe(4); // below all
    expect(dropIndex([10, 30, 50, 70], 50)).toBe(2); // exactly on a midpoint → not <
  });
});

describe("afterFor", () => {
  it("index 0 → null, otherwise the id before the index", () => {
    expect(afterFor(["a", "b", "c"], 0)).toBeNull();
    expect(afterFor(["a", "b", "c"], 1)).toBe("a");
    expect(afterFor(["a", "b", "c"], 3)).toBe("c");
  });
});

describe("isNoop", () => {
  const ids = ["a", "b", "c"];
  it("same list, same predecessor → noop", () => {
    expect(isNoop(ids, "a", true, null)).toBe(true); // already first
    expect(isNoop(ids, "b", true, "a")).toBe(true); // already after a
    expect(isNoop(ids, "c", true, "b")).toBe(true);
  });
  it("moved one down, other list, or unknown id → not noop", () => {
    expect(isNoop(ids, "b", true, null)).toBe(false); // moved to top
    expect(isNoop(ids, "a", true, "c")).toBe(false); // moved to end
    expect(isNoop(ids, "b", false, "a")).toBe(false); // other list
    expect(isNoop(ids, "zz", true, null)).toBe(false); // unknown id
  });
});

describe("columnUnderPointer", () => {
  const rects = [
    { id: "c1", left: 0, right: 100 },
    { id: "c2", left: 110, right: 210 },
    { id: "c3", left: 220, right: 320 },
  ];
  it("inside a rect → that column; between → nearest edge; outside all → nearest; empty → null", () => {
    expect(columnUnderPointer(rects, 50)).toBe("c1");
    expect(columnUnderPointer(rects, 210)).toBe("c2");
    expect(columnUnderPointer(rects, 105)).toBe("c1"); // closer to c1's right edge
    expect(columnUnderPointer(rects, 216)).toBe("c3"); // closer to c3's left edge
    expect(columnUnderPointer(rects, -50)).toBe("c1");
    expect(columnUnderPointer(rects, 999)).toBe("c3");
    expect(columnUnderPointer([], 50)).toBeNull();
  });
});
