// The words of the room's timer (PROTOCOL.md §8): how long until an unused room is deleted, and when to warn.
import { countWords } from "../ui/text";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const ALLOWED_DAYS = [7, 30, 90, 180] as const;
export type AllowedDays = (typeof ALLOWED_DAYS)[number];

// daysLeft counts the days left, rounded up; 0 when the time is over.
export function daysLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / DAY_MS));
}

// whenDeleted is "in 23 days", "in 24 hours", "in less than an hour" or "soon".
function whenDeleted(expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return "soon";
  if (left < HOUR_MS) return "in less than an hour";
  // The page knows the server's clock only roughly: a room with 24 hours must not read "2 days" for that.
  return `in ${left < DAY_MS + 60_000 ? countWords(Math.min(24, Math.ceil(left / HOUR_MS)), "hour") : countWords(daysLeft(expiresAt, now), "day")}`;
}

// timerLabel is the line of the header, "Deleted in 23 days if unused".
export function timerLabel(expiresAt: number, now: number): string {
  return `Deleted ${whenDeleted(expiresAt, now)}${expiresAt > now ? " if unused" : ""}`;
}

// shouldWarn says whether fewer than 7 whole days are left.
export function shouldWarn(expiresAt: number, now: number): boolean {
  return daysLeft(expiresAt, now) < 7;
}

// warningText is the sentence of the banner.
export function warningText(expiresAt: number, now: number): string {
  return `This room will be deleted ${whenDeleted(expiresAt, now)} without activity. Export it to keep a copy.`;
}

// daysChoiceLabel names a limit the owner can choose.
export function daysChoiceLabel(days: AllowedDays): string {
  return days === 180 ? "6 months" : `${days} days`;
}
