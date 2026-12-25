// Calendar date helpers (P2-10, PROTOCOL.md §1 "Date"): dates are YYYY-MM-DD strings with no
// time zone. They compare as plain strings. Pure — no locale APIs.

// isCalendarDate reports whether v is a calendar date string: exactly YYYY-MM-DD, a real day of
// its month (Gregorian leap years), and a year from 0001 to 9999. Year 0000 is refused — the same
// rule as Go IsCalendarDate.
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = partsOf(v);
  // Day 0 of the next month is the last day of this one. The calendar repeats every 400 years, and
  // Date reads the years 0 to 99 as 1900 to 1999.
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(2000 + (y % 400), m, 0)).getUTCDate();
}

// partsOf takes year, month and day out of a date.
function partsOf(date: string): [y: number, m: number, d: number] {
  return date.split("-").map(Number) as [number, number, number];
}

// localToday returns the local calendar date of d (default now), zero-padded.
export function localToday(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

// formatDueDate renders a due date for the tile and the panel: "today", "tomorrow", "yesterday",
// else "3 Dec", and "3 Dec 2027" when the year differs from today's. The words are lower case:
// every place puts them after other words ("Due today", "Overdue (due yesterday)"), P2-FIX-35.
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDueDate(date: string, today: string): string {
  if (date === today) return "today";
  if (date === addDays(today, 1)) return "tomorrow";
  if (date === addDays(today, -1)) return "yesterday";
  const [y, m, d] = partsOf(date);
  const base = `${d} ${MONTHS[m - 1] ?? ""}`;
  return y === partsOf(today)[0] ? base : `${base} ${y}`;
}

// localDate is the start of a YYYY-MM-DD day in local time.
export function localDate(date: string): Date {
  const [y, m, d] = partsOf(date);
  return new Date(y, m - 1, d);
}

// addDays returns the calendar date n days from a YYYY-MM-DD string (n may be negative). Days in
// Date are safe here: only the local date parts cross over, and the result is formatted back the
// same way localToday does.
export function addDays(date: string, n: number): string {
  const d = localDate(date);
  d.setDate(d.getDate() + n);
  return localToday(d);
}
