// The column card limit (P2-13, FR-BOARD-08): one confirm before crossing a column's limit and
// one prompt to set or remove the limit. The reducer never refuses a card event because of the
// limit — the check lives here, at the UI, so the user can confirm going over.
import { confirmDialog, promptDialog } from "../ui/dialog";
import { columnCount } from "../model/derived";
import { T_COLUMN_UPDATED } from "../model/types";
import type { BoardState } from "../model/types";
import type { RoomSession } from "../room/session";

// confirmColumnLimit resolves true when the add or move may go ahead. movingCardId: the card that
// is moved; the question then says "Move", not "Add" (P2-FIX-22). A card that is already in this
// column never asks: a reorder adds no card, also in a column that is over its limit.
export async function confirmColumnLimit(state: BoardState, columnId: string, movingCardId?: string): Promise<boolean> {
  const col = state.columns.find((c) => c.columnId === columnId);
  if (col === undefined || col.limit === null) return true;
  if (movingCardId !== undefined && col.cards.includes(movingCardId)) return true;
  const count = columnCount(state, columnId);
  if (count < col.limit) return true;
  const verb = movingCardId === undefined ? "Add" : "Move";
  return confirmDialog({
    title: "Column is full",
    message: `“${col.title}” already has ${count} of ${col.limit} cards. ${verb} this card anyway?`,
    confirmLabel: `${verb} anyway`,
  });
}

// promptColumnLimit asks for the column's card limit (1–999, empty for none) and sends
// column.updated when it changed. Nothing is sent when the dialog is cancelled or unchanged.
export async function promptColumnLimit(session: RoomSession, columnId: string): Promise<void> {
  const col = session.state.columns.find((c) => c.columnId === columnId);
  if (col === undefined) return;
  const value = await promptDialog({
    title: `Card limit for “${col.title}”`,
    label: "Maximum number of cards (1–999). Leave empty for no limit.",
    initial: col.limit === null ? "" : String(col.limit),
    maxCodePoints: 4, // "1000" reaches the range check, which has the clearer message
    confirmLabel: "Save",
    allowEmpty: true,
    validate: (v) =>
      v === "" || (/^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= 999)
        ? null
        : "Enter a whole number from 1 to 999, or leave it empty.",
  });
  if (value === null) return;
  const limit = value === "" ? null : Number(value);
  if (limit === col.limit) return;
  await session.send(T_COLUMN_UPDATED, { columnId, limit });
}
