import { describe, expect, it } from "vitest";
import { labelKey, sortedLabels } from "./labels";
import { initialState } from "./reducer";

describe("labelKey", () => {
  // The same table as Go TestLabelKey (P2-09): ASCII-only case folding.
  it("trims and folds only A–Z", () => {
    expect(labelKey(" Bug ")).toBe("bug");
    expect(labelKey("BUG")).toBe("bug");
    expect(labelKey("Ä")).toBe("Ä"); // non-ASCII is compared exactly
    expect(labelKey("İ")).toBe("İ");
    expect(labelKey("a-B_c")).toBe("a-b_c");
    expect(labelKey("")).toBe("");
  });
});

describe("sortedLabels", () => {
  it("sorts by labelKey with labelId as the tie-break", () => {
    const s = initialState();
    s.labels = {
      label000002: { name: "ui", color: "blue" },
      label000001: { name: "Bug", color: "red" },
      label000004: { name: "Ä", color: "pink" },
      label000003: { name: "bug", color: "teal" },
    };
    const sorted = sortedLabels(s).map((l) => l.labelId);
    expect(sorted).toEqual(["label000001", "label000003", "label000002", "label000004"]);
  });
});
