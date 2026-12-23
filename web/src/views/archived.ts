// The Archived side panel (P2-13, FR-CARD-12): every archived card with its column, a search
// field, and Restore / Delete on editable sessions. The panel follows the board live.
import { confirmDialog } from "../ui/dialog";
import { h } from "../ui/dom";
import { isPhoneLayout } from "../ui/media";
import { renderSidePanel } from "../ui/side-panel";
import { closeToast } from "../ui/toast";
import { archivedCards } from "../model/derived";
import { wellFormed } from "../model/json";
import { T_CARD_DELETED, T_CARD_RESTORED } from "../model/types";
import { canEdit } from "../room/session";
import type { RoomSession } from "../room/session";
import { giveUpDrafts } from "./card/drafts";
import { confirmRestore } from "./column-limit";

export type ArchivedPanelOpts = {
  openCard: (cardId: string) => void;
  onClose: () => void;
};

// renderArchivedPanel opens the live Archived panel. openCard opens a card's panel; onClose
// returns the focus to the header button. The frame is ui/side-panel.ts; this file builds only the
// search field and the rows.
export function renderArchivedPanel(session: RoomSession, o: ArchivedPanelOpts): HTMLElement {
  let filterText = "";
  // "Card archived" with Undo would lie over the list that shows the card (P2-FIX-54).
  closeToast();
  const sp = renderSidePanel({
    name: "archived",
    label: "Archived cards",
    title: "Archived cards",
    session,
    body: ({ refresh, error }) => {
      const search = h("input", {
        type: "search",
        class: "archived-search",
        "aria-label": "Find archived cards",
        placeholder: "Find archived cards",
        "data-focus-key": "archived:search",
      });
      search.value = filterText;
      search.addEventListener("input", () => {
        filterText = search.value;
        refresh();
      });

      const needle = wellFormed(filterText).trim().toLowerCase();
      const ids = archivedCards(session.state).filter((id) => {
        if (needle === "") return true;
        return session.state.cards[id]?.title.toLowerCase().includes(needle) === true;
      });

      const list = h("ul", { class: "archived-list" });
      const editable = canEdit(session);
      for (const id of ids) {
        list.append(renderRow(session, id, editable, o, error));
      }
      if (archivedCards(session.state).length === 0) {
        list.append(h("li", { class: "hint" }, "No archived cards."));
      } else if (ids.length === 0) {
        list.append(h("li", { class: "hint" }, "No archived cards match."));
      }
      return [search, list];
    },
    // With cards in the list a person types what they look for at once. Not on a phone, where the
    // focus opens the keyboard over the list (P2-FIX-54).
    initialFocus: (panel) =>
      !isPhoneLayout() && archivedCards(session.state).length > 0 ? panel.querySelector<HTMLElement>(".archived-search") : null,
    onClose: o.onClose,
  });
  return sp.panel;
}

// renderRow renders one archived card: the title (a button that opens the card), where it was,
// and Restore / Delete on editable sessions.
function renderRow(
  session: RoomSession,
  cardId: string,
  editable: boolean,
  o: ArchivedPanelOpts,
  report: (message: string) => void,
): HTMLElement {
  const card = session.state.cards[cardId];
  const li = h("li", { class: "archived-row" });
  if (card === undefined) return li;
  const title = h("button", { type: "button", class: "archived-card", "data-focus-key": `archived:card:${cardId}` }, card.title);
  title.addEventListener("click", () => o.openCard(cardId));
  const col = session.state.columns.find((c) => c.columnId === card.columnId);
  li.append(title);
  li.append(
    h("span", { class: "archived-column" }, col !== undefined ? `was in “${col.title}”` : "was in a deleted column"),
  );

  if (editable) {
    // Restore puts something back, so it is a secondary button; Delete removes the card for good,
    // so it has the danger style, like "Delete card" in the card panel (P2-FIX-28).
    const restore = h("button", { type: "button", class: "archived-restore secondary-button compact-button", "data-focus-key": `archived:restore:${cardId}` }, "Restore");
    restore.addEventListener("click", () => {
      void restoreCard(session, cardId, report);
    });
    const del = h("button", {
      type: "button",
      class: "archived-delete danger-button compact-button",
      "aria-label": `Delete ${card.title} for good`,
      "data-focus-key": `archived:delete:${cardId}`,
    }, "Delete");
    del.addEventListener("click", () => {
      void confirmDialog({
        title: "Delete card?",
        message: `Delete “${card.title}” for good? This cannot be undone.`,
        confirmLabel: "Delete",
        danger: true,
      }).then((ok) => {
        if (!ok) return;
        giveUpDrafts(session, cardId, true);
        void session.send(T_CARD_DELETED, { cardId }).then((res) => {
          if (!res.ok) giveUpDrafts(session, cardId, false);
          report(res.ok ? "" : res.message);
        });
      });
    });
    // One group, so a narrow row wraps the two together and never leaves Delete alone.
    li.append(h("span", { class: "archived-actions" }, restore, del));
  }
  return li;
}

// restoreCard sends card.restored after the target column's limit was confirmed (P2-13): the
// card's own column, or the first column when it no longer exists — the reducer's rule.
// report gets "" after a restore that was accepted and the refusal message otherwise; a question
// that was answered with Cancel reports nothing. Undo after an archive uses it too (P2-FIX-34).
export async function restoreCard(session: RoomSession, cardId: string, report: (message: string) => void): Promise<void> {
  const card = session.state.cards[cardId];
  if (card === undefined || !card.archived) return;
  if (!(await confirmRestore(session, card.columnId))) return;
  const res = await session.send(T_CARD_RESTORED, { cardId });
  report(res.ok ? "" : res.message);
}
