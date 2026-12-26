import { describe, expect, it } from "vitest";
import { DAY_MS, daysChoiceLabel, daysLeft, HOUR_MS, shouldWarn, timerLabel, warningText } from "./timer";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe("the room's timer in words (P4-02)", () => {
  it.each([
    [30 * DAY_MS, 30],
    [29 * DAY_MS + 23 * HOUR_MS, 30],
    [6 * DAY_MS + 1, 7],
    [6 * DAY_MS, 6],
    [0, 0],
    [-5 * DAY_MS, 0],
  ])("daysLeft: %d ms left are %d days", (left, days) => {
    expect(daysLeft(NOW + left, NOW)).toBe(days);
  });

  it.each([
    [30 * DAY_MS, "Deleted in 30 days if unused"],
    [DAY_MS + MIN, "Deleted in 2 days if unused"],
    [DAY_MS + 700, "Deleted in 24 hours if unused"], // a new room, and the answer of the server took a moment
    [DAY_MS, "Deleted in 24 hours if unused"],
    [DAY_MS - 1, "Deleted in 24 hours if unused"],
    [5 * HOUR_MS, "Deleted in 5 hours if unused"],
    [HOUR_MS, "Deleted in 1 hour if unused"],
    [59 * MIN, "Deleted in less than an hour if unused"],
    [0, "Deleted soon"],
    [-1, "Deleted soon"],
  ])("timerLabel: %d ms left read “%s”", (left, words) => {
    expect(timerLabel(NOW + left, NOW)).toBe(words);
  });

  it.each([
    [7 * DAY_MS, false],
    [6 * DAY_MS + 1, false],
    [6 * DAY_MS, true],
    [-1, true],
  ])("shouldWarn: %d ms left → %s", (left, warn) => {
    expect(shouldWarn(NOW + left, NOW)).toBe(warn);
  });

  it.each([
    [5 * DAY_MS, "in 5 days"],
    [DAY_MS, "in 24 hours"],
    [2 * HOUR_MS, "in 2 hours"],
    [MIN, "in less than an hour"],
    [0, "soon"],
  ])("warningText: %d ms left say “%s”", (left, when) => {
    expect(warningText(NOW + left, NOW)).toBe(`This room will be deleted ${when} without activity. Export it to keep a copy.`);
  });

  it("daysChoiceLabel names the longest limit in months", () => {
    expect(([7, 30, 90, 180] as const).map(daysChoiceLabel)).toEqual(["7 days", "30 days", "90 days", "6 months"]);
  });
});
