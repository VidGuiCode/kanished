// One own change as the session and the views talk about it: the event type and its data, without
// the envelope. A change that was refused goes back to the view in this form, so the text a person
// typed can go back into its field.
import { columnOf } from "../model/records";
import { T_CARD_ARCHIVED, T_CARD_ASSIGNED, T_CARD_DELETED, T_CARD_LABELED, T_CARD_RESTORED, T_CARD_UNASSIGNED, T_CARD_UNLABELED, T_CARD_UPDATED, T_CHECKLIST_DELETED, T_CHECKLIST_UPDATED, T_COLUMN_DELETED, T_COLUMN_RENAMED, T_COMMENT_DELETED, T_COMMENT_EDITED, T_DEPENDENCY_ADDED, T_DEPENDENCY_REMOVED, T_LABEL_DELETED, T_LINK_DELETED } from "../model/types";
import type { BoardState } from "../model/types";

// seen holds what the person knew of the texts the change replaces (SeenTexts).
export type Change = { type: string; data: Record<string, unknown>; seen?: SeenTexts };

// SeenTexts are, by the key of the new text in a change's data, the texts of that field its author
// knew: first the one on the board when the change was made, then what their own waiting changes of
// the same field held and replaced, each text once. A stored text that is not among them is someone else's, and the
// author has not seen it: their own waiting change covered it.
export type SeenTexts = Record<string, string[]>;

// replacedTexts returns the texts on the board that a change replaces, by the key of the new text.
// A change that replaces no typed text has none.
export function replacedTexts(state: BoardState, change: Change): Record<string, string> {
  const { type, data } = change;
  const card = typeof data.cardId === "string" && Object.hasOwn(state.cards, data.cardId) ? state.cards[data.cardId] : undefined;
  let now: Record<string, string | undefined> = {};
  if (type === T_CARD_UPDATED) now = { title: card?.title, description: card?.description };
  else if (type === T_COMMENT_EDITED) now = { text: card?.comments.find((c) => c.commentId === data.commentId)?.text };
  else if (type === T_CHECKLIST_UPDATED) now = { text: card?.checklist.find((i) => i.itemId === data.itemId)?.text };
  else if (type === T_COLUMN_RENAMED) now = { title: columnOf(state, data.columnId)?.title };
  const out: Record<string, string> = {};
  for (const [key, text] of Object.entries(now)) {
    if (text !== undefined && typeof data[key] === "string") out[key] = text;
  }
  return out;
}

// seenTexts adds to the replaced texts of a change what earlier, the author's changes that still wait
// for the server or the stream, put into the same fields. undefined for a change that replaces none.
export function seenTexts(replaced: Record<string, string>, change: Change, earlier: readonly Change[]): SeenTexts | undefined {
  if (Object.keys(replaced).length === 0) return undefined;
  const same = earlier.filter(
    (e) => e.type === change.type && ["cardId", "commentId", "itemId", "columnId"].every((id) => e.data[id] === change.data[id]),
  );
  const out: SeenTexts = {};
  for (const [key, text] of Object.entries(replaced)) {
    const texts = new Set([text]); // a list with repeats would double with every waiting change
    for (const e of same) {
      const own = e.data[key];
      if (typeof own !== "string") continue;
      texts.add(own);
      for (const t of e.seen?.[key] ?? []) texts.add(t);
    }
    out[key] = [...texts];
  }
  return out;
}

// unseenTexts keeps of the texts that a stored change replaced those its author had not seen: someone
// else stored them while the change was on its way. seen are the texts the author knew (SeenTexts), own
// their changes that still wait, this one too: a newer one can stand in the log before an older one that is sent again.
// An empty text is no loss. undefined when nothing is left.
export function unseenTexts(replaced: Record<string, string>, seen: SeenTexts | undefined, own: readonly Change[]): Record<string, string> | undefined {
  const mine = own.flatMap((c) => Object.values(c.data));
  const out = Object.entries(replaced).filter(([key, text]) => text.trim() !== "" && !seen?.[key]?.includes(text) && !mine.includes(text));
  return out.length === 0 ? undefined : Object.fromEntries(out);
}

// REFERENCES are the keys of a change's data that name a thing of the board. An item, comment or link
// always comes with its card.
const REFERENCES = ["cardId", "columnId", "labelId", "memberId", "blockedBy", "after"];

// isRelated says whether two changes name the same thing of the board, so that their order can matter.
// Changes that name nothing (the room's name) are related to those of the same type.
export function isRelated(a: Change, b: Change): boolean {
  const named = (c: Change): unknown[] => REFERENCES.map((key) => c.data[key]).filter((id) => typeof id === "string");
  const ids = named(a);
  return ids.length === 0 ? a.type === b.type : named(b).some((id) => ids.includes(id));
}

// isDone says whether the board already is the way an ignored change wanted it: two people
// archived the same card, or deleted the same comment, at once. The second event changes nothing
// (PROTOCOL.md §4.5), and its author got what they asked for.
export function isDone(state: BoardState, change: Change): boolean {
  const { type, data } = change;
  const card = Object.hasOwn(state.cards, String(data.cardId)) ? state.cards[String(data.cardId)] : undefined;
  switch (type) {
    case T_COLUMN_DELETED:
      return columnOf(state, data.columnId) === undefined;
    case T_LABEL_DELETED:
      return !Object.hasOwn(state.labels, String(data.labelId));
    case T_CARD_DELETED:
      return card === undefined;
    case T_CARD_ARCHIVED:
      return card === undefined || card.archived;
    case T_CARD_RESTORED:
      return card !== undefined && !card.archived;
    case T_CARD_ASSIGNED:
      return card !== undefined && card.assignees.includes(String(data.memberId));
    case T_CARD_LABELED:
      return card !== undefined && card.labels.includes(String(data.labelId));
    case T_DEPENDENCY_ADDED:
      return card !== undefined && card.blockedBy.includes(String(data.blockedBy));
    case T_CARD_UNASSIGNED:
      return card === undefined || !card.assignees.includes(String(data.memberId));
    case T_CARD_UNLABELED:
      return card === undefined || !card.labels.includes(String(data.labelId));
    case T_DEPENDENCY_REMOVED:
      return card === undefined || !card.blockedBy.includes(String(data.blockedBy));
    case T_LINK_DELETED:
      return card === undefined || !card.links.some((l) => l.linkId === data.linkId);
    case T_CHECKLIST_DELETED:
      return card === undefined || !card.checklist.some((i) => i.itemId === data.itemId);
    case T_COMMENT_DELETED:
      return card === undefined || !card.comments.some((c) => c.commentId === data.commentId);
    default:
      return false;
  }
}
