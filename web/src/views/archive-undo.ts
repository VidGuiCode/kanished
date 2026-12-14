// "Card archived" with Undo (P2-FIX-34). Archive takes a card off the board at once and asks
// nothing, because it can be undone; this line says so and is the way back. It shows after the
// person's own archive only (the tile menu and the card panel), never for a change that arrives
// from someone else.
import { announce } from "../ui/announce";
import { focusKeySelector } from "../ui/focus-keep";
import { showToast } from "../ui/toast";
import type { RoomSession } from "../room/session";
import { restoreCard } from "./archived";

// offerArchiveUndo shows the toast for the card that was just archived. Undo restores the card the
// way the Archived panel does (same column, with the question about a full column); a refusal is
// shown in a toast of its own, and the focus goes to the card's tile when it is back.
export function offerArchiveUndo(session: RoomSession, cardId: string): void {
  showToast({
    text: "Card archived",
    action: {
      label: "Undo",
      onSelect: () => {
        void restoreCard(session, cardId, (message) => {
          if (message !== "") {
            showToast({ text: message, alert: true });
            return;
          }
          announce("Card restored.");
          // The Undo button is gone with its toast: the restored tile takes the focus, or the board.
          const tile = document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`));
          (tile ?? document.querySelector<HTMLElement>("main.board"))?.focus();
        });
      },
    },
  });
}
