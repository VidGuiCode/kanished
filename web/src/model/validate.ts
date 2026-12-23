// Payload validation (PROTOCOL.md §4.3), a port of Go internal/events/validate.go. Never throws;
// the reason is a fixed short text and never contains user text.
import { isCalendarDate } from "./dates";
import { wellFormed } from "./json";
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

// isPlainObject reports whether v is a non-null, non-array object.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// has reports whether data has the key (absent and null are different).
function has(data: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(data, key);
}

// isInt reports whether v is a finite integer in [lo, hi].
function isInt(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
}

// checkText validates a text field: after trimming it must be non-empty when required and within
// max code points. Returns the stored form (trimmed when storeTrimmed).
function checkText(
  v: unknown,
  name: string,
  max: number,
  required: boolean,
  storeTrimmed: boolean,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof v !== "string") return { ok: false, reason: `${name} must be a string` };
  const t = trimAscii(v);
  if (required && t === "") return { ok: false, reason: `${name} is empty` };
  if (codePoints(t) > max) return { ok: false, reason: `${name} too long` };
  return { ok: true, value: storeTrimmed ? t : v };
}

// reqText validates a required non-empty text field within max code points.
function reqText(
  data: Record<string, unknown>,
  key: string,
  max: number,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (!has(data, key)) return { ok: false, reason: `missing ${key}` };
  return checkText(data[key], key, max, true, true);
}

// idField validates a required id field.
function idField(data: Record<string, unknown>, key: string, member: boolean): string | null {
  const v = data[key];
  if (typeof v !== "string") return null;
  if (member ? !validMemberId(v) : !validShortId(v)) return null;
  return v;
}

// afterField validates the required "after" key: null or an id. Returns the id or null (JSON
// null); undefined means invalid.
function afterField(data: Record<string, unknown>): string | null | undefined {
  if (!has(data, "after")) return undefined;
  const v = data.after;
  if (v === null) return null;
  if (typeof v !== "string" || !validShortId(v)) return undefined;
  return v;
}

// enumField validates a required string enum field.
function enumField(data: Record<string, unknown>, key: string, allowed: ReadonlySet<string>): string | null {
  const v = data[key];
  if (typeof v !== "string" || !allowed.has(v)) return null;
  return v;
}

// dateField validates an optional date field: null or a Date string.
function dateField(data: Record<string, unknown>, key: string): string | null | undefined {
  if (!has(data, key)) return undefined;
  const v = data[key];
  if (v === null) return null;
  if (typeof v !== "string" || !validDate(v)) return undefined;
  return v;
}

// validatePayload checks a payload's shape and text limits without any state (PROTOCOL.md §4.3),
// in the same order as Go Validate. Never throws; reasons are fixed short texts.
export function validatePayload(p: unknown): Validation {
  if (!isPlainObject(p)) return { ok: false, reason: "payload is not an object" };
  if (p.v !== 1) return { ok: false, reason: "v must be 1" };
  if (typeof p.type !== "string" || !KNOWN_TYPES.has(p.type)) {
    return { ok: false, reason: "unknown event type" };
  }
  if (typeof p.by !== "string" || !validMemberId(p.by)) return { ok: false, reason: "bad by" };
  if (!isInt(p.at, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, reason: "at out of range" };
  if (!isPlainObject(p.data)) return { ok: false, reason: "data is not an object" };
  const data = p.data;
  const type = p.type;

  switch (type) {
    case "room.created": {
      const name = reqText(data, "name", MAX_ROOM_NAME);
      if (!name.ok) return name;
      if (!has(data, "columns")) return { ok: false, reason: "missing columns" };
      const cols = data.columns;
      if (!Array.isArray(cols) || cols.length < 1) return { ok: false, reason: "columns must be a non-empty array" };
      const seen = new Set<string>();
      for (const c of cols) {
        if (!isPlainObject(c)) return { ok: false, reason: "column is not an object" };
        const id = idField(c, "columnId", false);
        if (id === null || seen.has(id)) return { ok: false, reason: "bad or duplicate columnId" };
        seen.add(id);
        const title = reqText(c, "title", MAX_COLUMN_TITLE);
        if (!title.ok) return title;
        if (typeof c.done !== "boolean") return { ok: false, reason: "column done must be a bool" };
      }
      break;
    }
    case "room.renamed": {
      const r = reqText(data, "name", MAX_ROOM_NAME);
      if (!r.ok) return r;
      break;
    }
    case "member.joined": {
      if (idField(data, "memberId", true) === null) return { ok: false, reason: "bad memberId" };
      const name = reqText(data, "name", MAX_MEMBER_NAME);
      if (!name.ok) return name;
      if (enumField(data, "kind", MEMBER_KINDS) === null) return { ok: false, reason: "bad kind" };
      break;
    }
    case "member.renamed": {
      if (idField(data, "memberId", true) === null) return { ok: false, reason: "bad memberId" };
      const name = reqText(data, "name", MAX_MEMBER_NAME);
      if (!name.ok) return name;
      break;
    }
    case "column.created":
    case "column.moved": {
      if (idField(data, "columnId", false) === null) return { ok: false, reason: "bad columnId" };
      if (type === "column.created") {
        const title = reqText(data, "title", MAX_COLUMN_TITLE);
        if (!title.ok) return title;
      }
      if (afterField(data) === undefined) return { ok: false, reason: "bad after" };
      break;
    }
    case "column.renamed": {
      if (idField(data, "columnId", false) === null) return { ok: false, reason: "bad columnId" };
      const title = reqText(data, "title", MAX_COLUMN_TITLE);
      if (!title.ok) return title;
      break;
    }
    case "column.updated": {
      if (idField(data, "columnId", false) === null) return { ok: false, reason: "bad columnId" };
      if (!has(data, "done") && !has(data, "limit")) {
        return { ok: false, reason: "column.updated needs done or limit" };
      }
      if (has(data, "done") && typeof data.done !== "boolean") {
        return { ok: false, reason: "done must be a bool" };
      }
      if (has(data, "limit") && data.limit !== null && !isInt(data.limit, 1, MAX_COLUMN_LIMIT)) {
        return { ok: false, reason: "bad limit" };
      }
      break;
    }
    case "column.deleted": {
      if (idField(data, "columnId", false) === null) return { ok: false, reason: "bad columnId" };
      break;
    }
    case "card.created":
    case "card.moved": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "columnId", false) === null) return { ok: false, reason: "bad columnId" };
      if (type === "card.created") {
        const title = reqText(data, "title", MAX_CARD_TITLE);
        if (!title.ok) return title;
      }
      if (afterField(data) === undefined) return { ok: false, reason: "bad after" };
      break;
    }
    case "card.updated": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      let n = 0;
      if (has(data, "title")) {
        n++;
        const t = checkText(data.title, "title", MAX_CARD_TITLE, true, true);
        if (!t.ok) return t;
      }
      if (has(data, "description")) {
        n++;
        if (typeof data.description !== "string") return { ok: false, reason: "description must be a string" };
        if (codePoints(trimAscii(data.description)) > MAX_DESCRIPTION) {
          return { ok: false, reason: "description too long" };
        }
      }
      if (has(data, "priority")) {
        n++;
        if (enumField(data, "priority", PRIORITIES) === null) return { ok: false, reason: "bad priority" };
      }
      let start: string | null | undefined;
      let due: string | null | undefined;
      if (has(data, "startDate")) {
        n++;
        start = dateField(data, "startDate");
        if (start === undefined) return { ok: false, reason: "bad startDate" };
      }
      if (has(data, "dueDate")) {
        n++;
        due = dateField(data, "dueDate");
        if (due === undefined) return { ok: false, reason: "bad dueDate" };
      }
      if (n === 0) return { ok: false, reason: "card.updated needs at least one field" };
      if (start != null && due != null && start > due) {
        return { ok: false, reason: "start after due" };
      }
      break;
    }
    case "card.archived":
    case "card.restored":
    case "card.deleted": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      break;
    }
    case "checklist.added": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "itemId", false) === null) return { ok: false, reason: "bad itemId" };
      const text = reqText(data, "text", MAX_CHECKLIST_ITEM);
      if (!text.ok) return text;
      if (afterField(data) === undefined) return { ok: false, reason: "bad after" };
      break;
    }
    case "checklist.updated": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "itemId", false) === null) return { ok: false, reason: "bad itemId" };
      let n = 0;
      if (has(data, "text")) {
        n++;
        const t = checkText(data.text, "text", MAX_CHECKLIST_ITEM, true, true);
        if (!t.ok) return t;
      }
      if (has(data, "done")) {
        n++;
        if (typeof data.done !== "boolean") return { ok: false, reason: "done must be a bool" };
      }
      if (n === 0) return { ok: false, reason: "checklist.updated needs text or done" };
      break;
    }
    case "checklist.moved": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "itemId", false) === null) return { ok: false, reason: "bad itemId" };
      if (afterField(data) === undefined) return { ok: false, reason: "bad after" };
      break;
    }
    case "checklist.deleted": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "itemId", false) === null) return { ok: false, reason: "bad itemId" };
      break;
    }
    case "comment.added":
    case "comment.edited": {
      // The text is stored unchanged; only the limit check uses the trimmed length (§4.3).
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "commentId", false) === null) return { ok: false, reason: "bad commentId" };
      if (!has(data, "text")) return { ok: false, reason: "missing text" };
      {
        const t = checkText(data.text, "text", MAX_COMMENT, true, false);
        if (!t.ok) return t;
      }
      break;
    }
    case "comment.deleted": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "commentId", false) === null) return { ok: false, reason: "bad commentId" };
      break;
    }
    case "card.assigned":
    case "card.unassigned": {
      // memberId may be "ai" (any agent), a member id, or an API token's tok_ member (§1).
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      const m = data.memberId;
      if (m !== "ai" && !validMemberId(typeof m === "string" ? m : "")) {
        return { ok: false, reason: "bad memberId" };
      }
      break;
    }
    case "label.created": {
      if (idField(data, "labelId", false) === null) return { ok: false, reason: "bad labelId" };
      const name = reqText(data, "name", MAX_LABEL_NAME);
      if (!name.ok) return name;
      if (enumField(data, "color", LABEL_COLOR_SET) === null) return { ok: false, reason: "bad color" };
      break;
    }
    case "label.updated": {
      if (idField(data, "labelId", false) === null) return { ok: false, reason: "bad labelId" };
      let n = 0;
      if (has(data, "name")) {
        n++;
        if (!checkText(data.name, "name", MAX_LABEL_NAME, true, true).ok) {
          return { ok: false, reason: "bad name" };
        }
      }
      if (has(data, "color")) {
        n++;
        if (enumField(data, "color", LABEL_COLOR_SET) === null) return { ok: false, reason: "bad color" };
      }
      if (n === 0) return { ok: false, reason: "label.updated needs name or color" };
      break;
    }
    case "label.deleted": {
      if (idField(data, "labelId", false) === null) return { ok: false, reason: "bad labelId" };
      break;
    }
    case "card.labeled":
    case "card.unlabeled": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "labelId", false) === null) return { ok: false, reason: "bad labelId" };
      break;
    }
    case "link.added": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "linkId", false) === null) return { ok: false, reason: "bad linkId" };
      if (typeof data.url !== "string" || !isLinkUrl(data.url)) return { ok: false, reason: "bad url" };
      // title: the key must be present; "" is allowed; 0–200 code points.
      if (!has(data, "title")) return { ok: false, reason: "missing title" };
      if (!checkText(data.title, "title", MAX_LINK_TITLE, false, true).ok) {
        return { ok: false, reason: "bad title" };
      }
      break;
    }
    case "link.deleted": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "linkId", false) === null) return { ok: false, reason: "bad linkId" };
      break;
    }
    case "dependency.added":
    case "dependency.removed": {
      if (idField(data, "cardId", false) === null) return { ok: false, reason: "bad cardId" };
      if (idField(data, "blockedBy", false) === null) return { ok: false, reason: "bad blockedBy" };
      break;
    }
  }
  return {
    ok: true,
    payload: { v: 1, type, by: p.by as string, at: p.at as number, data },
  };
}
