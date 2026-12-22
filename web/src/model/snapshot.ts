// Snapshot (de)serialisation (PROTOCOL.md §6.3). The snapshot plaintext is exactly the canonical
// board state JSON (§5), UTF-8, sealed with purpose "snapshot" (§3). parseSnapshotState is a full
// check — shape (§5) and content (§6.3): any mismatch returns null and the caller falls back to
// loading from the events.
import { MAX_AUDIT, MAX_HISTORY_PER_CARD, withLimits } from "./reducer";
import { isCalendarDate } from "./dates";
import { parseJson } from "./json";
import { isLinkUrl } from "./links";
import { labelKey } from "./labels";
import { emptyRecord, getOwn } from "./records";
import {
  LABEL_COLORS,
  MAX_CARD_TITLE,
  MAX_CHECKLIST_ITEM,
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
import type {
  AuditEntry,
  BoardState,
  Card,
  CardLink,
  ChecklistItem,
  Column,
  Comment,
  HistoryEntry,
  Label,
  Limits,
  Member,
} from "./types";
import { codePoints, trimAscii, validMemberId, validShortId } from "./validate";

// MAX_SNAPSHOT_TEXT is the size guard for parseSnapshotState: the server accepts request bodies up
// to 8 MiB (§6.1), so a longer plaintext can never have been stored.
export const MAX_SNAPSHOT_TEXT = 8 * 1024 * 1024;

// serializeState returns the canonical JSON of the state. The hidden limits symbol is
// non-enumerable, so JSON.stringify drops it (like Go's unexported field).
export function serializeState(state: BoardState): string {
  return JSON.stringify(state);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStr(v: unknown): v is string {
  return typeof v === "string";
}

function isBool(v: unknown): v is boolean {
  return typeof v === "boolean";
}

// isInt reports an integer a double holds exactly (|v| <= 2^53 - 1), like Go's asInt.
function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

// MAX_TIME is the last millisecond a JavaScript Date can hold.
const MAX_TIME = 8_640_000_000_000_000;

// isTime reports a time of the state (§6.3): 0 to MAX_TIME, so every view can show it.
function isTime(v: unknown): v is number {
  return isInt(v) && v >= 0 && v <= MAX_TIME;
}

function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr);
}

// hasExactlyKeys reports whether v has exactly the given own keys.
function hasExactlyKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const ks = Object.keys(v);
  return ks.length === keys.length && keys.every((k) => k in v);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// isDateOrNull checks a §5 date: null or YYYY-MM-DD with a plausible month and day.
function isDateOrNull(v: unknown): v is string | null {
  if (v === null) return true;
  if (!isStr(v) || !DATE_RE.test(v)) return false;
  const month = Number(v.slice(5, 7));
  const day = Number(v.slice(8, 10));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function parseMember(v: unknown): Member | null {
  if (!isObj(v) || !hasExactlyKeys(v, ["name", "kind"])) return null;
  if (!isStr(v.name) || !isStr(v.kind) || !MEMBER_KINDS.has(v.kind)) return null;
  return { name: v.name, kind: v.kind as Member["kind"] };
}

function parseLabel(v: unknown): Label | null {
  if (!isObj(v) || !hasExactlyKeys(v, ["name", "color"])) return null;
  if (!isStr(v.name) || !isStr(v.color)) return null;
  return { name: v.name, color: v.color as Label["color"] };
}

function parseColumn(v: unknown): Column | null {
  if (!isObj(v) || !hasExactlyKeys(v, ["columnId", "title", "done", "limit", "cards"])) return null;
  if (!isStr(v.columnId) || !isStr(v.title) || !isBool(v.done) || !isStrArray(v.cards)) return null;
  if (v.limit !== null && (!isInt(v.limit) || v.limit < 1 || v.limit > 999)) return null;
  return { columnId: v.columnId, title: v.title, done: v.done, limit: v.limit, cards: v.cards };
}

function parseChecklistItem(v: unknown): v is ChecklistItem {
  return isObj(v) && hasExactlyKeys(v, ["itemId", "text", "done"]) && isStr(v.itemId) && isStr(v.text) && isBool(v.done);
}

function parseComment(v: unknown): v is Comment {
  return (
    isObj(v) &&
    hasExactlyKeys(v, ["commentId", "by", "at", "text", "edited"]) &&
    isStr(v.commentId) &&
    isStr(v.by) &&
    isTime(v.at) &&
    isStr(v.text) &&
    isBool(v.edited)
  );
}

function parseCardLink(v: unknown): v is Card["links"][number] {
  return isObj(v) && hasExactlyKeys(v, ["linkId", "url", "title"]) && isStr(v.linkId) && isStr(v.url) && isStr(v.title);
}

// actorId follows PROTOCOL §6.3: `by` is a member id of §1 (a token's member included) or "ai".
function actorId(v: unknown): boolean {
  return typeof v === "string" && (validMemberId(v) || v === "ai");
}

// recordId follows PROTOCOL §6.3: cardId and columnId are record ids of §1 when present.
function recordId(v: unknown): boolean {
  return typeof v === "string" && validShortId(v);
}

// parseHistoryEntry checks the fields of §5; cardId and columnId are optional context fields and
// must be record ids when present, with no other keys.
function parseHistoryEntry(v: unknown): v is HistoryEntry {
  if (!isObj(v)) return false;
  for (const k of Object.keys(v)) {
    if (k !== "seq" && k !== "type" && k !== "by" && k !== "at" && k !== "cardId" && k !== "columnId") return false;
  }
  if (!isInt(v.seq) || v.seq < 1 || !isStr(v.type) || !actorId(v.by) || !isTime(v.at)) return false;
  if (v.cardId !== undefined && !recordId(v.cardId)) return false;
  if (v.columnId !== undefined && !recordId(v.columnId)) return false;
  return true;
}

function parseAuditEntry(v: unknown): v is AuditEntry {
  if (!isObj(v)) return false;
  for (const k of Object.keys(v)) {
    if (k !== "seq" && k !== "type" && k !== "by" && k !== "at" && k !== "actor" && k !== "cardId" && k !== "columnId") {
      return false;
    }
  }
  if (!isInt(v.seq) || v.seq < 1 || !isStr(v.type) || !actorId(v.by) || !isTime(v.at)) return false;
  if (!isStr(v.actor)) return false;
  if (v.cardId !== undefined && !recordId(v.cardId)) return false;
  if (v.columnId !== undefined && !recordId(v.columnId)) return false;
  return true;
}

function parseCard(v: unknown): Card | null {
  if (
    !isObj(v) ||
    !hasExactlyKeys(v, [
      "title",
      "description",
      "columnId",
      "archived",
      "priority",
      "startDate",
      "dueDate",
      "assignees",
      "labels",
      "checklist",
      "comments",
      "links",
      "blockedBy",
      "createdBy",
      "createdAt",
      "history",
    ])
  ) {
    return null;
  }
  if (!isStr(v.title) || !isStr(v.description) || !isStr(v.columnId) || !isBool(v.archived)) return null;
  if (!isStr(v.priority) || !PRIORITIES.has(v.priority)) return null;
  if (!isDateOrNull(v.startDate) || !isDateOrNull(v.dueDate)) return null;
  if (!isStrArray(v.assignees) || !isStrArray(v.labels) || !isStrArray(v.blockedBy)) return null;
  if (!Array.isArray(v.checklist) || !v.checklist.every(parseChecklistItem)) return null;
  if (!Array.isArray(v.comments) || !v.comments.every(parseComment)) return null;
  if (!Array.isArray(v.links) || !v.links.every(parseCardLink)) return null;
  if (!isStr(v.createdBy) || !isTime(v.createdAt)) return null;
  if (!Array.isArray(v.history) || !v.history.every(parseHistoryEntry)) return null;
  return v as unknown as Card;
}

const LABEL_COLOR_SET: ReadonlySet<string> = new Set(LABEL_COLORS);

// trimmedText reports whether s has no ASCII whitespace at its ends and 1..max code points — the
// form the reducer stores for every required text.
function trimmedText(s: string, max: number): boolean {
  return trimAscii(s) === s && s !== "" && codePoints(s) <= max;
}

// trimmedWithin reports the same without the non-empty part: the room name may be "".
function trimmedWithin(s: string, max: number): boolean {
  return trimAscii(s) === s && codePoints(s) <= max;
}

// dateOrNull reports whether v is null or a calendar date (PROTOCOL.md §1 "Date").
function dateOrNull(v: string | null): boolean {
  return v === null || isCalendarDate(v);
}

// assigneeListOK reports whether every entry is "ai" or a member of this state, without duplicates.
function assigneeListOK(state: BoardState, list: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const a of list) {
    if (a !== "ai" && getOwn(state.members, a) === undefined) return false;
    if (seen.has(a)) return false;
    seen.add(a);
  }
  return true;
}

// labelListOK reports whether every id is a label of this state, without duplicates.
function labelListOK(state: BoardState, list: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const id of list) {
    if (getOwn(state.labels, id) === undefined) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// blockerListOK reports whether every id is a card of this state other than cardId itself, without
// duplicates.
function blockerListOK(state: BoardState, cardId: string, list: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const id of list) {
    if (id === cardId || getOwn(state.cards, id) === undefined) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// checklistOK reports whether the items carry a valid id, are unique in the card and hold trimmed,
// non-empty text within the limit.
function checklistOK(items: readonly ChecklistItem[]): boolean {
  const seen = new Set<string>();
  for (const it of items) {
    if (!validShortId(it.itemId) || seen.has(it.itemId)) return false;
    seen.add(it.itemId);
    if (!trimmedText(it.text, MAX_CHECKLIST_ITEM)) return false;
  }
  return true;
}

// commentsOK reports valid unique ids, a member id as author, and 1..MAX_COMMENT code points after
// trimming (the stored text keeps its own whitespace).
function commentsOK(items: readonly Comment[]): boolean {
  const seen = new Set<string>();
  for (const c of items) {
    if (!validShortId(c.commentId) || seen.has(c.commentId)) return false;
    seen.add(c.commentId);
    if (!validMemberId(c.by)) return false;
    const n = codePoints(trimAscii(c.text));
    if (n < 1 || n > MAX_COMMENT) return false;
  }
  return true;
}

// linksOK reports valid unique ids, a trimmed link URL that passes the link rule, and a trimmed
// title within the limit.
function linksOK(items: readonly CardLink[]): boolean {
  const seen = new Set<string>();
  for (const l of items) {
    if (!validShortId(l.linkId) || seen.has(l.linkId)) return false;
    seen.add(l.linkId);
    if (trimAscii(l.url) !== l.url || !isLinkUrl(l.url)) return false;
    if (!trimmedWithin(l.title, MAX_LINK_TITLE)) return false;
  }
  return true;
}

// checkStateRules reports whether the content follows the rules the reducer guarantees
// (PROTOCOL.md §6.3). Any edit credential may store a snapshot, so a client refuses one the
// reducer could not have produced. Card and column counts are deliberately not checked: the limits
// may be lowered later and existing cards always stay (OQ-21, P2-FIX-11).
function checkStateRules(s: BoardState): boolean {
  if (!trimmedWithin(s.name, MAX_ROOM_NAME)) return false;

  for (const [id, m] of Object.entries(s.members)) {
    if (!validMemberId(id) || !trimmedText(m.name, MAX_MEMBER_NAME)) return false;
  }

  const keys = new Set<string>();
  for (const [id, l] of Object.entries(s.labels)) {
    if (!validShortId(id) || !trimmedText(l.name, MAX_LABEL_NAME)) return false;
    if (!LABEL_COLOR_SET.has(l.color)) return false;
    const key = labelKey(l.name);
    // Two names that differed only in a broken character are both U+FFFD once decoded. Snapshots
    // hold such labels from before the rule of §4.2, and their rooms must still open.
    if (keys.has(key) && !key.includes("\ufffd")) return false;
    keys.add(key);
  }

  for (const col of s.columns) {
    if (!validShortId(col.columnId) || !trimmedText(col.title, MAX_COLUMN_TITLE)) return false;
  }

  for (const [id, c] of Object.entries(s.cards)) {
    if (!validShortId(id) || !trimmedText(c.title, MAX_CARD_TITLE)) return false;
    if (codePoints(trimAscii(c.description)) > MAX_DESCRIPTION) return false;
    if (!validShortId(c.columnId) || !validMemberId(c.createdBy)) return false;
    if (!dateOrNull(c.startDate) || !dateOrNull(c.dueDate)) return false;
    if (c.startDate !== null && c.dueDate !== null && c.startDate > c.dueDate) return false;
    if (c.history.length > MAX_HISTORY_PER_CARD) return false;
    if (!assigneeListOK(s, c.assignees)) return false;
    if (!labelListOK(s, c.labels)) return false;
    if (!blockerListOK(s, id, c.blockedBy)) return false;
    if (!checklistOK(c.checklist) || !commentsOK(c.comments) || !linksOK(c.links)) return false;
  }

  return s.audit.length <= MAX_AUDIT;
}

// parseSnapshotState parses and fully validates a snapshot plaintext (PROTOCOL.md §5). Any
// mismatch — bad JSON, a missing or extra key, a wrong type, a broken cross-reference, content
// the reducer could not have produced (§6.3) — returns null. The returned state carries the given
// limits (the hidden symbol is not serialised).
export function parseSnapshotState(text: string, limits: Limits): BoardState | null {
  if (typeof text !== "string" || text.length > MAX_SNAPSHOT_TEXT) return null;
  const raw = parseJson(text);
  if (!isObj(raw)) return null;
  if (!hasExactlyKeys(raw, ["name", "members", "columns", "cards", "labels", "audit", "lastSeq", "ignored"])) {
    return null;
  }
  if (!isStr(raw.name)) return null;
  if (!isInt(raw.lastSeq) || raw.lastSeq < 1) return null;
  if (!isInt(raw.ignored) || raw.ignored < 0) return null;

  if (!isObj(raw.members)) return null;
  const members: Record<string, Member> = emptyRecord();
  for (const [id, m] of Object.entries(raw.members)) {
    const pm = parseMember(m);
    if (pm === null) return null;
    members[id] = pm;
  }

  if (!isObj(raw.labels)) return null;
  const labels: Record<string, Label> = emptyRecord();
  for (const [id, l] of Object.entries(raw.labels)) {
    const pl = parseLabel(l);
    if (pl === null) return null;
    labels[id] = pl;
  }

  if (!Array.isArray(raw.columns)) return null;
  const columns: Column[] = [];
  const columnIds = new Set<string>();
  for (const c of raw.columns) {
    const pc = parseColumn(c);
    if (pc === null || columnIds.has(pc.columnId)) return null;
    columnIds.add(pc.columnId);
    columns.push(pc);
  }

  if (!isObj(raw.cards)) return null;
  const cards: Record<string, Card> = emptyRecord();
  for (const [id, c] of Object.entries(raw.cards)) {
    const pc = parseCard(c);
    if (pc === null) return null;
    cards[id] = pc;
  }

  if (!Array.isArray(raw.audit) || !raw.audit.every(parseAuditEntry)) return null;

  // Cross-references: a card listed in a column must exist, must not be archived, must be listed
  // in exactly one column and must name that column; a non-archived card must be listed.
  const listedIn = new Map<string, string>();
  for (const col of columns) {
    for (const cardId of col.cards) {
      const card = getOwn(cards, cardId);
      if (card === undefined || card.archived) return null;
      if (listedIn.has(cardId)) return null;
      if (card.columnId !== col.columnId) return null;
      listedIn.set(cardId, col.columnId);
    }
  }
  for (const [cardId, card] of Object.entries(cards)) {
    if (!card.archived && !listedIn.has(cardId)) return null;
  }

  const state: BoardState = {
    name: raw.name,
    members,
    columns,
    cards,
    labels,
    audit: raw.audit as AuditEntry[],
    lastSeq: raw.lastSeq,
    ignored: raw.ignored,
  };
  if (!checkStateRules(state)) return null;
  return withLimits(state, limits);
}
