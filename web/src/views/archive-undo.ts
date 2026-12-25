// Archive with "Card archived" and Undo (P2-FIX-34). Archive takes a card off the board at once and asks
// nothing, because it can be undone; the toast says so and is the way back. It shows after the person's
// own archive only (the tile menu and the card panel), never for a change that arrives from someone else.
import { newId } from "../crypto/secrets";
import { columnOf } from "../model/records";
import { T_CARD_ARCHIVED, T_CARD_MOVED } from "../model/types";
import type { RoomSession } from "../room/session";
import { announce } from "../ui/announce";
import { focusKeySelector } from "../ui/focus-keep";
import { finishBoardMotion } from "../ui/motion";
import { showToast } from "../ui/toast";
import { restoreCard } from "./archived";

// archiveCard archives a card with save, the caller's way to send a change; done runs before the toast,
// and nothing more happens when save says that the change was refused. Undo restores the card the way the
// Archived panel does (same column, with the question about a full column) and puts it back under the card
// it was under, as long as that one is in the column (P3-FIX-13). A refusal is shown in a toast of its own,
// and the focus goes to the card's tile when it is back.
export async function archiveCard(
  session: RoomSession,
  cardId: string,
  save: (type: string, data: Record<string, unknown>, eventId: string) => Promise<boolean>,
  done?: () => void,
): Promise<void> {
  const columnId = session.state.cards[cardId]?.columnId;
  const cardsNow = (): string[] => columnOf(session.state, columnId)?.cards ?? [];
  const before = cardsNow();
  const above = before[before.indexOf(cardId) - 1]; // none for the first card
  if (!(await save(T_CARD_ARCHIVED, { cardId }, newId(16)))) return;
  done?.();
  showToast({
    text: "Card archived",
    action: {
      label: "Undo",
      onSelect: () => {
        void restoreCard(session, cardId, async (message) => {
          if (message !== "") {
            showToast({ text: message, alert: true });
            return;
          }
          announce("Card restored.");
          // It came back as the last one of its column.
          const cards = cardsNow();
          if (cards.at(-2) !== above && (above === undefined || cards.includes(above))) {
            await session.send(T_CARD_MOVED, { cardId, columnId, after: above ?? null });
          }
          // The Undo button is gone with its toast: the restored tile takes the focus, or the board. Only now, and
          // not on its way there: the focus scrolls a long column to where the tile is drawn.
          finishBoardMotion();
          const tile = document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`));
          (tile ?? document.querySelector<HTMLElement>("main.board"))?.focus();
        });
      },
    },
  });
}
