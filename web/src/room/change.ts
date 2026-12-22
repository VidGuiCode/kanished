// One own change as the session and the views talk about it: the event type and its data, without
// the envelope. A change that was refused goes back to the view in this form, so the text a person
// typed can go back into its field.
import { T_CARD_ARCHIVED, T_CARD_ASSIGNED, T_CARD_DELETED, T_CARD_LABELED, T_CARD_RESTORED, T_CARD_UNASSIGNED, T_CARD_UNLABELED, T_CHECKLIST_DELETED, T_COLUMN_DELETED, T_COMMENT_DELETED, T_DEPENDENCY_ADDED, T_DEPENDENCY_REMOVED, T_LABEL_DELETED, T_LINK_DELETED } from "../model/types";
import type { BoardState } from "../model/types";

export type Change = { type: string; data: Record<string, unknown> };

// isDone says whether the board already is the way an ignored change wanted it: two people
// archived the same card, or deleted the same comment, at once. The second event changes nothing
// (PROTOCOL.md §4.5), and its author got what they asked for.
export function isDone(state: BoardState, change: Change): boolean {
  const { type, data } = change;
  const card = Object.hasOwn(state.cards, String(data.cardId)) ? state.cards[String(data.cardId)] : undefined;
  switch (type) {
    case T_COLUMN_DELETED:
      return !state.columns.some((c) => c.columnId === data.columnId);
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
