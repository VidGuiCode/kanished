// Payload validation (PROTOCOL.md §4.3), a port of Go internal/events/validate.go. Never throws;
// the reason is a fixed short text and never contains user text.
import { isCalendarDate } from "./dates";
import { isObject, isStr, wellFormed, type JsonObject } from "./json";
import { isLinkUrl } from "./links";
import { entries, int, isBool, oneOf, orNull, shape, type Check } from "./shape";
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
  T_ROOM_CREATED,
  T_ROOM_RENAMED,
  T_MEMBER_JOINED,
  T_MEMBER_RENAMED,
  T_COLUMN_CREATED,
  T_COLUMN_RENAMED,
  T_COLUMN_MOVED,
  T_COLUMN_UPDATED,
  T_COLUMN_DELETED,
  T_CARD_CREATED,
  T_CARD_MOVED,
  T_CARD_UPDATED,
  T_CARD_ARCHIVED,
  T_CARD_RESTORED,
  T_CARD_DELETED,
  T_CARD_ASSIGNED,
  T_CARD_UNASSIGNED,
  T_LABEL_CREATED,
  T_LABEL_UPDATED,
  T_LABEL_DELETED,
  T_CARD_LABELED,
  T_CARD_UNLABELED,
  T_CHECKLIST_ADDED,
  T_CHECKLIST_UPDATED,
  T_CHECKLIST_MOVED,
  T_CHECKLIST_DELETED,
  T_COMMENT_ADDED,
  T_COMMENT_EDITED,
  T_COMMENT_DELETED,
  T_LINK_ADDED,
  T_LINK_DELETED,
  T_DEPENDENCY_ADDED,
  T_DEPENDENCY_REMOVED,
  type Payload,
} from "./types";

// FUTURE is the reason of a payload that may come from a newer format version (PROTOCOL.md §4.6): its v is
// not 1, or its type is unknown. Every other fault is just "invalid": no reason holds user text.
export const FUTURE = "unknown version or type";
export type Validation = { ok: true; payload: Payload } | { ok: false; reason: typeof FUTURE | "invalid" };

export const TOKEN_MEMBER_ID_RE = /^tok_[A-Za-z0-9_-]{11}$/;
const SHORT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// trimAscii trims only ASCII whitespace (space, \t, \n, \v, \f, \r) on both sides
// (PROTOCOL.md §4.3 "Trimming") — not String.prototype.trim, which also removes U+0085, U+00A0,
// U+FEFF and others. Two scans from the ends, not a regex: a regex anchored at the end starts again
// at every space of an inner run, and this runs before any length check, on every event and on every
// text of a snapshot.
export function trimAscii(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isAsciiSpace(s.charCodeAt(start))) start++;
  while (end > start && isAsciiSpace(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

// trimName trims a name or a title that a person types, and gives "" when nothing of it can be seen: a row
// that shows no name helps nobody. It is only for forms: an event with such a name stays valid (§4.3).
export function trimName(s: string): string {
  const name = trimAscii(s);
  return /[^\s\p{Z}\p{Cc}\p{DI}\u2800]/u.test(name) ? name : "";
}

// isAsciiSpace reports whether the UTF-16 unit is a space or one of \t, \n, \v, \f, \r.
function isAsciiSpace(unit: number): boolean {
  return unit === 0x20 || (unit >= 0x09 && unit <= 0x0d);
}

// codePoints is the length limit unit: Unicode code points (PROTOCOL.md §4.3).
export function codePoints(s: string): number {
  return [...s].length;
}

// cut makes a name of at most max code points that is valid text without spaces at its ends.
export function cut(name: string, max: number): string {
  return trimAscii([...trimAscii(wellFormed(name))].slice(0, max).join(""));
}

// validMemberId reports whether s is a member id: 11 base64url characters, or "tok_" + 11 for an
// API token's member (PROTOCOL.md §1).
export function validMemberId(s: unknown): s is string {
  return isStr(s) && (validShortId(s) || TOKEN_MEMBER_ID_RE.test(s));
}

// validShortId reports whether s is an 11-character base64url id (column, card, token, …;
// PROTOCOL.md §1). Like Go's validShortID it checks the alphabet only, not the trailing bits.
export function validShortId(s: unknown): s is string {
  return isStr(s) && SHORT_ID_RE.test(s);
}

// validDate reports whether s is a Date. P2-10 tightened the rule to isCalendarDate (model/dates.ts):
// a real calendar date with a year from 0001 to 9999 — the same as Go IsCalendarDate.
export function validDate(s: string): boolean {
  return isCalendarDate(s);
}

// text is the check of a text of min to max code points after trimming.
const text = (max: number, min = 1): Check => (v) => {
  const n = isStr(v) ? codePoints(trimAscii(v)) : -1;
  return n >= min && n <= max;
};

// some is the check of an object with at least one of these fields; each one that is there has to be good
// (missing and null are different).
const some = (fields: Readonly<Record<string, Check>>): Check => (v) => {
  const there = Object.entries(fields).filter(([key]) => Object.hasOwn(v as JsonObject, key));
  return there.length > 0 && there.every(([key, isGood]) => isGood((v as JsonObject)[key]));
};

const all = (...checks: Check[]): Check => (v) => checks.every((isGood) => isGood(v));

const isDateOrNull = orNull(isCalendarDate);

const card = { cardId: validShortId };
const column = { columnId: validShortId };
const item = { ...card, itemId: validShortId };
const link = { ...card, linkId: validShortId };
const labeled = { ...card, labelId: validShortId };
const blocked = { ...card, blockedBy: validShortId };
const member = { memberId: validMemberId, name: text(MAX_MEMBER_NAME) };
// The assignee may be "ai" (any agent), a member id, or an API token's tok_ member (§1).
const assigned = { ...card, memberId: (v: unknown) => v === "ai" || validMemberId(v) };
const place = { after: orNull(validShortId) };
const room = { name: text(MAX_ROOM_NAME) };
const labelLook = { name: text(MAX_LABEL_NAME), color: oneOf(...LABEL_COLORS) };
const columnTitle = { ...column, title: text(MAX_COLUMN_TITLE) };
const cardTitle = text(MAX_CARD_TITLE);
const itemState = { text: text(MAX_CHECKLIST_ITEM), done: isBool };
const comment = { ...card, commentId: validShortId };
// The text is stored unchanged; only the limit check uses the trimmed length (§4.3).
const commentText = { ...comment, text: text(MAX_COMMENT) };

// The columns a room starts with: at least one.
const areColumns = entries("columnId", shape({ ...columnTitle, done: isBool }));
const areFirstColumns: Check = (v) => areColumns(v) && (v as unknown[]).length > 0;

// RULES holds the check of the data of every event type.
const RULES: Readonly<Record<string, Check>> = {
  [T_ROOM_CREATED]: shape({ ...room, columns: areFirstColumns }),
  [T_ROOM_RENAMED]: shape(room),
  [T_MEMBER_JOINED]: shape({ ...member, kind: (v) => MEMBER_KINDS.has(v) }),
  [T_MEMBER_RENAMED]: shape(member),
  [T_COLUMN_CREATED]: shape({ ...columnTitle, ...place }),
  [T_COLUMN_RENAMED]: shape(columnTitle),
  [T_COLUMN_MOVED]: shape({ ...column, ...place }),
  [T_COLUMN_UPDATED]: all(shape(column), some({ done: isBool, limit: orNull(int(1, MAX_COLUMN_LIMIT)) })),
  [T_COLUMN_DELETED]: shape(column),
  [T_CARD_CREATED]: shape({ ...card, ...column, title: cardTitle, ...place }),
  [T_CARD_MOVED]: shape({ ...card, ...column, ...place }),
  [T_CARD_UPDATED]: all(shape(card), some({
    title: cardTitle,
    description: text(MAX_DESCRIPTION, 0),
    priority: (v) => PRIORITIES.has(v),
    startDate: isDateOrNull,
    dueDate: isDateOrNull,
  }), startsBeforeDue),
  [T_CARD_ARCHIVED]: shape(card),
  [T_CARD_RESTORED]: shape(card),
  [T_CARD_DELETED]: shape(card),
  [T_CARD_ASSIGNED]: shape(assigned),
  [T_CARD_UNASSIGNED]: shape(assigned),
  [T_LABEL_CREATED]: shape({ labelId: validShortId, ...labelLook }),
  [T_LABEL_UPDATED]: all(shape({ labelId: validShortId }), some(labelLook)),
  [T_LABEL_DELETED]: shape({ labelId: validShortId }),
  [T_CARD_LABELED]: shape(labeled),
  [T_CARD_UNLABELED]: shape(labeled),
  [T_CHECKLIST_ADDED]: shape({ ...item, text: itemState.text, ...place }),
  [T_CHECKLIST_UPDATED]: all(shape(item), some(itemState)),
  [T_CHECKLIST_MOVED]: shape({ ...item, ...place }),
  [T_CHECKLIST_DELETED]: shape(item),
  [T_COMMENT_ADDED]: shape(commentText),
  [T_COMMENT_EDITED]: shape(commentText),
  [T_COMMENT_DELETED]: shape(comment),
  // The stored form is the trimmed URL and title; the title may be empty (P2-11).
  [T_LINK_ADDED]: shape({ ...link, url: (v) => isStr(v) && isLinkUrl(v), title: text(MAX_LINK_TITLE, 0) }),
  [T_LINK_DELETED]: shape(link),
  [T_DEPENDENCY_ADDED]: shape(blocked),
  [T_DEPENDENCY_REMOVED]: shape(blocked),
};

// KNOWN_TYPES lists every event type validatePayload accepts: all of PROTOCOL §4.3-§4.5.
export const KNOWN_TYPES: ReadonlySet<string> = new Set(Object.keys(RULES));

function startsBeforeDue(v: unknown): boolean {
  const { startDate, dueDate } = v as JsonObject;
  return !(isStr(startDate) && isStr(dueDate) && startDate > dueDate);
}

const isPayload = shape<Payload>({ v: oneOf(1), type: isStr, by: validMemberId, at: int(0), data: isObject });

// validatePayload checks a payload's shape and text limits without any state (PROTOCOL.md §4.3). Never throws.
export function validatePayload(p: unknown): Validation {
  if (isObject(p) && (p.v !== 1 || !isStr(p.type) || !KNOWN_TYPES.has(p.type))) return { ok: false, reason: FUTURE };
  if (!isPayload(p) || RULES[p.type]?.(p.data) !== true) return { ok: false, reason: "invalid" };
  const { v, type, by, at, data } = p;
  return { ok: true, payload: { v, type, by, at, data } };
}
