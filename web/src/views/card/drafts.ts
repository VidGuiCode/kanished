// Unsaved text of the card panel (P2-FIX-31). Whatever a person typed into a field of a card and
// did not save is kept here, per card and field, and is back in that field when the card opens
// again: closing a card (Escape, the Close button, a click beside it) or leaving an editor never
// throws text away.
//
// The drafts live in memory only, on the room's session object: they are never written to
// localStorage, sessionStorage, a cookie or the server, and they are gone when the room is left or
// the page reloads. A draft is decrypted content a person typed (AGENTS.md rule 10).
import { h } from "../../ui/dom";

// Draft is one unsaved text with the stored text its editor started from, so an editor that opens
// with it later still sees a change made meanwhile (card/overwrite.ts).
type Draft = { text: string; base: string };

// One Map per session. A WeakMap, so the drafts of a room go away with its session.
const stores = new WeakMap<object, Map<string, Draft>>();

// A card id is 11 base64url characters and a field name never holds a line break, so the pair
// cannot collide with another pair.
function slot(cardId: string, field: string): string {
  return `${cardId}\n${field}`;
}

// getDraft returns the unsaved text of one field of one card, or undefined when there is none.
export function getDraft(session: object, cardId: string, field: string): string | undefined {
  return stores.get(session)?.get(slot(cardId, field))?.text;
}

// getDraftBase returns the stored text the draft was typed over, or undefined without a draft.
export function getDraftBase(session: object, cardId: string, field: string): string | undefined {
  return stores.get(session)?.get(slot(cardId, field))?.base;
}

// setDraft keeps text as the unsaved text of a field. `base` is what the field held when its
// editor started (the stored title, "" for an add field): text equal to it is no draft, and
// neither is a field without any text, because nothing typed would be lost.
export function setDraft(session: object, cardId: string, field: string, text: string, base = ""): void {
  if (text === base || text.trim() === "") {
    clearDraft(session, cardId, field);
    return;
  }
  let store = stores.get(session);
  if (store === undefined) {
    store = new Map();
    stores.set(session, store);
  }
  store.set(slot(cardId, field), { text, base });
}

// clearDraft forgets the unsaved text of one field: it was saved, or the person discarded it.
export function clearDraft(session: object, cardId: string, field: string): void {
  stores.get(session)?.delete(slot(cardId, field));
}

// clearCardDrafts forgets every draft of a card that no longer exists.
export function clearCardDrafts(session: object, cardId: string): void {
  const store = stores.get(session);
  if (store === undefined) return;
  const prefix = `${cardId}\n`;
  for (const key of Array.from(store.keys())) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

// draftFields lists the fields of a card that hold a draft and start with prefix, in the order
// they were typed (the checklist looks for "checklist-edit:", the comments for "comment-edit:").
export function draftFields(session: object, cardId: string, prefix: string): string[] {
  const store = stores.get(session);
  if (store === undefined) return [];
  const start = `${cardId}\n${prefix}`;
  const out: string[] = [];
  for (const key of store.keys()) {
    if (key.startsWith(start)) out.push(key.slice(cardId.length + 1));
  }
  return out;
}

// renderDraftNote is the line under an editor that opened with a draft in it: it says where the
// text comes from and offers the one way to drop it. Plain text, not a live region: every
// re-render builds it again (P2-FIX-24). field names the editor, so two open editors keep their
// own button apart for the focus.
export function renderDraftNote(field: string, onDiscard: () => void): HTMLElement {
  const discard = h(
    "button",
    { type: "button", class: "draft-discard muted-button compact-button", "data-focus-key": `draft:discard:${field}` },
    "Discard",
  );
  // The press must not take the focus out of the field: a title saves when its field loses the
  // focus, and that would save the very text the person drops (P2-FIX-31).
  discard.addEventListener("mousedown", (ev) => ev.preventDefault());
  discard.addEventListener("click", onDiscard);
  return h("p", { class: "draft-note" }, h("span", {}, "Your unsaved text is back."), discard);
}
