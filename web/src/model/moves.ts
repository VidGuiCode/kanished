// Keyboard move targets (P2-16, FR-BOARD-05): where Space-and-arrow card moves land, computed
// from the board state only. The index of a MovePosition counts the target column's cards WITHOUT
// the moving card (the same convention as model/order.ts afterForIndex).
import type { BoardState } from "./types";
import { afterForIndex } from "./order";
import { columnOf, getOwn } from "./records";

export type MoveDirection = "up" | "down" | "left" | "right";

export interface MovePosition {
  columnId: string;
  index: number; // in the target column without the moving card
}

// cardsWithout returns the column's card list without the moving card — the column's own order
// (manual order is a precondition of the keyboard move); the same list the reducer's card.moved
// inserts into.
export function cardsWithout(state: BoardState, columnId: string, cardId: string): string[] {
  return columnOf(state, columnId)?.cards.filter((id) => id !== cardId) ?? [];
}

// samePlace says whether two positions are one place.
export function samePlace(a: MovePosition, b: MovePosition): boolean {
  return a.columnId === b.columnId && a.index === b.index;
}

// keyboardMoveTarget returns the position one arrow step from `from` takes the card to, or null
// at the edges and for unknown cards or columns. up/down stay in the column; left/right go to the
// neighbouring column with the index clamped to its length.
export function keyboardMoveTarget(
  state: BoardState,
  from: MovePosition,
  cardId: string,
  dir: MoveDirection,
): MovePosition | null {
  const colIndex = state.columns.findIndex((c) => c.columnId === from.columnId);
  if (colIndex < 0 || getOwn(state.cards, cardId) === undefined) return null;
  const step = dir === "up" || dir === "left" ? -1 : 1;
  if (dir === "up" || dir === "down") {
    const index = from.index + step;
    return index >= 0 && index <= cardsWithout(state, from.columnId, cardId).length ? { columnId: from.columnId, index } : null;
  }
  const end = endOfColumn(state, cardId, state.columns[colIndex + step]?.columnId ?? "");
  return end && { ...end, index: Math.min(from.index, end.index) };
}

// positionToAfter returns the `after` value of a card.moved event that puts cardId at pos, via
// afterForIndex on the target column's cards (the card's own old place not counted).
export function positionToAfter(state: BoardState, cardId: string, pos: MovePosition): string | null {
  return afterForIndex(columnOf(state, pos.columnId)?.cards ?? [], cardId, pos.index);
}

// endOfColumn returns the position after the column's last card (the card itself not counted), or
// null for an unknown column or card. A card dropped on a phone column tab goes here (P2-FIX-19).
export function endOfColumn(state: BoardState, cardId: string, columnId: string): MovePosition | null {
  if (getOwn(state.cards, cardId) === undefined || columnOf(state, columnId) === undefined) return null;
  return { columnId, index: cardsWithout(state, columnId, cardId).length };
}

// positionOf returns where a card currently is: its index in its column, null for a card that is on no
// board place (deleted, archived). The keyboard pick-up starts from here, and "the position is unchanged"
// is decided against it.
export function positionOf(state: BoardState, cardId: string): MovePosition | null {
  const columnId = getOwn(state.cards, cardId)?.columnId ?? "";
  const index = columnOf(state, columnId)?.cards.indexOf(cardId) ?? -1;
  return index < 0 ? null : { columnId, index };
}
