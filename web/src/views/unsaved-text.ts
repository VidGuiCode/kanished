// Text a person typed that is not on the board: where it goes back to, and how it is shown when
// it has no field left. A change the server refused leaves the board again (PROTOCOL.md §7); the
// text in it goes back into the field it came from, or, when that field is gone or in use, is
// shown with a Copy button. Memory only, like the drafts of a card (views/card/drafts.ts).
import { columnOf } from "../model/records";
import {
  T_CARD_CREATED,
  T_CARD_UPDATED,
  T_CHECKLIST_ADDED,
  T_CHECKLIST_UPDATED,
  T_COLUMN_CREATED,
  T_COLUMN_RENAMED,
  T_COMMENT_ADDED,
  T_COMMENT_EDITED,
  T_LABEL_CREATED,
  T_LABEL_UPDATED,
  T_LINK_ADDED,
  T_ROOM_RENAMED,
} from "../model/types";
import type { BoardState, Card } from "../model/types";
import type { Change } from "../room/change";
import type { RoomSession } from "../room/session";
import { copyText } from "../ui/copy";
import { h, textButton } from "../ui/dom";
import { clearDraft, draftCards, draftFields, gaveUpDrafts, getDraft, setDraft, settleGivenUp } from "./card/drafts";

// UnsavedText is one text with the words that say what it was meant for. replaced marks a stored text
// that an own change replaced: the person did not type it.
export type UnsavedText = { label: string; text: string; replaced?: boolean };

// BoardForms are the forms of the board itself (new card, new column, column name). open puts text
// into the form with that key and reports false when the form holds other typed text already.
// base is the stored text it was typed over.
export type BoardForms = { open(key: string, text: string, base: string): boolean };

// Place is one text of a change and the field it came from: a draft field of a card, or a form of
// the board. stored is what the field shows when nothing is typed, and key names the text in the
// data of a change that replaces a stored one.
type Place = UnsavedText & { cardId?: string; field?: string; form?: string; stored?: string; key?: string };

function cardOf(state: BoardState, cardId: string): Card | undefined {
  return Object.hasOwn(state.cards, cardId) ? state.cards[cardId] : undefined;
}

// places lists the texts of a change. A change without typed text (a move, a date) has none.
function places(state: BoardState, change: Change): Place[] {
  const { type, data } = change;
  const text = (key: string): string => (typeof data[key] === "string" ? data[key] : "");
  const cardId = text("cardId");
  const card = cardOf(state, cardId);
  const on = card === undefined ? "a card that is gone" : `“${card.title}”`;
  const columnId = text("columnId");
  const out: Place[] = [];
  switch (type) {
    case T_CARD_CREATED:
      if (columnOf(state, columnId) !== undefined) out.push({ label: "New card", text: text("title"), form: `addcard:${columnId}` });
      else out.push({ label: "New card", text: text("title") });
      break;
    case T_CARD_UPDATED:
      out.push({ label: `Title of ${on}`, text: text("title"), cardId, field: "title", stored: card?.title, key: "title" });
      out.push({ label: `Description of ${on}`, text: text("description"), cardId, field: "description", stored: card?.description, key: "description" });
      break;
    case T_COMMENT_ADDED:
      out.push({ label: `Comment on ${on}`, text: text("text"), cardId, field: "comment-add" });
      break;
    case T_COMMENT_EDITED: {
      const stored = card?.comments.find((c) => c.commentId === data.commentId);
      out.push({ label: `Comment on ${on}`, text: text("text"), cardId, field: stored && `comment-edit:${stored.commentId}`, stored: stored?.text, key: "text" });
      break;
    }
    case T_CHECKLIST_ADDED:
      out.push({ label: `Checklist item of ${on}`, text: text("text"), cardId, field: "checklist-add" });
      break;
    case T_CHECKLIST_UPDATED: {
      const stored = card?.checklist.find((i) => i.itemId === data.itemId);
      out.push({ label: `Checklist item of ${on}`, text: text("text"), cardId, field: stored && `checklist-edit:${stored.itemId}`, stored: stored?.text, key: "text" });
      break;
    }
    case T_LINK_ADDED:
      out.push({ label: `Link of ${on}`, text: text("url"), cardId, field: "link-url" });
      out.push({ label: `Link title of ${on}`, text: text("title"), cardId, field: "link-title" });
      break;
    case T_COLUMN_CREATED:
      out.push({ label: "New column", text: text("title"), form: "add-column" });
      break;
    case T_COLUMN_RENAMED: {
      const col = columnOf(state, columnId);
      out.push({ label: "Column name", text: text("title"), form: col && `rename:${columnId}`, stored: col?.title, key: "title" });
      break;
    }
    case T_ROOM_RENAMED:
      out.push({ label: "Room name", text: text("name") });
      break;
    case T_LABEL_CREATED:
    case T_LABEL_UPDATED:
      out.push({ label: "Label name", text: text("name") });
      break;
  }
  return out.filter((p) => p.text.trim() !== "");
}

// The words for the fields of a card, by the name of their draft up to the ":".
const FIELD_NAMES: Record<string, string> = {
  title: "Title",
  description: "Description",
  "comment-add": "Comment",
  "comment-edit": "Comment",
  "checklist-add": "Checklist item",
  "checklist-edit": "Checklist item",
  "link-url": "Link",
  "link-title": "Link title",
};

// draftOf is the text of a draft with the name of its field and of its card.
function draftOf(session: RoomSession, cardId: string, field: string, title: string): UnsavedText {
  return { label: `${FIELD_NAMES[field.split(":")[0] ?? ""] ?? "Text"}: ${title}`, text: getDraft(session, cardId, field) ?? "" };
}

// cardDrafts lists everything that is typed into the cards of a room and not saved.
export function cardDrafts(session: RoomSession): UnsavedText[] {
  return Object.entries(session.state.cards).flatMap(([cardId, card]) =>
    draftFields(session, cardId, "").map((field) => draftOf(session, cardId, field, `“${card.title}”`)),
  );
}

// hasField says whether a card has the field of a draft. The field of a comment or a checklist item goes
// with that entry.
function hasField(card: Card | undefined, field: string): boolean {
  if (card === undefined) return false;
  const [kind, id] = field.split(":");
  if (kind === "comment-edit") return card.comments.some((c) => c.commentId === id);
  return kind !== "checklist-edit" || card.checklist.some((i) => i.itemId === id);
}

// The fields of the comments and checklist items that this page is deleting, by session. Who deletes an entry gives
// up what they typed into it, as with a card (card/drafts.ts).
const ownDeletes = new WeakMap<RoomSession, Set<string>>();

// takeLostDrafts returns what was typed into cards, comments and checklist items that are gone now, and
// forgets the drafts: no field can take these texts any more. before is the board as it was shown last;
// it still knows the title of the card. gone says what is gone, in a sentence, or is "" for nothing.
export function takeLostDrafts(session: RoomSession, before: BoardState): { gone: string; texts: UnsavedText[] } {
  const { state, confirmedState } = session;
  const texts: UnsavedText[] = [];
  let gone = "";
  settleGivenUp(session, (id) => cardOf(state, id) !== undefined, (id) => cardOf(confirmedState, id) !== undefined);
  const own = ownDeletes.get(session) ?? new Set();
  ownDeletes.set(session, own);
  for (const cardId of draftCards(session)) {
    if (gaveUpDrafts(session, cardId)) continue;
    const card = cardOf(state, cardId);
    const last = card ?? cardOf(before, cardId);
    const title = last === undefined ? "a card that is gone" : `“${last.title}”`;
    for (const field of draftFields(session, cardId, "")) {
      const key = `${cardId} ${field}`;
      if (hasField(card, field)) own.delete(key);
      else if (card !== undefined && hasField(cardOf(confirmedState, cardId), field)) own.add(key);
      else {
        if (!own.delete(key)) {
          texts.push(draftOf(session, cardId, field, title));
          gone = `${card !== undefined ? (field.startsWith("comment") ? "The comment" : "The checklist item") : last === undefined ? "The card" : title} is no longer on the board.`;
        }
        clearDraft(session, cardId, field);
      }
    }
  }
  return { gone, texts };
}

// changeTexts lists the typed texts of a change that is not on the board.
export function changeTexts(state: BoardState, change: Change): UnsavedText[] {
  return places(state, change).map(({ label, text }) => ({ label, text }));
}

// placeBack puts the typed texts of a refused change back into their fields. kept is the card that
// holds some of them now, left are the texts whose field is gone or holds newer text. A text the
// person has already replaced (a later change of the same field is on its way) is neither.
export function placeBack(session: RoomSession, change: Change, forms: BoardForms): { kept: string | null; left: UnsavedText[] } {
  const state = session.state;
  const waiting = session.unsentChanges.flatMap((c) => (isEdit(c.type) ? places(state, c) : []));
  const all = places(state, change).filter((p) => p.text !== p.stored && !(isEdit(change.type) && waiting.some((w) => sameField(w, p))));
  const free = all.every((p) => fits(session, p));
  const left: UnsavedText[] = [];
  let kept: string | null = null;
  for (const p of all) {
    if (free && p.form !== undefined && forms.open(p.form, p.text, baseOf(p, change) ?? "")) continue;
    if (free && p.cardId !== undefined && p.field !== undefined) {
      setDraft(session, p.cardId, p.field, p.text, baseOf(p, change));
      kept = p.cardId;
      continue;
    }
    left.push({ label: p.label, text: p.text });
  }
  return { kept, left };
}

// baseOf is the stored text that a refused text counts as typed over. That is the one on the board
// now, unless someone else stored it while the change was waiting: its author never saw it then, and
// the field has to say so before it is replaced (views/card/overwrite.ts).
function baseOf(p: Place, change: Change): string | undefined {
  const seen = p.key === undefined ? undefined : change.seen?.[p.key];
  if (p.stored === undefined || seen === undefined || seen.includes(p.stored)) return p.stored;
  return seen.find((text) => text !== p.text) ?? p.stored;
}

// isEdit says whether a change writes a value that exists already, so that a later one replaces it.
function isEdit(type: string): boolean {
  return type === T_CARD_UPDATED || type === T_COMMENT_EDITED || type === T_CHECKLIST_UPDATED || type === T_COLUMN_RENAMED;
}

function sameField(a: Place, b: Place): boolean {
  return a.field === b.field && a.cardId === b.cardId && a.form === b.form && (a.field !== undefined || a.form !== undefined);
}

// fits says whether the field of a text can take it: the card is there and the field holds no
// other unsaved text.
function fits(session: RoomSession, p: Place): boolean {
  if (p.form !== undefined) return true; // the form itself knows
  if (p.cardId === undefined || p.field === undefined) return false;
  return cardOf(session.state, p.cardId) !== undefined && getDraft(session, p.cardId, p.field) === undefined;
}

// renderUnsavedTexts shows texts that have no field any more, each with its own Copy button. title is a line
// above them, for a page that has not said what they are.
export function renderUnsavedTexts(texts: readonly UnsavedText[], title?: string): HTMLElement {
  return h("section", { class: "unsaved-texts", "aria-label": title ?? "Text to copy" }, title && h("p", {}, title), ...texts.map(renderText));
}

function renderText(item: UnsavedText): HTMLElement {
  const field = h("textarea", { class: "unsaved-text-value", readonly: "", "aria-label": item.label });
  // About fifty letters fit in a line of a phone. The caret at the start shows the first line on a focus.
  field.rows = Math.min(8, item.text.split("\n").length + 1 + Math.floor(item.text.length / 50));
  field.value = item.text;
  field.setSelectionRange(0, 0);
  const copy = textButton("Copy", "unsaved-text-copy secondary-button compact-button", () => {
    const copied = (): void => {
      note.textContent = "Copied.";
    };
    copyText(item.text, copied, byHand);
  }, undefined, `Copy: ${item.label}`);
  const note = h("span", { class: "unsaved-text-note", role: "status" });
  const byHand = (): void => {
    field.focus();
    field.select();
    note.textContent = "Press Ctrl+C to copy.";
  };
  return h("div", "unsaved-text", h("span", "field-label", item.label), field, h("div", "unsaved-text-actions", copy, note));
}
