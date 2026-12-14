import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeFilterCount,
  emptyFilter,
  isFilterActive,
  loadFilterState,
  saveFilterState,
  weekRange,
} from "./filter";
import type { CardFilter } from "./filter";

const ROOM = "room0000abcd";

function throwingStorage(): Storage {
  return {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  } as unknown as Storage;
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("emptyFilter / isFilterActive / activeFilterCount", () => {
  it("empty filter is not active and counts zero", () => {
    expect(emptyFilter()).toEqual({
      text: "",
      assignees: [],
      labels: [],
      priorities: [],
      due: "any",
      blocked: "any",
    });
    expect(isFilterActive(emptyFilter())).toBe(false);
    expect(activeFilterCount(emptyFilter())).toBe(0);
  });

  it("every group counts once; spaces alone do not count as text", () => {
    const f: CardFilter = {
      text: "  ",
      assignees: ["none"],
      labels: ["lbl0000001"],
      priorities: ["high"],
      due: "week",
      blocked: "blocked",
    };
    expect(activeFilterCount(f)).toBe(5); // spaces only: text does not count
    expect(isFilterActive(f)).toBe(true); // the other groups do
    f.text = " x ";
    expect(activeFilterCount(f)).toBe(6);
  });
});

describe("weekRange", () => {
  it("Monday stays Monday; Wednesday goes back; Sunday goes back six", () => {
    // 2026-11-30 is a Monday, 2026-12-02 a Wednesday, 2026-12-06 a Sunday.
    expect(weekRange("2026-11-30")).toEqual({ start: "2026-11-30", end: "2026-12-06" });
    expect(weekRange("2026-12-02")).toEqual({ start: "2026-11-30", end: "2026-12-06" });
    expect(weekRange("2026-12-06")).toEqual({ start: "2026-11-30", end: "2026-12-06" });
  });

  it("crosses a month end and a year end", () => {
    expect(weekRange("2026-11-01")).toEqual({ start: "2026-10-26", end: "2026-11-01" });
    expect(weekRange("2026-12-31")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
  });
});

describe("loadFilterState", () => {
  it("returns the default when nothing is stored", () => {
    expect(loadFilterState(ROOM)).toEqual({ filter: emptyFilter(), sort: "manual" });
  });

  it("reads valid data back unchanged", () => {
    saveFilterState(ROOM, {
      filter: { text: "bug ui", assignees: ["none", "ai"], labels: ["lbl0000001"], priorities: ["high"], due: "week", blocked: "blocked" },
      sort: "due",
    });
    expect(loadFilterState(ROOM)).toEqual({
      filter: { text: "bug ui", assignees: ["none", "ai"], labels: ["lbl0000001"], priorities: ["high"], due: "week", blocked: "blocked" },
      sort: "due",
    });
  });

  it("invalid JSON falls back to the default", () => {
    sessionStorage.setItem(`kanished.filter.${ROOM}`, "{not json");
    expect(loadFilterState(ROOM)).toEqual({ filter: emptyFilter(), sort: "manual" });
  });

  it("a wrong value in one field falls back alone; the others stay", () => {
    sessionStorage.setItem(
      `kanished.filter.${ROOM}`,
      JSON.stringify({
        filter: { text: "find me", assignees: "nope", labels: [7], priorities: ["high"], due: "someday", blocked: "blocked" },
        sort: "priority",
      }),
    );
    expect(loadFilterState(ROOM)).toEqual({
      filter: { text: "find me", assignees: [], labels: [], priorities: ["high"], due: "any", blocked: "blocked" },
      sort: "priority",
    });
  });

  it("text over the limit falls back to empty; an unknown sort to manual; unknown ids stay", () => {
    sessionStorage.setItem(
      `kanished.filter.${ROOM}`,
      JSON.stringify({
        filter: { text: "x".repeat(201), assignees: ["memberGone1"], labels: ["lbl0000099"], priorities: ["urgent", "bogus"], due: "none", blocked: "any" },
        sort: "shuffle",
      }),
    );
    expect(loadFilterState(ROOM)).toEqual({
      filter: { text: "", assignees: ["memberGone1"], labels: ["lbl0000099"], priorities: ["urgent"], due: "none", blocked: "any" },
      sort: "manual",
    });
  });

  it("non-object stored values fall back to the default", () => {
    sessionStorage.setItem(`kanished.filter.${ROOM}`, JSON.stringify([1, 2]));
    expect(loadFilterState(ROOM)).toEqual({ filter: emptyFilter(), sort: "manual" });
    sessionStorage.setItem(`kanished.filter.${ROOM}`, JSON.stringify({ filter: "nope", sort: 5 }));
    expect(loadFilterState(ROOM)).toEqual({ filter: emptyFilter(), sort: "manual" });
  });

  it("a throwing sessionStorage falls back to the default", () => {
    vi.stubGlobal("sessionStorage", throwingStorage());
    expect(loadFilterState(ROOM)).toEqual({ filter: emptyFilter(), sort: "manual" });
  });
});

describe("saveFilterState", () => {
  it("writes JSON under kanished.filter.<roomId>", () => {
    saveFilterState(ROOM, { filter: emptyFilter(), sort: "priority" });
    expect(sessionStorage.getItem(`kanished.filter.${ROOM}`)).toContain('"sort":"priority"');
  });

  it("swallows a throwing sessionStorage", () => {
    vi.stubGlobal("sessionStorage", throwingStorage());
    expect(() => saveFilterState(ROOM, { filter: emptyFilter(), sort: "manual" })).not.toThrow();
  });
});
