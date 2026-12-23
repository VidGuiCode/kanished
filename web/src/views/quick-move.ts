// Move a card to the end of another column in one step (P2-FIX-50): the column button of the card
// panel and the "Move to" rows of a card's menu on a phone. A position inside a column is chosen in
// the "Move to…" dialog (move-dialog.ts) or by dragging.
import { announce } from "../ui/announce";
import type { MenuItem } from "../ui/menu";
import { showToast } from "../ui/toast";
import { T_CARD_MOVED } from "../model/types";
import type { RoomSession } from "../room/session";
import { confirmColumnLimit } from "./column-limit";
import { sayMoved, saysOtherColumn } from "./move-dialog";

// columnChoices lists the columns as menu items, with the card's own one ticked.
export function columnChoices(session: RoomSession, cardId: string): MenuItem[] {
  const here = session.state.cards[cardId]?.columnId;
  return session.state.columns.map((col) => ({
    label: col.title,
    checked: col.columnId === here,
    radio: true,
    onSelect: () => {
      // The menu can have been open for long. A column that got another name meanwhile is not the
      // place the person chose.
      if (!saysOtherColumn(session, col.columnId, col.title)) void moveToColumn(session, cardId, col.columnId);
    },
  }));
}

// moveToColumn puts the card at the end of the column. A full column asks first (FR-BOARD-08). It
// reads the board again after the question: someone else may have changed it meanwhile, and a column
// with another name is not the one the question was about.
export async function moveToColumn(session: RoomSession, cardId: string, columnId: string): Promise<void> {
  if (session.state.cards[cardId]?.columnId === columnId) return;
  const title = session.state.columns.find((c) => c.columnId === columnId)?.title ?? "";
  if (!(await confirmColumnLimit(session.state, columnId, cardId))) {
    announce("Move cancelled.");
    return;
  }
  const card = session.state.cards[cardId];
  if (saysOtherColumn(session, columnId, title)) return;
  if (card === undefined || card.archived) {
    showToast({ text: "This card is no longer on the board.", alert: true });
    return;
  }
  const rest = (session.state.columns.find((c) => c.columnId === columnId)?.cards ?? []).filter((id) => id !== cardId);
  const res = await session.send(T_CARD_MOVED, { cardId, columnId, after: rest[rest.length - 1] ?? null });
  if (res.ok) sayMoved(session, cardId, columnId, true);
  else showToast({ text: res.message, alert: true });
}
