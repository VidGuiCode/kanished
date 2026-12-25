// The card filter and sort of the filter bar (P2-14, FR-BOARD-06/FR-BOARD-07): everything runs in
// the browser on the decrypted board; the server never sees it. The state lives in memory and in
// sessionStorage per room — never in the URL (the fragment holds the room key, the query string
// reaches the server's logs).
import { addDays, localDate } from "./dates";
import { isObject } from "./json";
import { codePoints } from "./validate";
import { PRIORITIES, type Priority } from "./types";

export type DueFilter = "any" | "overdue" | "week" | "none";
export type BlockedFilter = "any" | "blocked" | "unblocked";
export type CardSort = "manual" | "priority" | "due";

export interface CardFilter {
  text: string;
  assignees: string[]; // member ids, "ai", or "none" (= no assignee)
  labels: string[]; // label ids
  priorities: Priority[];
  due: DueFilter;
  blocked: BlockedFilter;
}

export type FilterState = { filter: CardFilter; sort: CardSort };

// emptyFilter returns the default filter: everything matches.
export function emptyFilter(): CardFilter {
  return { text: "", assignees: [], labels: [], priorities: [], due: "any", blocked: "any" };
}

// isFilterActive reports whether the filter narrows the board at all.
export function isFilterActive(f: CardFilter): boolean {
  return activeFilterCount(f) > 0;
}

// activeFilterCount counts the non-empty groups; text counts as one.
export function activeFilterCount(f: CardFilter): number {
  return [f.text.trim() !== "", f.assignees.length > 0, f.labels.length > 0, f.priorities.length > 0, f.due !== "any", f.blocked !== "any"].filter(Boolean).length;
}

// weekRange returns the Monday and Sunday (inclusive) of the ISO week that contains today
// (OQ-03: past days of the week included, not only today onward).
export function weekRange(today: string): { start: string; end: string } {
  const day = localDate(today).getDay(); // 0 = Sunday
  const back = day === 0 ? 6 : day - 1; // days since Monday
  const start = addDays(today, -back);
  return { start, end: addDays(start, 6) };
}

const SORTS: readonly CardSort[] = ["manual", "priority", "due"];
const DUE_FILTERS: readonly DueFilter[] = ["any", "overdue", "week", "none"];
const BLOCKED_FILTERS: readonly BlockedFilter[] = ["any", "blocked", "unblocked"];
const MAX_TEXT = 200;

// loadFilterState reads the room's filter from sessionStorage (per browser tab). Every field is
// validated; anything wrong falls back to that field's default alone. Unknown member and label
// ids stay (they simply match nothing). Defaults on any error.
export function loadFilterState(roomId: string): FilterState {
  const filter = emptyFilter();
  let saved: unknown;
  try {
    saved = JSON.parse(sessionStorage.getItem(`kanished.filter.${roomId}`) ?? "");
  } catch {
    // nothing saved, or nothing that can be read
  }
  if (!isObject(saved)) return { filter, sort: "manual" };
  const f = isObject(saved.filter) ? saved.filter : {};
  if (typeof f.text === "string" && codePoints(f.text) <= MAX_TEXT) filter.text = f.text;
  filter.assignees = strings(f.assignees);
  filter.labels = strings(f.labels);
  filter.priorities = strings(f.priorities).filter((x): x is Priority => PRIORITIES.has(x));
  filter.due = choice(DUE_FILTERS, f.due);
  filter.blocked = choice(BLOCKED_FILTERS, f.blocked);
  return { filter, sort: choice(SORTS, saved.sort) };
}

// saveFilterState writes the state; storage errors are swallowed (the filter is a convenience).
export function saveFilterState(roomId: string, s: FilterState): void {
  try {
    sessionStorage.setItem(`kanished.filter.${roomId}`, JSON.stringify(s));
  } catch {
    // storage full or unavailable: keep the filter in memory only
  }
}

// strings returns v when it is a list of texts, else an empty one.
function strings(v: unknown): string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : [];
}

// choice returns v when it is one of the choices, else the first of them, which is the default.
function choice<T>(choices: readonly T[], v: unknown): T {
  return choices.find((c) => c === v) ?? (choices[0] as T);
}
