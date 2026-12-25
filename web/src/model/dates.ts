// Calendar date helpers (P2-10, PROTOCOL.md §1 "Date"): dates are YYYY-MM-DD strings with no
// time zone. They compare as plain strings. Pure — no locale APIs.

// isCalendarDate reports whether v is a calendar date string: exactly YYYY-MM-DD, a real day of
// its month (Gregorian leap years), and a year from 0001 to 9999. Year 0000 is refused — the same
// rule as Go IsCalendarDate.
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const y = Number(v.slice(0, 4));
  const m = Number(v.slice(5, 7));
  const d = Number(v.slice(8, 10));
  if (y < 1 || m < 1 || m > 12) return false;
  // Days per month; February gets its leap day back below.
  const max = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 0;
  if (d < 1 || d > max && !(m === 2 && d === 29 && isLeap(y))) return false;
  return true;
}

// isLeap reports whether the Gregorian year y is a leap year: divisible by 4, except centuries
// not divisible by 400.
function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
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
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  const base = `${d} ${MONTHS[m - 1] ?? ""}`;
  return y === Number(today.slice(0, 4)) ? base : `${base} ${y}`;
}

// localDate is the start of a YYYY-MM-DD day in local time.
export function localDate(date: string): Date {
  return new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
}

// addDays returns the calendar date n days from a YYYY-MM-DD string (n may be negative). Days in
// Date are safe here: only the local date parts cross over, and the result is formatted back the
// same way localToday does.
export function addDays(date: string, n: number): string {
  const d = localDate(date);
  d.setDate(d.getDate() + n);
  return localToday(d);
}
