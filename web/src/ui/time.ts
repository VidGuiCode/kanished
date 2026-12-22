// Pure time formatting for the UI (P2-03 "Rooms on this device"). No locale APIs: month names come
// from a fixed array and minutes are zero-padded by hand, so the output is identical in every
// browser locale (and testable without ICU).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// formatRelative renders ms relative to now: "just now" under a minute (also for future times),
// "N min ago" under an hour, "N h ago" under a day, "N d ago" under 7 days, then formatDate.
export function formatRelative(ms: number, now: number): string {
  const d = now - ms;
  if (d < 60_000) return "just now";
  if (d < 60 * 60_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 24 * 60 * 60_000) return `${Math.floor(d / (60 * 60_000))} h ago`;
  if (d < 7 * 24 * 60 * 60_000) return `${Math.floor(d / (24 * 60 * 60_000))} d ago`;
  return formatDate(ms);
}

// isoDateTime renders ms for the datetime attribute of a <time>, or "" when no Date holds it:
// toISOString throws there, and one bad time must not stop a whole panel.
export function isoDateTime(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

// formatDate renders the local date as "27 Nov 2026", or "unknown date" when no Date holds ms.
export function formatDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "unknown date";
  return `${d.getDate()} ${MONTHS[d.getMonth() ?? 0] ?? ""} ${d.getFullYear()}`;
}

// formatDateTime renders the local date and time as "27 Nov 2026, 14:05" (24 h, zero-padded minutes).
export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "unknown date";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${formatDate(ms)}, ${hh}:${mm}`;
}
