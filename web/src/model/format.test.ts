// @vitest-environment node
// Checks testdata/vectors/format.json (written by hand from PROTOCOL.md §4.3, P2-FIX-09a) against
// this app: the version must be FORMAT_VERSION and the type list must be exactly KNOWN_TYPES.
import { describe, expect, it } from "vitest";
import { FORMAT_VERSION } from "./format";
import { KNOWN_TYPES } from "./validate";

type FormatVector = { formatVersion: number; types: string[] };

const modules = import.meta.glob("../../../testdata/vectors/format.json", {
  eager: true,
  import: "default",
}) as Record<string, FormatVector>;

const file = Object.values(modules)[0];

describe("format vector (PROTOCOL.md §4.6, §13)", () => {
  it("is present", () => {
    expect(file).toBeDefined();
  });

  it("holds this app's format version", () => {
    expect(file?.formatVersion).toBe(FORMAT_VERSION);
  });

  it("lists exactly the event types of this app, sorted", () => {
    expect(file?.types).toEqual([...KNOWN_TYPES].sort());
    expect(file?.types).toEqual([...(file?.types ?? [])].sort()); // the file itself is sorted
    expect(new Set(file?.types).size).toBe(file?.types.length); // no duplicate
  });

  it("fails when a type is missing or added (checked on a copy, never on the file)", () => {
    const types = file?.types ?? [];
    expect(types.slice(1)).not.toEqual([...KNOWN_TYPES].sort());
    expect([...types, "card.invented"]).not.toEqual([...KNOWN_TYPES].sort());
  });
});
