// P3-FIX-11: the colour of a column belongs to the column.
import { describe, expect, it } from "vitest";
import { newColumnId, paperOf } from "./paper";

// "A" is 65, so A, B, C and D stand for the papers 1, 2, 3 and 0, and E for 1 again.
const papers = (letters: string): number[] => Array.from(letters, (letter) => paperOf(letter.repeat(11)));

describe("paperOf", () => {
  it("comes from the id of the column alone, one of four", () => {
    expect(papers("ABCDE")).toEqual([1, 2, 3, 0, 1]);
  });
});

describe("newColumnId", () => {
  it("makes ids of the wanted papers", () => {
    const ids = [0, 1, 2, 3].map((paper) => newColumnId((p) => p === paper));
    expect(ids.map(paperOf)).toEqual([0, 1, 2, 3]);
    expect(ids.map((id) => id.length)).toEqual([11, 11, 11, 11]);
  });
});
