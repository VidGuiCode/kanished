// Board limits apply to new events only. Replaying a room always keeps its full history.
import type { BoardState } from "./types";

export interface BoardLimits {
  maxCardsPerRoom: number;
  maxColumnsPerBoard: number;
}

export type CreateKind = "card" | "column";

// Archived cards still occupy a slot until deleted.
export function cardCount(state: BoardState): number {
  return Object.keys(state.cards).length;
}

// columnCount includes every column, regardless of its WIP limit.
export function columnCount(state: BoardState): number {
  return state.columns.length;
}

// checkCanCreate returns null when allowed, otherwise the plain-words refusal.
export function checkCanCreate(state: BoardState, limits: BoardLimits, kind: CreateKind): string | null {
  if (kind === "card") {
    if (cardCount(state) < limits.maxCardsPerRoom) return null;
    return `This board has reached its limit of ${limits.maxCardsPerRoom} cards (archived cards count too). Delete cards you no longer need to add new ones.`;
  }
  if (columnCount(state) < limits.maxColumnsPerBoard) return null;
  return `This board has reached its limit of ${limits.maxColumnsPerBoard} columns. Delete a column to add a new one.`;
}

// nearLimit shows usage starting at 90%, including rooms already above a lowered limit.
export function nearLimit(state: BoardState, limits: BoardLimits, kind: CreateKind): boolean {
  return kind === "card"
    ? cardCount(state) * 10 >= limits.maxCardsPerRoom * 9
    : columnCount(state) * 10 >= limits.maxColumnsPerBoard * 9;
}
