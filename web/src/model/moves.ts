// Keyboard move targets (P2-16, FR-BOARD-05): where Space-and-arrow card moves land, computed
// from the board state only. The index of a MovePosition counts the target column's cards WITHOUT
// the moving card (the same convention as model/order.ts afterForIndex).
import type { BoardState } from "./types";
import { afterForIndex } from "./order";
import { getOwn } from "./records";

export type MoveDirection = "up" | "down" | "left" | "right";

export interface MovePosition {
  columnId: string;
  index: number; // in the target column without the moving card
}

// cardsWithout returns the column's card list without the moving card — the column's own order
// (manual order is a precondition of the keyboard move); the same list the reducer's card.moved
// inserts into.
function cardsWithout(state: BoardState, columnId: string, cardId: string): string[] {
  const col = state.columns.find((c) => c.columnId === columnId);
  if (col === undefined) return [];
  return col.cards.filter((id) => id !== cardId);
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
  if (colIndex < 0) return null;
  if (getOwn(state.cards, cardId) === undefined) return null;
  const own = cardsWithout(state, from.columnId, cardId);
  switch (dir) {
    case "up":
      return from.index > 0 ? { columnId: from.columnId, index: from.index - 1 } : null;
    case "down":
      return from.index < own.length ? { columnId: from.columnId, index: from.index + 1 } : null;
    case "left": {
      const target = state.columns[colIndex - 1];
      if (target === undefined) return null;
      const len = cardsWithout(state, target.columnId, cardId).length;
      return { columnId: target.columnId, index: Math.min(from.index, len) };
    }
    case "right": {
      const target = state.columns[colIndex + 1];
      if (target === undefined) return null;
      const len = cardsWithout(state, target.columnId, cardId).length;
      return { columnId: target.columnId, index: Math.min(from.index, len) };
    }
  }
}

// positionToAfter returns the `after` value of a card.moved event that puts cardId at pos, via
// afterForIndex on the target column's cards (the card's own old place not counted).
export function positionToAfter(state: BoardState, cardId: string, pos: MovePosition): string | null {
  const rest = cardsWithout(state, pos.columnId, cardId);
  return afterForIndex(rest, cardId, pos.index);
}

// endOfColumn returns the position after the column's last card (the card itself not counted), or
// null for an unknown column or card. A card dropped on a phone column tab goes here (P2-FIX-19).
export function endOfColumn(state: BoardState, cardId: string, columnId: string): MovePosition | null {
  if (getOwn(state.cards, cardId) === undefined) return null;
  if (!state.columns.some((c) => c.columnId === columnId)) return null;
  return { columnId, index: cardsWithout(state, columnId, cardId).length };
}

// positionOf returns where a card currently is: its index in its column without itself. The
// keyboard pick-up starts from here, and "the position is unchanged" is decided against it.
export function positionOf(state: BoardState, cardId: string): MovePosition | null {
  const card = getOwn(state.cards, cardId);
  if (card === undefined) return null;
  const col = state.columns.find((c) => c.columnId === card.columnId);
  if (col === undefined) return null;
  const at = col.cards.indexOf(cardId);
  if (at < 0) return null;
  const before = col.cards.slice(0, at);
  return { columnId: col.columnId, index: before.filter((id) => id !== cardId).length };
}
