// The room activity panel (P2-15, FR-SYNC-05): every change of the room, newest first — an owner
// feature; the header button exists only for the owner role. Built from the board state's
// audit log and the session's event details (P2-FIX-25). Non-modal; Escape or the close button
// closes it and returns the focus to the opener.
// Live: new entries appear at the top on every state event, keeping the page depth the user has
// opened and without moving the focus.
import { h, textButton } from "../ui/dom";
import { renderSidePanel } from "../ui/side-panel";
import { quotedCardTitle, roomActivity } from "../model/activity";
import { renderWhen } from "./card/history";
import type { ActivityLine } from "../model/activity";
import type { RoomSession } from "../room/session";

const PAGE = 50;

export type ActivityPanelOpts = {
  openCard: (cardId: string) => void;
  onClose: () => void;
  now: () => number;
};

// renderActivityPanel opens the live Activity panel. openCard opens a card's panel; onClose
// returns the focus to the header button; now is the clock of the relative times. The frame is
// ui/side-panel.ts; this file builds only the list and the Show more button.
export function renderActivityPanel(session: RoomSession, o: ActivityPanelOpts): HTMLElement {
  void session.checkTokens(); // the lines say which agents were revoked (P2-FIX-36)
  let shown = PAGE; // the page depth the user has opened
  const sp = renderSidePanel({
    name: "activity",
    label: "Activity",
    title: "Activity",
    session,
    body: ({ refresh }) => {
      const lines = roomActivity(session.state, 0, shown, (seq) => session.entryDetail(seq), session.isRevoked);
      const list = h("ul", "activity-list");
      for (const line of lines) list.append(renderLine(session, line, o));
      if (session.state.audit.length === 0) {
        list.append(h("li", "hint", "No activity yet."));
      }

      const more = h("div", "activity-more-row");
      if (shown < session.state.audit.length) {
        const btn = textButton("Show more", "activity-more muted-button", () => {
          shown += PAGE;
          refresh();
        }, "activity:more");
        more.append(btn);
      }
      const note = h("p", "activity-note", "Only the last 2,000 changes of the room are kept.");
      return [list, more, note];
    },
    onClose: o.onClose,
  });
  return sp.panel;
}

// renderLine is one activity line: the actor in strong, the phrase, the relative time (title = the
// absolute one) and the via note. The quoted title of the card in the phrase is a button while the card
// exists (ActivityLine.cardId is null otherwise).
function renderLine(session: RoomSession, line: ActivityLine, o: ActivityPanelOpts): HTMLElement {
  const { cardId, cardAt: at, text } = line;
  const title = cardId === null ? undefined : session.state.cards[cardId]?.title;
  const quoted = title === undefined ? "" : quotedCardTitle(title);
  // The line says where its card stands (cardAt): a checklist item or a label with the same text
  // as the card's title, earlier in the line, is not the card (P2-FIX-36).
  const words =
    cardId === null || quoted === "" || at < 0 || !text.startsWith(quoted, at)
      ? [text]
      : [text.slice(0, at), textButton(quoted, "activity-card", () => o.openCard(cardId), undefined, `Open ${quoted}`), text.slice(at + quoted.length)];
  return h("li", "activity-line", h("strong", {}, line.who), " ", ...words, h("span", "line-sep", " · "), renderWhen("activity", line, o.now()));
}
