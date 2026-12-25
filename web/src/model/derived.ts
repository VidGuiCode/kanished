// Derived board flags (PROTOCOL.md §5 "Derived"), a port of Go internal/events/state.go
// Blocked/Overdue. today is a YYYY-MM-DD string; dates compare as strings.
import { wellFormed } from "./json";
import type { BoardState, Card, Priority } from "./types";
import { isCalendarDate, localToday } from "./dates";
import { columnOf, getOwn } from "./records";
import { blockers, columnDone } from "./dependencies";
import type { CardFilter, CardSort } from "./filter";
import { weekRange } from "./filter";

// isBlocked reports whether the card is blocked: any blockedBy card exists, is not archived and
// is not in a done column. Unknown card → false.
export function isBlocked(state: BoardState, cardId: string): boolean {
  return blockers(state, cardId).some((b) => b.active);
}

// isOverdue reports whether the card is overdue: dueDate < today, not archived, not in a done
// column. Unknown card → false; an invalid today (not a calendar date) → false.
export function isOverdue(state: BoardState, cardId: string, today: string): boolean {
  if (!isCalendarDate(today)) return false;
  const card = getOwn(state.cards, cardId);
  if (!card || card.archived || columnDone(state, card.columnId) || card.dueDate === null) return false;
  return card.dueDate < today;
}

// todayLocal returns today's local calendar date as YYYY-MM-DD.
export const todayLocal = localToday;

// checklistProgress returns how many of the card's checklist items are done and how many there
// are (0/0 when the checklist is empty).
export function checklistProgress(card: Card): { done: number; total: number } {
  const done = card.checklist.reduce((n, it) => (it.done ? n + 1 : n), 0);
  return { done, total: card.checklist.length };
}

// columnCount returns the column's card count (P2-13): column.cards.length — archived cards are
// never in a column's cards — 0 when the column does not exist.
export function columnCount(state: BoardState, columnId: string): number {
  return columnOf(state, columnId)?.cards.length ?? 0;
}

// isColumnFull reports whether the column is at or over its card limit (P2-13). A column without
// a limit is never full.
export function isColumnFull(state: BoardState, columnId: string): boolean {
  const col = columnOf(state, columnId);
  return col !== undefined && col.limit !== null && col.cards.length >= col.limit;
}

// archivedCards lists the ids of the archived cards, newest archive first (P2-13): by the `at` of
// the card's last history entry, ties by id descending. A card without history sorts oldest.
export function archivedCards(state: BoardState): string[] {
  const at = (id: string): number => {
    const h = getOwn(state.cards, id)?.history;
    return h !== undefined && h.length > 0 ? h[h.length - 1]!.at : -1;
  };
  return Object.entries(state.cards)
    .filter(([, c]) => c.archived)
    .map(([id]) => id)
    .sort((a, b) => at(b) - at(a) || (a < b ? 1 : a > b ? -1 : 0));
}

// memberLabel is the plain-words name of a member id for comments, assignees and history: "ai"
// is the agent placeholder, a known member shows its name, an unknown API-token member is "Agent"
// (tok_ prefix, PROTOCOL.md §1), any other unknown id is "Unknown member". An agent whose API
// token was revoked has "(revoked)" after its name (P2-FIX-36): revoked is the session's
// isRevoked; without it no name is marked.
export function memberLabel(state: BoardState, memberId: string, revoked?: RevokedLookup): string {
  if (memberId === "ai") return "Any agent";
  const m = getOwn(state.members, memberId);
  const name = m !== undefined ? m.name : memberId.startsWith("tok_") ? "Agent" : "Unknown member";
  return revoked?.(memberId) === true ? `${name} (revoked)` : name;
}

// RevokedLookup says whether a member id is an agent whose API token was revoked. The board state
// does not know it (no event says so, PROTOCOL.md §9): the session learns it from the room's
// token list.
export type RevokedLookup = (memberId: string) => boolean;

// visibleCards applies the filter bar's filter and sort (P2-14, FR-BOARD-06/FR-BOARD-07) and
// returns, per column id (empty columns included), the visible non-archived card ids in display
// order. Pure: no DOM, no mutation of the input state. today is the board's local date.
// Groups combine with AND; choices inside a group with OR (OQ-04).
export function visibleCards(
  state: BoardState,
  filter: CardFilter,
  sort: CardSort,
  today: string = todayLocal(),
): Record<string, string[]> {
  const week = weekRange(today);
  const terms = wellFormed(filter.text).trim().toLowerCase().split(/\s+/).filter((t) => t !== "");
  const out: Record<string, string[]> = {};
  for (const col of state.columns) {
    const ids = col.cards.filter((id) => {
      const card = getOwn(state.cards, id);
      if (card === undefined || card.archived) return false;
      // Text: every term matches somewhere (title, description, checklist, comments, labels).
      if (terms.length > 0) {
        const haystack = [
          card.title,
          card.description,
          ...card.checklist.map((it) => it.text),
          ...card.comments.map((c) => c.text),
          ...card.labels.map((l) => getOwn(state.labels, l)?.name ?? ""),
        ]
          .join("\n")
          .toLowerCase();
        if (!terms.every((t) => haystack.includes(t))) return false;
      }
      // Assignees: OR; "none" matches cards without assignees.
      if (filter.assignees.length > 0 && !(card.assignees.length > 0 ? card.assignees : ["none"]).some((a) => filter.assignees.includes(a))) return false;
      // Labels: OR.
      if (filter.labels.length > 0 && !card.labels.some((l) => filter.labels.includes(l))) return false;
      // Priorities: OR.
      if (filter.priorities.length > 0 && !filter.priorities.includes(card.priority)) return false;
      // Due date.
      if (filter.due === "overdue" && !isOverdue(state, id, today)) return false;
      if (filter.due === "week") {
        const d = card.dueDate;
        if (d === null || d < week.start || d > week.end) return false;
      }
      if (filter.due === "none" && card.dueDate !== null) return false;
      // Blocked state.
      return filter.blocked === "any" || isBlocked(state, id) === (filter.blocked === "blocked");
    });
    out[col.columnId] = sortCards(state, ids, sort);
  }
  return out;
}

// PRIORITY_ORDER is the order of the priorities in a sorted column and in the filter.
export const PRIORITY_ORDER: readonly Priority[] = ["urgent", "high", "medium", "low", "none"];

// sortCards orders the ids: manual keeps the column order; priority goes urgent → none; due goes
// ascending with cards without a due date last. Ties keep the incoming (column) order — the sort
// is stable (Array.prototype.sort is stable in every engine we run).
function sortCards(state: BoardState, ids: string[], sort: CardSort): string[] {
  if (sort === "manual") return ids;
  const keyed = ids.map((id) => {
    const { priority, dueDate } = state.cards[id] as Card;
    return { id, key: sort === "priority" ? PRIORITY_ORDER.indexOf(priority) : dueDate ?? "no date" }; // after every digit
  });
  return keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((k) => k.id);
}
