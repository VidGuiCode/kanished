// Payload validation (PROTOCOL.md §4.3), a port of Go internal/events/validate.go. Never throws;
// the reason is a fixed short text and never contains user text.
import { isCalendarDate } from "./dates";
import { isObject, isStr, wellFormed, type JsonObject } from "./json";
import { isLinkUrl } from "./links";
import { int, isBool, oneOf, orNull, type Check } from "./shape";
import {
  CARD_FIELDS,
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

export type Validation = { ok: true; payload: Payload } | { ok: false; reason: string };

export const TOKEN_MEMBER_ID_RE = /^tok_[A-Za-z0-9_-]{11}$/;
export const SHORT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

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

// A Rule checks the data of an event. It returns the reason the data is refused, or null when it is
// good: a fixed short text that names the field and never holds user text.
type Rule = (data: JsonObject) => string | null;

// field is the rule of a required field; no test passes for a missing one.
function field(key: string, isGood: Check): Rule {
  return (data) => (isGood(data[key]) ? null : `bad ${key}`);
}

// text is the rule of a required text of min to max code points after trimming.
function text(key: string, max: number, min = 1): Rule {
  return (data) => {
    const v = data[key];
    if (typeof v !== "string") return `bad ${key}`;
    const n = codePoints(trimAscii(v));
    return n > max ? `${key} too long` : n < min ? `${key} is empty` : null;
  };
}

// optional applies a rule only when the key is there (missing and null are different).
function optional(key: string, rule: Rule): Rule {
  return (data) => (Object.hasOwn(data, key) ? rule(data) : null);
}

// needs is the rule that at least one of the keys is there.
function needs(...keys: string[]): Rule {
  return (data) => (keys.some((key) => Object.hasOwn(data, key)) ? null : `needs ${keys.join(" or ")}`);
}

const isTime = int(0) as (v: unknown) => v is number;
const isDateOrNull = orNull(isCalendarDate);

const id = (key: string): Rule => field(key, validShortId);
const cardId = id("cardId");
const columnId = id("columnId");
const itemId = id("itemId");
const commentId = id("commentId");
const labelId = id("labelId");
const linkId = id("linkId");
const blockedBy = id("blockedBy");
const memberId = field("memberId", validMemberId);
// The assignee may be "ai" (any agent), a member id, or an API token's tok_ member (§1).
const assignee = field("memberId", (v) => v === "ai" || validMemberId(v));
const after = field("after", orNull(validShortId));
const roomName = text("name", MAX_ROOM_NAME);
const memberName = text("name", MAX_MEMBER_NAME);
const labelName = text("name", MAX_LABEL_NAME);
const columnTitle = text("title", MAX_COLUMN_TITLE);
const cardTitle = text("title", MAX_CARD_TITLE);
const itemText = text("text", MAX_CHECKLIST_ITEM);
// The text is stored unchanged; only the limit check uses the trimmed length (§4.3).
const commentText = text("text", MAX_COMMENT);
const color = field("color", oneOf(...LABEL_COLORS));
const done = field("done", isBool);

// RULES holds the rules of every event type in the order of Go Validate: the first reason counts.
const RULES: Readonly<Record<string, readonly Rule[]>> = {
  [T_ROOM_CREATED]: [roomName, firstColumns],
  [T_ROOM_RENAMED]: [roomName],
  [T_MEMBER_JOINED]: [memberId, memberName, field("kind", (v) => MEMBER_KINDS.has(v))],
  [T_MEMBER_RENAMED]: [memberId, memberName],
  [T_COLUMN_CREATED]: [columnId, columnTitle, after],
  [T_COLUMN_RENAMED]: [columnId, columnTitle],
  [T_COLUMN_MOVED]: [columnId, after],
  [T_COLUMN_UPDATED]: [columnId, needs("done", "limit"), optional("done", done), optional("limit", field("limit", orNull(int(1, MAX_COLUMN_LIMIT))))],
  [T_COLUMN_DELETED]: [columnId],
  [T_CARD_CREATED]: [cardId, columnId, cardTitle, after],
  [T_CARD_MOVED]: [cardId, columnId, after],
  [T_CARD_UPDATED]: [
    cardId,
    needs(...CARD_FIELDS),
    optional("title", cardTitle),
    optional("description", text("description", MAX_DESCRIPTION, 0)),
    optional("priority", field("priority", (v) => PRIORITIES.has(v))),
    optional("startDate", field("startDate", isDateOrNull)),
    optional("dueDate", field("dueDate", isDateOrNull)),
    ({ startDate, dueDate }) =>
      typeof startDate === "string" && typeof dueDate === "string" && startDate > dueDate ? "start after due" : null,
  ],
  [T_CARD_ARCHIVED]: [cardId],
  [T_CARD_RESTORED]: [cardId],
  [T_CARD_DELETED]: [cardId],
  [T_CARD_ASSIGNED]: [cardId, assignee],
  [T_CARD_UNASSIGNED]: [cardId, assignee],
  [T_LABEL_CREATED]: [labelId, labelName, color],
  [T_LABEL_UPDATED]: [labelId, needs("name", "color"), optional("name", labelName), optional("color", color)],
  [T_LABEL_DELETED]: [labelId],
  [T_CARD_LABELED]: [cardId, labelId],
  [T_CARD_UNLABELED]: [cardId, labelId],
  [T_CHECKLIST_ADDED]: [cardId, itemId, itemText, after],
  [T_CHECKLIST_UPDATED]: [cardId, itemId, needs("text", "done"), optional("text", itemText), optional("done", done)],
  [T_CHECKLIST_MOVED]: [cardId, itemId, after],
  [T_CHECKLIST_DELETED]: [cardId, itemId],
  [T_COMMENT_ADDED]: [cardId, commentId, commentText],
  [T_COMMENT_EDITED]: [cardId, commentId, commentText],
  [T_COMMENT_DELETED]: [cardId, commentId],
  // The stored form is the trimmed URL and title; the title may be empty (P2-11).
  [T_LINK_ADDED]: [cardId, linkId, field("url", (v) => typeof v === "string" && isLinkUrl(v)), text("title", MAX_LINK_TITLE, 0)],
  [T_LINK_DELETED]: [cardId, linkId],
  [T_DEPENDENCY_ADDED]: [cardId, blockedBy],
  [T_DEPENDENCY_REMOVED]: [cardId, blockedBy],
};

// KNOWN_TYPES lists every event type validatePayload accepts: all of PROTOCOL §4.3-§4.5.
export const KNOWN_TYPES: ReadonlySet<string> = new Set(Object.keys(RULES));

// firstColumns is the rule of the columns a room starts with.
function firstColumns({ columns }: JsonObject): string | null {
  if (!Array.isArray(columns) || columns.length === 0) return "bad columns";
  const seen = new Set<unknown>();
  for (const c of columns) {
    if (!isObject(c) || seen.has(c.columnId)) return "bad columns";
    seen.add(c.columnId);
    const reason = firstReason([columnId, columnTitle, done], c);
    if (reason !== null) return reason;
  }
  return null;
}

function firstReason(rules: readonly Rule[], data: JsonObject): string | null {
  for (const rule of rules) {
    const reason = rule(data);
    if (reason !== null) return reason;
  }
  return null;
}

// validatePayload checks a payload's shape and text limits without any state (PROTOCOL.md §4.3),
// in the same order as Go Validate. Never throws; reasons are fixed short texts. codec.ts reads the
// reasons of a wrong v and of an unknown type.
export function validatePayload(p: unknown): Validation {
  const refused = (reason: string): Validation => ({ ok: false, reason });
  if (!isObject(p)) return refused("bad payload");
  const { v, type, by, at, data } = p;
  if (v !== 1) return refused("v must be 1");
  if (typeof type !== "string" || !KNOWN_TYPES.has(type)) return refused("unknown event type");
  if (!validMemberId(by)) return refused("bad by");
  if (!isTime(at)) return refused("bad at");
  if (!isObject(data)) return refused("bad data");
  const reason = firstReason(RULES[type] ?? [], data);
  return reason === null ? { ok: true, payload: { v, type, by, at, data } } : refused(reason);
}
