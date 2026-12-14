// @vitest-environment node
// Cross-language snapshot check (P3-11): every Go canonical state of
// testdata/vectors/snapshots/go-canonical.json (written by `go test ./internal/events -run
// TestGoCanonicalFixture -update`) loads in the browser, and serializeState gives the same bytes in
// the comparison form of PROTOCOL.md §5 (object keys sorted, arrays in board order): Go writes its
// keys sorted, serializeState in the order the state was built, and nothing else may differ — no
// string escape, number form or value. So a snapshot an agent writes loads in the browser exactly
// as it was written.
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "./reducer";
import { parseSnapshotState, serializeState } from "./snapshot";

type Entry = { name: string; canonical: string };

// sortKeys returns v with every object's keys in sorted order (arrays keep their order).
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v !== "object" || v === null) return v;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(v).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k]);
  return out;
}

// comparisonForm is the §5 comparison form of a serialised state.
function comparisonForm(text: string): string {
  return JSON.stringify(sortKeys(JSON.parse(text)));
}
const modules = import.meta.glob("../../../testdata/vectors/snapshots/go-canonical.json", {
  eager: true,
  import: "default",
}) as Record<string, Entry[]>;

describe("Go canonical snapshots in the browser", () => {
  it("parseSnapshotState loads every Go canonical state and serializeState gives the same bytes", () => {
    const files = Object.values(modules);
    expect(files.length).toBe(1);
    const entries = files[0] ?? [];
    expect(entries.length).toBeGreaterThanOrEqual(10);
    for (const e of entries) {
      const parsed = parseSnapshotState(e.canonical, DEFAULT_LIMITS);
      expect(parsed, e.name).not.toBeNull();
      if (parsed === null) continue;
      const text = serializeState(parsed);
      expect(comparisonForm(text), e.name).toBe(e.canonical);
      // The same bytes apart from the key order: same length, same characters.
      expect(text.length, e.name).toBe(e.canonical.length);
    }
  });
});
