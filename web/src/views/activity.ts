// The room activity panel (P2-15, FR-SYNC-05): every change of the room, newest first — an owner
// feature; the header button exists only for the owner role. Built from the board state's
// audit log and the session's event details (P2-FIX-25). Non-modal; Escape or the close button
// closes it and returns the focus to the opener.
// Live: new entries appear at the top on every state event, keeping the page depth the user has
// opened and without moving the focus.
import { h } from "../ui/dom";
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
      const list = h("ul", { class: "activity-list" });
      for (const line of lines) list.append(renderLine(session, line, o));
      if (session.state.audit.length === 0) {
        list.append(h("li", { class: "hint" }, "No activity yet."));
      }

      const more = h("div", { class: "activity-more-row" });
      if (shown < session.state.audit.length) {
        const btn = h(
          "button",
          { type: "button", class: "activity-more muted-button", "data-focus-key": "activity:more" },
          "Show more",
        );
        btn.addEventListener("click", () => {
          shown += PAGE;
          refresh();
        });
        more.append(btn);
      }
      const note = h("p", { class: "activity-note" }, "Only the last 2,000 changes of the room are kept.");
      return [list, more, note];
    },
    onClose: o.onClose,
  });
  return sp.panel;
}

// renderLine is one activity line: the actor in strong, the phrase (the card title part becomes a
// button that opens the card), the relative time (title = the absolute one) and the via note.
function renderLine(session: RoomSession, line: ActivityLine, o: ActivityPanelOpts): HTMLElement {
  const li = h("li", { class: "activity-line" });
  li.append(h("strong", {}, line.who), " ");
  appendTextWithCardButton(session, li, line, o);
  li.append(h("span", { class: "line-sep" }, " · "), renderWhen("activity", line, o.now()));
  return li;
}

// appendTextWithCardButton splits the phrase around the concerned card's quoted title and makes
// that part a button when the card still exists (ActivityLine.cardId is null otherwise).
function appendTextWithCardButton(
  session: RoomSession,
  li: HTMLElement,
  line: ActivityLine,
  o: ActivityPanelOpts,
): void {
  const title = line.cardId === null ? null : (session.state.cards[line.cardId]?.title ?? null);
  const quoted = title === null ? null : quotedCardTitle(title);
  // The line says where its card stands (cardAt): a checklist item or a label with the same text
  // as the card's title, earlier in the line, is not the card (P2-FIX-36).
  const at = line.cardAt;
  if (quoted === null || at < 0 || !line.text.startsWith(quoted, at)) {
    li.append(line.text);
    return;
  }
  li.append(line.text.slice(0, at));
  const btn = h(
    "button",
    { type: "button", class: "activity-card", "aria-label": `Open ${quoted}` },
    quoted,
  );
  btn.addEventListener("click", () => o.openCard(line.cardId!));
  li.append(btn);
  li.append(line.text.slice(at + quoted.length));
}
