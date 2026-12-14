// @vitest-environment node
// P2-16: keyboard move targets and after values.
import { describe, expect, it } from "vitest";
import { endOfColumn, keyboardMoveTarget, positionOf, positionToAfter } from "./moves";
import type { MovePosition } from "./moves";
import { initialState } from "./reducer";
import { makeCard } from "../testutil/fakes";
import type { BoardState } from "./types";

// Three columns: A (3 cards), B (1 card), C (0 cards).
function board(): BoardState {
  const s = initialState();
  s.columns = [
    { columnId: "colA", title: "To do", done: false, limit: null, cards: ["cardA1", "cardA2", "cardA3"] },
    { columnId: "colB", title: "Doing", done: false, limit: null, cards: ["cardB1"] },
    { columnId: "colC", title: "Done", done: true, limit: null, cards: [] },
  ];
  s.cards = {
    cardA1: makeCard({ columnId: "colA" }),
    cardA2: makeCard({ columnId: "colA" }),
    cardA3: makeCard({ columnId: "colA" }),
    cardB1: makeCard({ columnId: "colB" }),
  };
  return s;
}

const p = (columnId: string, index: number): MovePosition => ({ columnId, index });

describe("keyboardMoveTarget", () => {
  it("up and down move inside the column; null at both edges", () => {
    const s = board();
    expect(keyboardMoveTarget(s, p("colA", 1), "cardA2", "up")).toEqual(p("colA", 0));
    expect(keyboardMoveTarget(s, p("colA", 1), "cardA2", "down")).toEqual(p("colA", 2));
    expect(keyboardMoveTarget(s, p("colA", 0), "cardA1", "up")).toBeNull();
    // own length without the card is 2, so index 2 is the bottom
    expect(keyboardMoveTarget(s, p("colA", 2), "cardA3", "down")).toBeNull();
  });

  it("left and right change the column with the index clamped; null at the board edges", () => {
    const s = board();
    expect(keyboardMoveTarget(s, p("colA", 2), "cardA3", "right")).toEqual(p("colB", 1)); // clamped to colB's length
    expect(keyboardMoveTarget(s, p("colA", 5), "cardA3", "right")).toEqual(p("colB", 1)); // over-long index clamps
    expect(keyboardMoveTarget(s, p("colA", 0), "cardA1", "left")).toBeNull(); // first column
    expect(keyboardMoveTarget(s, p("colB", 0), "cardB1", "left")).toEqual(p("colA", 0));
    expect(keyboardMoveTarget(s, p("colB", 0), "cardB1", "right")).toEqual(p("colC", 0)); // empty column: index 0
    expect(keyboardMoveTarget(s, p("colC", 0), "cardB1", "right")).toBeNull(); // last column
  });

  it("unknown card or column → null", () => {
    const s = board();
    expect(keyboardMoveTarget(s, p("colA", 0), "cardGone", "down")).toBeNull();
    expect(keyboardMoveTarget(s, p("colX", 0), "cardA1", "down")).toBeNull();
  });
});

describe("positionToAfter", () => {
  it("index 0 → null (top), middle and end name the card before, own column skips the old place", () => {
    const s = board();
    expect(positionToAfter(s, "cardA2", p("colA", 0))).toBeNull(); // top
    expect(positionToAfter(s, "cardA2", p("colA", 2))).toBe("cardA3"); // end of its own column
    expect(positionToAfter(s, "cardA3", p("colA", 1))).toBe("cardA1"); // middle: the old place is not counted
    expect(positionToAfter(s, "cardA2", p("colB", 1))).toBe("cardB1");
    expect(positionToAfter(s, "cardA2", p("colC", 0))).toBeNull(); // empty column
    expect(positionToAfter(s, "cardA2", p("colC", 3))).toBeNull(); // clamped to the only valid index 0
  });
});

describe("positionOf", () => {
  it("the card's index in its own column without itself", () => {
    const s = board();
    expect(positionOf(s, "cardA1")).toEqual(p("colA", 0));
    expect(positionOf(s, "cardA3")).toEqual(p("colA", 2));
    expect(positionOf(s, "cardB1")).toEqual(p("colB", 0));
    expect(positionOf(s, "cardGone")).toBeNull();
  });
});

describe("endOfColumn (P2-FIX-19)", () => {
  it("another column: after its last card; an empty column: index 0", () => {
    const s = board();
    expect(endOfColumn(s, "cardA1", "colB")).toEqual(p("colB", 1));
    expect(positionToAfter(s, "cardA1", p("colB", 1))).toBe("cardB1");
    expect(endOfColumn(s, "cardA1", "colC")).toEqual(p("colC", 0));
  });

  it("its own column: the card is not counted, so the last card is already at the end", () => {
    const s = board();
    expect(endOfColumn(s, "cardA1", "colA")).toEqual(p("colA", 2));
    expect(positionToAfter(s, "cardA1", p("colA", 2))).toBe("cardA3");
    expect(endOfColumn(s, "cardA3", "colA")).toEqual(positionOf(s, "cardA3"));
  });

  it("unknown card or column → null", () => {
    const s = board();
    expect(endOfColumn(s, "cardGone", "colB")).toBeNull();
    expect(endOfColumn(s, "cardA1", "colX")).toBeNull();
  });
});
