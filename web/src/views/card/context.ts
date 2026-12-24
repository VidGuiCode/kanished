// The card-panel section pattern (P2-06): one file per section in views/card/, composed by
// card-panel.ts in a fixed order — title, description, priority and dates (P2-10), assignees
// (P2-08), labels (P2-09), checklist (P2-06), links (P2-11), blocked by (P2-12), comments (P2-07),
// history (P2-15). Each section renders from a CardSectionContext and returns a <section> built
// only with ui/dom.ts helpers; edit controls appear only while `editable` is true.
import type { BoardState, Card } from "../../model/types";
import { canEdit } from "../../room/session";
import type { RoomSession } from "../../room/session";
import { h } from "../../ui/dom";

export interface CardSectionContext {
  session: RoomSession;
  state: BoardState;
  cardId: string;
  card: Card;
  editable: boolean; // canEdit(session) && the stream is not offline
  memberId: string; // this device's member id
}

// buildSectionContext assembles the context of one card's sections; null when the card vanished.
export function buildSectionContext(session: RoomSession, cardId: string): CardSectionContext | null {
  const card = session.state.cards[cardId];
  if (card === undefined) return null;
  return {
    session,
    state: session.state,
    cardId,
    card,
    editable: canEdit(session) && session.status !== "offline",
    memberId: session.memberId ?? "",
  };
}

// renderSection builds a panel section: a <section aria-labelledby> with an <h3> heading and the
// given children; null stands for one that is not there.
export function renderSection(title: string, ...children: (Node | null)[]): HTMLElement {
  const id = `card-section-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return h("section", { class: "card-section", "aria-labelledby": id }, h("h3", { id }, title), ...children);
}

// cardSection returns a section of the open panel by the name its heading gives it ("checklist",
// "blocked-by"), or null.
export function cardSection(name: string): HTMLElement | null {
  return document.querySelector(`.card-panel section[aria-labelledby="card-section-${name}"]`);
}

// withAction puts the button that changes a section at the end of its heading's line (P2-FIX-50):
// Assign, Edit labels, Add blocker. Without a button the section stays as it is.
export function withAction(section: HTMLElement, action: HTMLElement | null): HTMLElement {
  const heading = section.querySelector("h3");
  if (action === null || heading === null) return section;
  const head = h("div", { class: "card-section-head" });
  heading.replaceWith(head);
  head.append(heading, action);
  return section;
}
