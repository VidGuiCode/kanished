// Snapshot (de)serialisation (PROTOCOL.md §6.3). The snapshot plaintext is exactly the canonical
// board state JSON (§5), UTF-8, sealed with purpose "snapshot" (§3). parseSnapshotState is a full
// check — shape (§5) and content (§6.3): any mismatch returns null and the caller falls back to
// loading from the events.
import { MAX_AUDIT, MAX_HISTORY_PER_CARD, withLimits } from "./reducer";
import { isCalendarDate } from "./dates";
import { isName, noneTwice } from "../crypto/record";
import { isStr, parseJson } from "./json";
import { isLinkUrl } from "./links";
import { labelKey } from "./labels";
import { copyRecord, getOwn } from "./records";
import { exactly, int, isBool, list, maybe, oneOf, orNull, record, texts, type Check } from "./shape";
import {
  LABEL_COLORS,
  MAX_CARD_TITLE,
  MAX_CHECKLIST_ITEM,
  MAX_COLUMN_LIMIT,
  MAX_COLUMN_TITLE,
  MAX_COMMENT,
  MAX_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_LINK_TITLE,
  MAX_MEMBER_NAME,
  MAX_ROOM_NAME,
  MEMBER_KINDS,
  PRIORITIES,
} from "./types";
import type { BoardState, Limits } from "./types";
import { trimAscii, validMemberId, validShortId } from "./validate";

// MAX_SNAPSHOT_TEXT is the size guard for parseSnapshotState: the server accepts request bodies up
// to 8 MiB (§6.1), so a longer plaintext can never have been stored.
export const MAX_SNAPSHOT_TEXT = 8 * 1024 * 1024;

// serializeState returns the canonical JSON of the state. The hidden limits symbol is
// non-enumerable, so JSON.stringify drops it (like Go's unexported field).
export function serializeState(state: BoardState): string {
  return JSON.stringify(state);
}

// items is the check of the items, comments or links of a card: no two have the same id.
function items(key: string, isGood: Check): Check {
  const isList = list(isGood);
  return (v) => isList(v) && noneTwice((v as Record<string, string>[]).map((x) => x[key] ?? ""));
}

// trimmed is a text without ASCII whitespace at its ends and with min to max code points: the form
// the reducer stores for every required text. The room name and the title of a link may be "".
const trimmed = (max: number, min = 1): Check => (v) => isName(v, min, max);

// untrimmed is a text that is stored as it was typed: only its trimmed length counts.
const untrimmed = (max: number, min: number): Check => (v) => isStr(v) && isName(trimAscii(v), min, max);

// A time of the state (§6.3) ends at the last millisecond a JavaScript Date can hold, so every view can show it.
const isTime = int(0, 8_640_000_000_000_000);
const isDateOrNull = orNull(isCalendarDate);
const ids: Check = (v) => texts(v) && noneTwice(v as string[]);

// The fields a history entry and an audit entry share.
const entry = {
  seq: int(1),
  type: isStr,
  by: (v: unknown) => v === "ai" || validMemberId(v),
  at: isTime,
  cardId: maybe(validShortId),
  columnId: maybe(validShortId),
};

const isCard = exactly({
  title: trimmed(MAX_CARD_TITLE),
  description: untrimmed(MAX_DESCRIPTION, 0),
  columnId: validShortId,
  archived: isBool,
  priority: (v) => PRIORITIES.has(v),
  startDate: isDateOrNull,
  dueDate: isDateOrNull,
  assignees: ids,
  labels: ids,
  checklist: items("itemId", exactly({ itemId: validShortId, text: trimmed(MAX_CHECKLIST_ITEM), done: isBool })),
  comments: items("commentId", exactly({ commentId: validShortId, by: validMemberId, at: isTime, text: untrimmed(MAX_COMMENT, 1), edited: isBool })),
  links: items("linkId", exactly({
    linkId: validShortId,
    url: (v) => isStr(v) && trimAscii(v) === v && isLinkUrl(v),
    title: trimmed(MAX_LINK_TITLE, 0),
  })),
  blockedBy: ids,
  createdBy: validMemberId,
  createdAt: isTime,
  history: list(exactly(entry), MAX_HISTORY_PER_CARD),
});

const isState = exactly({
  name: trimmed(MAX_ROOM_NAME, 0),
  members: record(validMemberId, exactly({ name: trimmed(MAX_MEMBER_NAME), kind: (v) => MEMBER_KINDS.has(v) })),
  columns: list(exactly({
    columnId: validShortId,
    title: trimmed(MAX_COLUMN_TITLE),
    done: isBool,
    limit: orNull(int(1, MAX_COLUMN_LIMIT)),
    cards: list(isStr),
  })),
  cards: record(validShortId, isCard),
  labels: record(validShortId, exactly({ name: trimmed(MAX_LABEL_NAME), color: oneOf(...LABEL_COLORS) })),
  audit: list(exactly({ ...entry, actor: isStr }), MAX_AUDIT),
  lastSeq: int(1),
  ignored: int(0),
});

// fitsTogether reports whether the parts of the state fit each other as the reducer keeps them
// (PROTOCOL.md §6.3). Card and column counts are deliberately not checked: the limits may be lowered
// later and existing cards always stay (OQ-21, P2-FIX-11).
function fitsTogether({ members, columns, cards, labels }: BoardState): boolean {
  if (!noneTwice(columns.map((c) => c.columnId))) return false;

  // A card listed in a column must exist, must not be archived, must be listed in exactly one column
  // and must name that column; a card that is not archived must be listed.
  const listed = columns.flatMap((c) => c.cards);
  if (!noneTwice(listed)) return false;
  for (const { columnId, cards: listedHere } of columns) {
    for (const id of listedHere) {
      const card = getOwn(cards, id);
      if (card === undefined || card.archived || card.columnId !== columnId) return false;
    }
  }
  if (Object.values(cards).filter((c) => !c.archived).length !== listed.length) return false;

  // Two names that differed only in a broken character are both U+FFFD once decoded. Snapshots
  // hold such labels from before the rule of §4.2, and their rooms must still open.
  const names = Object.values(labels).map((l) => labelKey(l.name));
  if (!noneTwice(names.filter((key) => !key.includes("\ufffd")))) return false;

  return Object.entries(cards).every(([id, c]) =>
    (c.startDate === null || c.dueDate === null || c.startDate <= c.dueDate) &&
    c.assignees.every((a) => a === "ai" || getOwn(members, a) !== undefined) &&
    c.labels.every((l) => getOwn(labels, l) !== undefined) &&
    c.blockedBy.every((b) => b !== id && getOwn(cards, b) !== undefined));
}

// parseSnapshotState parses and fully validates a snapshot plaintext (PROTOCOL.md §5). Any
// mismatch — bad JSON, a missing or extra key, a wrong type, a broken cross-reference, content
// the reducer could not have produced (§6.3) — returns null. The returned state carries the given
// limits (the hidden symbol is not serialised).
export function parseSnapshotState(text: string, limits: Limits): BoardState | null {
  if (typeof text !== "string" || text.length > MAX_SNAPSHOT_TEXT) return null;
  const raw = parseJson(text);
  if (!isState(raw)) return null;
  const { name, members, columns, cards, labels, audit, lastSeq, ignored } = raw as BoardState;
  const state: BoardState = {
    name,
    members: copyRecord(members),
    columns,
    cards: copyRecord(cards),
    labels: copyRecord(labels),
    audit,
    lastSeq,
    ignored,
  };
  return fitsTogether(state) ? withLimits(state, limits) : null;
}
