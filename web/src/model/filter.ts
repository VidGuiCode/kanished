// The card filter and sort of the filter bar (P2-14, FR-BOARD-06/FR-BOARD-07): everything runs in
// the browser on the decrypted board; the server never sees it. The state lives in memory and in
// sessionStorage per room — never in the URL (the fragment holds the room key, the query string
// reaches the server's logs).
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
  let n = 0;
  if (f.text.trim() !== "") n++;
  if (f.assignees.length > 0) n++;
  if (f.labels.length > 0) n++;
  if (f.priorities.length > 0) n++;
  if (f.due !== "any") n++;
  if (f.blocked !== "any") n++;
  return n;
}

// weekRange returns the Monday and Sunday (inclusive) of the ISO week that contains today
// (OQ-03: past days of the week included, not only today onward).
export function weekRange(today: string): { start: string; end: string } {
  const d = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)));
  const day = d.getDay(); // 0 = Sunday
  const back = day === 0 ? 6 : day - 1; // days since Monday
  const start = addDays(d, -back);
  const end = addDays(start, 6);
  return { start: iso(start), end: iso(end) };
}

function addDays(d: Date, n: number): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  copy.setDate(copy.getDate() + n);
  return copy;
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const SORTS: ReadonlySet<string> = new Set(["manual", "priority", "due"]);
const DUE_FILTERS: ReadonlySet<string> = new Set(["any", "overdue", "week", "none"]);
const BLOCKED_FILTERS: ReadonlySet<string> = new Set(["any", "blocked", "unblocked"]);
const MAX_TEXT = 200;

// loadFilterState reads the room's filter from sessionStorage (per browser tab). Every field is
// validated; anything wrong falls back to that field's default alone. Unknown member and label
// ids stay (they simply match nothing). Defaults on any error.
export function loadFilterState(roomId: string): FilterState {
  const fallback: FilterState = { filter: emptyFilter(), sort: "manual" };
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(`kanished.filter.${roomId}`);
  } catch {
    return fallback;
  }
  if (raw === null) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null) return fallback;
  const p = parsed as Record<string, unknown>;
  const f = emptyFilter();
  const pf = isObject(p.filter) ? p.filter : {};
  if (typeof pf.text === "string" && codePoints(pf.text) <= MAX_TEXT) f.text = pf.text;
  f.assignees = stringArray(pf.assignees, f.assignees);
  f.labels = stringArray(pf.labels, f.labels);
  f.priorities = stringArray(pf.priorities, f.priorities).filter((x): x is Priority => PRIORITIES.has(x));
  if (typeof pf.due === "string" && DUE_FILTERS.has(pf.due)) f.due = pf.due as DueFilter;
  if (typeof pf.blocked === "string" && BLOCKED_FILTERS.has(pf.blocked)) f.blocked = pf.blocked as BlockedFilter;
  let sort: CardSort = "manual";
  if (typeof p.sort === "string" && SORTS.has(p.sort)) sort = p.sort as CardSort;
  return { filter: f, sort };
}

// saveFilterState writes the state; storage errors are swallowed (the filter is a convenience).
export function saveFilterState(roomId: string, s: FilterState): void {
  try {
    sessionStorage.setItem(`kanished.filter.${roomId}`, JSON.stringify(s));
  } catch {
    // storage full or unavailable: keep the filter in memory only
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function stringArray(v: unknown, fallback: string[]): string[] {
  if (!Array.isArray(v)) return fallback;
  if (!v.every((x) => typeof x === "string")) return fallback;
  return [...(v as string[])];
}


