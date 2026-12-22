import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatRelative, isoDateTime } from "./time";

const NOW = new Date(2026, 10, 27, 14, 5).getTime(); // 27 Nov 2026, 14:05 local

describe("ui/time", () => {
  it("formatRelative: just now, minutes, hours, days, then date", () => {
    expect(formatRelative(NOW, NOW)).toBe("just now"); // 0 s
    expect(formatRelative(NOW - 5_000, NOW)).toBe("just now"); // −5 s
    expect(formatRelative(NOW - 59_000, NOW)).toBe("just now"); // 59 s
    expect(formatRelative(NOW - 60_000, NOW)).toBe("1 min ago"); // 60 s
    expect(formatRelative(NOW - 59 * 60_000, NOW)).toBe("59 min ago");
    expect(formatRelative(NOW - 60 * 60_000, NOW)).toBe("1 h ago");
    expect(formatRelative(NOW - 23 * 60 * 60_000, NOW)).toBe("23 h ago");
    expect(formatRelative(NOW - 24 * 60 * 60_000, NOW)).toBe("1 d ago");
    expect(formatRelative(NOW - 6 * 24 * 60 * 60_000, NOW)).toBe("6 d ago");
    expect(formatRelative(NOW - 7 * 24 * 60 * 60_000, NOW)).toBe(formatDate(NOW - 7 * 24 * 60 * 60_000));
    // Future times read as "just now" too.
    expect(formatRelative(NOW + 60_000, NOW)).toBe("just now");
  });

  it("formatDate and formatDateTime of 27 Nov 2026 14:05 local", () => {
    expect(formatDate(NOW)).toBe("27 Nov 2026");
    expect(formatDateTime(NOW)).toBe("27 Nov 2026, 14:05");
  });

  it("a time no Date can hold gives words, never a throw", () => {
    expect(isoDateTime(8.64e15)).toBe("+275760-09-13T00:00:00.000Z");
    expect(isoDateTime(8.64e15 + 1)).toBe("");
    expect(formatDate(9e15)).toBe("unknown date");
    expect(formatDateTime(9e15)).toBe("unknown date");
    expect(formatRelative(9e15, NOW)).toBe("just now");
  });

  it("single-digit minutes and hours are zero-padded in formatDateTime", () => {
    const t = new Date(2026, 0, 5, 9, 7).getTime(); // 5 Jan 2026, 09:07
    expect(formatDateTime(t)).toBe("5 Jan 2026, 09:07");
    expect(formatDate(t)).toBe("5 Jan 2026");
  });
});
