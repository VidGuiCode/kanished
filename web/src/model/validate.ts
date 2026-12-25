// Payload validation (PROTOCOL.md §4.3), a port of Go internal/events/validate.go. Never throws;
// the reason is a fixed short text and never contains user text.
import { isCalendarDate } from "./dates";
import { isObject, wellFormed, type JsonObject } from "./json";
import { isLinkUrl } from "./links";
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
  KNOWN_TYPES,
  PRIORITIES,
  type Payload,
} from "./types";

export type Validation = { ok: true; payload: Payload } | { ok: false; reason: string };

const MEMBER_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LABEL_COLOR_SET: ReadonlySet<string> = new Set(LABEL_COLORS);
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
export function validMemberId(s: string): boolean {
  return MEMBER_ID_RE.test(s) || TOKEN_MEMBER_ID_RE.test(s);
}

// validShortId reports whether s is an 11-character base64url id (column, card, …).
export function validShortId(s: string): boolean {
  return SHORT_ID_RE.test(s);
}

// validDate reports whether s is a Date. P2-10 tightened the rule to isCalendarDate (model/dates.ts):
// a real calendar date with a year from 0001 to 9999 — the same as Go IsCalendarDate.
export function validDate(s: string): boolean {
  return isCalendarDate(s);
}

// has reports whether data has the key (absent and null are different).
function has(data: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(data, key);
}

// isInt reports whether v is a finite integer in [lo, hi].
function isInt(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
}

// The checks below return the reason a field is refused, or null when it is good, so that the rules of
// one type can stand in a row: the first reason counts.

// checkText checks a text field: after trimming it must be non-empty when required and within max
// code points.
function checkText(v: unknown, name: string, max: number, required = true): string | null {
  if (typeof v !== "string") return `${name} must be a string`;
  const t = trimAscii(v);
  if (required && t === "") return `${name} is empty`;
  return codePoints(t) > max ? `${name} too long` : null;
}

// reqText checks a required non-empty text field within max code points.
function reqText(data: JsonObject, key: string, max: number): string | null {
  return has(data, key) ? checkText(data[key], key, max) : `missing ${key}`;
}

// checkIds checks required id fields.
function checkIds(data: JsonObject, ...keys: string[]): string | null {
  const bad = keys.find((key) => !isShortId(data[key]));
  return bad === undefined ? null : `bad ${bad}`;
}

function isShortId(v: unknown): boolean {
  return typeof v === "string" && validShortId(v);
}

// checkMemberId checks the required memberId field.
function checkMemberId(data: JsonObject): string | null {
  return typeof data.memberId === "string" && validMemberId(data.memberId) ? null : "bad memberId";
}

// checkAfter checks the required "after" field: null or an id.
function checkAfter(data: JsonObject): string | null {
  return data.after === null || isShortId(data.after) ? null : "bad after";
}

// checkEnum checks a required field that has one of a few texts.
function checkEnum(data: JsonObject, key: string, allowed: ReadonlySet<string>): string | null {
  const v = data[key];
  return typeof v === "string" && allowed.has(v) ? null : `bad ${key}`;
}

// checkDate checks a date field that may be missing: null or a Date string (PROTOCOL.md §1).
function checkDate(data: JsonObject, key: string): string | null {
  const v = data[key];
  return !has(data, key) || v === null || (typeof v === "string" && validDate(v)) ? null : `bad ${key}`;
}

// validatePayload checks a payload's shape and text limits without any state (PROTOCOL.md §4.3),
// in the same order as Go Validate. Never throws; reasons are fixed short texts.
export function validatePayload(p: unknown): Validation {
  if (!isObject(p)) return { ok: false, reason: "payload is not an object" };
  if (p.v !== 1) return { ok: false, reason: "v must be 1" };
  if (typeof p.type !== "string" || !KNOWN_TYPES.has(p.type)) {
    return { ok: false, reason: "unknown event type" };
  }
  if (typeof p.by !== "string" || !validMemberId(p.by)) return { ok: false, reason: "bad by" };
  if (!isInt(p.at, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, reason: "at out of range" };
  if (!isObject(p.data)) return { ok: false, reason: "data is not an object" };
  const reason = checkData(p.type, p.data);
  if (reason !== null) return { ok: false, reason };
  return { ok: true, payload: { v: 1, type: p.type, by: p.by, at: p.at, data: p.data } };
}

// checkData checks the fields of one event type.
function checkData(type: string, data: JsonObject): string | null {
  switch (type) {
    case "room.created":
      return reqText(data, "name", MAX_ROOM_NAME) ?? checkFirstColumns(data);
    case "room.renamed":
      return reqText(data, "name", MAX_ROOM_NAME);
    case "member.joined":
      return checkMemberId(data) ?? reqText(data, "name", MAX_MEMBER_NAME) ?? checkEnum(data, "kind", MEMBER_KINDS);
    case "member.renamed":
      return checkMemberId(data) ?? reqText(data, "name", MAX_MEMBER_NAME);
    case "column.created":
      return checkIds(data, "columnId") ?? reqText(data, "title", MAX_COLUMN_TITLE) ?? checkAfter(data);
    case "column.moved":
      return checkIds(data, "columnId") ?? checkAfter(data);
    case "column.renamed":
      return checkIds(data, "columnId") ?? reqText(data, "title", MAX_COLUMN_TITLE);
    case "column.updated":
      return checkIds(data, "columnId") ?? checkColumnSettings(data);
    case "column.deleted":
      return checkIds(data, "columnId");
    case "card.created":
      return checkIds(data, "cardId", "columnId") ?? reqText(data, "title", MAX_CARD_TITLE) ?? checkAfter(data);
    case "card.moved":
      return checkIds(data, "cardId", "columnId") ?? checkAfter(data);
    case "card.updated":
      return checkIds(data, "cardId") ?? checkCardFields(data);
    case "card.archived":
    case "card.restored":
    case "card.deleted":
      return checkIds(data, "cardId");
    case "checklist.added":
      return checkIds(data, "cardId", "itemId") ?? reqText(data, "text", MAX_CHECKLIST_ITEM) ?? checkAfter(data);
    case "checklist.updated":
      return checkIds(data, "cardId", "itemId") ?? checkItemFields(data);
    case "checklist.moved":
      return checkIds(data, "cardId", "itemId") ?? checkAfter(data);
    case "checklist.deleted":
      return checkIds(data, "cardId", "itemId");
    case "comment.added":
    case "comment.edited":
      // The text is stored unchanged; only the limit check uses the trimmed length (§4.3).
      return checkIds(data, "cardId", "commentId") ?? reqText(data, "text", MAX_COMMENT);
    case "comment.deleted":
      return checkIds(data, "cardId", "commentId");
    case "card.assigned":
    case "card.unassigned":
      // memberId may be "ai" (any agent), a member id, or an API token's tok_ member (§1).
      return checkIds(data, "cardId") ?? (data.memberId === "ai" ? null : checkMemberId(data));
    case "label.created":
      return checkIds(data, "labelId") ?? reqText(data, "name", MAX_LABEL_NAME) ?? checkEnum(data, "color", LABEL_COLOR_SET);
    case "label.updated":
      return checkIds(data, "labelId") ?? checkLabelFields(data);
    case "label.deleted":
      return checkIds(data, "labelId");
    case "card.labeled":
    case "card.unlabeled":
      return checkIds(data, "cardId", "labelId");
    case "link.added":
      return checkIds(data, "cardId", "linkId") ?? checkLinkFields(data);
    case "link.deleted":
      return checkIds(data, "cardId", "linkId");
    case "dependency.added":
    case "dependency.removed":
      return checkIds(data, "cardId", "blockedBy");
  }
  return null;
}

// checkFirstColumns checks the columns a room starts with.
function checkFirstColumns(data: JsonObject): string | null {
  if (!has(data, "columns")) return "missing columns";
  const cols = data.columns;
  if (!Array.isArray(cols) || cols.length < 1) return "columns must be a non-empty array";
  const seen = new Set<unknown>();
  for (const c of cols) {
    if (!isObject(c)) return "column is not an object";
    if (checkIds(c, "columnId") !== null || seen.has(c.columnId)) return "bad or duplicate columnId";
    seen.add(c.columnId);
    const title = reqText(c, "title", MAX_COLUMN_TITLE);
    if (title !== null) return title;
    if (typeof c.done !== "boolean") return "column done must be a bool";
  }
  return null;
}

function checkColumnSettings(data: JsonObject): string | null {
  if (!has(data, "done") && !has(data, "limit")) return "column.updated needs done or limit";
  if (has(data, "done") && typeof data.done !== "boolean") return "done must be a bool";
  if (has(data, "limit") && data.limit !== null && !isInt(data.limit, 1, MAX_COLUMN_LIMIT)) return "bad limit";
  return null;
}

function checkCardFields(data: JsonObject): string | null {
  if (!["title", "description", "priority", "startDate", "dueDate"].some((key) => has(data, key))) {
    return "card.updated needs at least one field";
  }
  const { startDate, dueDate } = data;
  return (
    (has(data, "title") ? checkText(data.title, "title", MAX_CARD_TITLE) : null) ??
    (has(data, "description") ? checkText(data.description, "description", MAX_DESCRIPTION, false) : null) ??
    (has(data, "priority") ? checkEnum(data, "priority", PRIORITIES) : null) ??
    checkDate(data, "startDate") ??
    checkDate(data, "dueDate") ??
    (typeof startDate === "string" && typeof dueDate === "string" && startDate > dueDate ? "start after due" : null)
  );
}

function checkItemFields(data: JsonObject): string | null {
  if (!has(data, "text") && !has(data, "done")) return "checklist.updated needs text or done";
  const text = has(data, "text") ? checkText(data.text, "text", MAX_CHECKLIST_ITEM) : null;
  return text ?? (has(data, "done") && typeof data.done !== "boolean" ? "done must be a bool" : null);
}

function checkLabelFields(data: JsonObject): string | null {
  if (!has(data, "name") && !has(data, "color")) return "label.updated needs name or color";
  if (has(data, "name") && checkText(data.name, "name", MAX_LABEL_NAME) !== null) return "bad name";
  return has(data, "color") ? checkEnum(data, "color", LABEL_COLOR_SET) : null;
}

function checkLinkFields(data: JsonObject): string | null {
  // The stored form is the trimmed URL and title; the title may be empty (P2-11).
  if (typeof data.url !== "string" || !isLinkUrl(data.url)) return "bad url";
  if (!has(data, "title")) return "missing title";
  return checkText(data.title, "title", MAX_LINK_TITLE, false) === null ? null : "bad title";
}
