import { describe, expect, it } from "vitest";
import { formatDueDate, isCalendarDate, localToday } from "./dates";

describe("isCalendarDate", () => {
  // The same table as Go TestIsCalendarDate (P2-10, PROTOCOL.md §1).
  it("accepts real calendar dates and refuses everything else", () => {
    for (const d of ["2024-02-29", "2000-02-29", "2026-12-31", "0001-01-01"]) {
      expect(isCalendarDate(d)).toBe(true);
    }
    for (const d of ["2023-02-29", "1900-02-29", "2026-04-31", "0000-01-01", "2026-1-01",
      "2026-01-01T00:00", " 2026-01-01", "", "2026-13-01", "2026-00-10", 20260101]) {
      expect(isCalendarDate(d)).toBe(false);
    }
  });
});

describe("localToday", () => {
  it("formats the local calendar date zero-padded", () => {
    expect(localToday(new Date(2026, 10, 5, 23, 59))).toBe("2026-11-05");
    expect(localToday(new Date(2026, 0, 31, 0, 1))).toBe("2026-01-31");
    expect(localToday(new Date(2026, 11, 31, 12))).toBe("2026-12-31");
  });
});

describe("formatDueDate", () => {
  const today = "2026-12-31";
  it("today, tomorrow, yesterday", () => {
    // Lower case (P2-FIX-35): the words always follow other words ("Due today").
    expect(formatDueDate("2026-12-31", today)).toBe("today");
    expect(formatDueDate("2027-01-01", today)).toBe("tomorrow"); // across the year end
    expect(formatDueDate("2026-12-30", today)).toBe("yesterday");
  });

  it("same year shows day and month; other years add the year", () => {
    expect(formatDueDate("2026-03-09", "2026-12-31")).toBe("9 Mar");
    expect(formatDueDate("2027-01-02", "2026-12-31")).toBe("2 Jan 2027");
    expect(formatDueDate("2025-11-01", "2026-12-31")).toBe("1 Nov 2025");
  });
});
