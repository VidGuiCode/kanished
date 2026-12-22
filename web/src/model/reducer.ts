// The pure board reducer (PROTOCOL.md §4.5), a port of Go internal/events/apply.go. apply never
// mutates its input: it returns a new state that shares only the unchanged parts (copy-on-write).
// A replay of many events copies the board once (draftOf) and applies them to that copy
// (applyToDraft); a copy per event would make loading a room cost the square of its cards.
// Never throws — a caught exception counts as ignored.
import type {
  AuditEntry,
  BoardState,
  Card,
  ChecklistItem,
  Column,
  Envelope,
  HistoryEntry,
  Label,
  Limits,
  Payload,
} from "./types";
import {
  ACTOR_LINK_EDIT,
  ACTOR_LINK_OWNER,
  ACTOR_TOKEN_PREFIX,
  T_CARD_ARCHIVED,
  T_CARD_ASSIGNED,
  T_CARD_CREATED,
  T_CARD_DELETED,
  T_CARD_LABELED,
  T_CARD_MOVED,
  T_CARD_RESTORED,
  T_CARD_UNASSIGNED,
  T_CARD_UNLABELED,
  T_CARD_UPDATED,
  T_LABEL_CREATED,
  T_LABEL_DELETED,
  T_LABEL_UPDATED,
  T_CHECKLIST_ADDED,
  T_CHECKLIST_DELETED,
  T_CHECKLIST_MOVED,
  T_CHECKLIST_UPDATED,
  T_COMMENT_ADDED,
  T_COMMENT_DELETED,
  T_COMMENT_EDITED,
  T_LINK_ADDED,
  T_LINK_DELETED,
  T_DEPENDENCY_ADDED,
  T_DEPENDENCY_REMOVED,
  T_COLUMN_CREATED,
  T_COLUMN_DELETED,
  T_COLUMN_MOVED,
  T_COLUMN_RENAMED,
  T_COLUMN_UPDATED,
  T_MEMBER_JOINED,
  T_MEMBER_RENAMED,
  T_ROOM_CREATED,
  T_ROOM_RENAMED,
} from "./types";
import { labelKey } from "./labels";
import { wouldCreateCycle } from "./dependencies";
import { copyRecord, emptyRecord, getOwn } from "./records";
import { SHORT_ID_RE, TOKEN_MEMBER_ID_RE, trimAscii, validatePayload } from "./validate";

export const DEFAULT_LIMITS: Limits = { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20 };
export const MAX_HISTORY_PER_CARD = 100;
export const MAX_AUDIT = 2000;

// LIMITS stores the room limits on a state as a non-enumerable symbol, so JSON.stringify and
// toEqual ignore it (like Go's unexported field).
const LIMITS = Symbol("limits");

type WithLimits = { [LIMITS]?: Limits };

// limitsOf returns the state's room limits, or the defaults.
export function limitsOf(state: BoardState): Limits {
  return (state as unknown as WithLimits)[LIMITS] ?? DEFAULT_LIMITS;
}

// withLimits returns a shallow copy of state carrying the given limits as the hidden symbol. Used
// when a snapshot is parsed: the symbol is not serialised, so it is re-attached from the room info.
export function withLimits(state: BoardState, limits: Limits): BoardState {
  const next: BoardState = { ...state };
  Object.defineProperty(next, LIMITS, { value: normalizeLimits(limits), enumerable: false });
  return next;
}

// initialState returns an empty board state; zero, negative or missing limit values mean the
// defaults.
export function initialState(limits?: Partial<Limits>): BoardState {
  const s: BoardState = {
    name: "",
    members: emptyRecord(),
    columns: [],
    cards: emptyRecord(),
    labels: emptyRecord(),
    audit: [],
    lastSeq: 0,
    ignored: 0,
  };
  Object.defineProperty(s, LIMITS, { value: normalizeLimits(limits), enumerable: false });
  return s;
}

function normalizeLimits(l?: Partial<Limits>): Limits {
  return {
    maxCardsPerRoom:
      typeof l?.maxCardsPerRoom === "number" && l.maxCardsPerRoom > 0
        ? l.maxCardsPerRoom
        : DEFAULT_LIMITS.maxCardsPerRoom,
    maxColumnsPerBoard:
      typeof l?.maxColumnsPerBoard === "number" && l.maxColumnsPerBoard > 0
        ? l.maxColumnsPerBoard
        : DEFAULT_LIMITS.maxColumnsPerBoard,
  };
}

// draftOf returns a copy of the state for applyToDraft: its top level and its collections (members,
// columns, cards, labels, audit) are its own, while the cards, members and labels in them are
// shared and therefore replaced, never changed. The board records are copied with copyRecord: a
// spread would give them Object.prototype again.
export function draftOf(s: BoardState): BoardState {
  const next: BoardState = {
    ...s,
    members: copyRecord(s.members),
    columns: s.columns.map((c) => ({ ...c, cards: [...c.cards] })),
    cards: copyRecord(s.cards),
    labels: copyRecord(s.labels),
    audit: [...s.audit],
  };
  Object.defineProperty(next, LIMITS, { value: limitsOf(s), enumerable: false });
  return next;
}

// insertAfter inserts id into a new array per PROTOCOL.md §4.5 rule 5: after null at index 0,
// directly after the reference when found, at the end when the reference is missing.
export function insertAfter(list: readonly string[], id: string, after: string | null): string[] {
  let idx = 0;
  if (after !== null) {
    idx = list.length;
    const i = list.indexOf(after);
    if (i >= 0) idx = i + 1;
  }
  return [...list.slice(0, idx), id, ...list.slice(idx)];
}

// removeID returns a new array without id.
function removeID(list: readonly string[], id: string): string[] {
  return list.filter((v) => v !== id);
}

// at returns list[i]; the caller has checked the index exists. Inside apply a throw is caught
// and counted as ignored, so this is the never-panic-safe accessor.
function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new Error("index out of range");
  return v;
}

// columnIndex returns the index of the column with the id, or -1.
function columnIndex(s: BoardState, id: string): number {
  return s.columns.findIndex((c) => c.columnId === id);
}

// setColumn replaces the column with id by a mutated copy; false when it does not exist.
function setColumn(s: BoardState, id: string, mutate: (c: Column) => void): boolean {
  const i = columnIndex(s, id);
  if (i < 0) return false;
  const cur = at(s.columns, i);
  const nc: Column = { ...cur, cards: [...cur.cards] };
  mutate(nc);
  s.columns[i] = nc;
  return true;
}

// setCard replaces the card with id by a copy with the mutation applied; false when missing.
function setCard(s: BoardState, id: string, mutate: (c: Card) => void): boolean {
  const c = getOwn(s.cards, id);
  if (!c) return false;
  const nc: Card = { ...c, history: [...c.history] };
  mutate(nc);
  s.cards[id] = nc;
  return true;
}

// historyEntry builds an entry with the optional context fields set only when defined.
function historyEntry(env: Envelope, p: Payload, cardId?: string, columnId?: string): HistoryEntry {
  const e: HistoryEntry = { seq: env.seq, type: p.type, by: p.by, at: env.ts };
  if (cardId !== undefined) e.cardId = cardId;
  if (columnId !== undefined) e.columnId = columnId;
  return e;
}

// auditEntry builds an audit entry the same way.
function auditEntry(env: Envelope, p: Payload, cardId?: string, columnId?: string): AuditEntry {
  const e: AuditEntry = { seq: env.seq, type: p.type, by: p.by, actor: env.actor, at: env.ts };
  if (cardId !== undefined) e.cardId = cardId;
  if (columnId !== undefined) e.columnId = columnId;
  return e;
}

// pushCapped appends item to a copy of list and keeps the newest cap entries.
function pushCapped<T>(list: readonly T[], item: T, cap: number): T[] {
  const out = [...list, item];
  return out.length > cap ? out.slice(out.length - cap) : out;
}

// apply applies one event to the state in seq order (PROTOCOL.md §4.5). A duplicate seq returns
// the same state object with applied: false and changes nothing (not even ignored). An invalid
// event increments ignored. It never throws.
export function apply(
  state: BoardState,
  env: Envelope,
  payload: unknown,
): { state: BoardState; applied: boolean } {
  if (env.seq <= state.lastSeq) return { state, applied: false };
  const next = draftOf(state);
  return { applied: applyToDraft(next, env, payload), state: next };
}

// applyToDraft is apply on a state from draftOf that nobody else holds yet: it changes next itself
// and reports whether the event was applied. The caller must not show or keep next before its last
// event is applied.
export function applyToDraft(next: BoardState, env: Envelope, payload: unknown): boolean {
  if (env.seq <= next.lastSeq) return false;
  next.lastSeq = env.seq;
  const v = validatePayload(payload);
  if (!v.ok) {
    next.ignored += 1;
    return false;
  }
  const p = v.payload;
  if (!actorAllowed(env, p)) {
    next.ignored += 1;
    return false;
  }
  let cardID: string | undefined;
  let columnID: string | undefined;
  let ok = false;
  try {
    switch (p.type) {
      case T_ROOM_CREATED:
        ok = applyRoomCreated(next, env, p);
        break;
      case T_ROOM_RENAMED:
        ok = applyRoomRenamed(next, env, p);
        break;
      case T_MEMBER_JOINED:
        ok = applyMemberJoined(next, p);
        break;
      case T_MEMBER_RENAMED:
        ok = applyMemberRenamed(next, p);
        break;
      case T_COLUMN_CREATED:
        ({ ok, columnID } = applyColumnCreated(next, p));
        break;
      case T_COLUMN_RENAMED:
        ({ ok, columnID } = applyColumnRenamed(next, p));
        break;
      case T_COLUMN_MOVED:
        ({ ok, columnID } = applyColumnMoved(next, p));
        break;
      case T_COLUMN_UPDATED:
        ({ ok, columnID } = applyColumnUpdated(next, p));
        break;
      case T_COLUMN_DELETED:
        ({ ok, columnID } = applyColumnDeleted(next, env, p));
        break;
      case T_CARD_CREATED:
        ({ ok, cardID, columnID } = applyCardCreated(next, env, p));
        break;
      case T_CARD_MOVED:
        ({ ok, cardID, columnID } = applyCardMoved(next, env, p));
        break;
      case T_CARD_UPDATED:
        ({ ok, cardID } = applyCardUpdated(next, env, p));
        break;
      case T_CARD_ARCHIVED:
        ({ ok, cardID } = applyCardArchived(next, env, p));
        break;
      case T_CARD_RESTORED:
        ({ ok, cardID } = applyCardRestored(next, env, p));
        break;
      case T_CARD_DELETED:
        ({ ok, cardID } = applyCardDeleted(next, p));
        break;
      case T_CARD_ASSIGNED:
        ({ ok, cardID } = applyCardAssigned(next, env, p));
        break;
      case T_CARD_UNASSIGNED:
        ({ ok, cardID } = applyCardUnassigned(next, env, p));
        break;
      case T_LABEL_CREATED:
        ok = applyLabelCreated(next, p);
        break;
      case T_LABEL_UPDATED:
        ok = applyLabelUpdated(next, p);
        break;
      case T_LABEL_DELETED:
        ok = applyLabelDeleted(next, p);
        break;
      case T_CARD_LABELED:
        ({ ok, cardID } = applyCardLabeled(next, env, p));
        break;
      case T_CARD_UNLABELED:
        ({ ok, cardID } = applyCardUnlabeled(next, env, p));
        break;
      case T_LINK_ADDED:
        ({ ok, cardID } = applyLinkAdded(next, env, p));
        break;
      case T_LINK_DELETED:
        ({ ok, cardID } = applyLinkDeleted(next, env, p));
        break;
      case T_DEPENDENCY_ADDED:
        ({ ok, cardID } = applyDependencyAdded(next, env, p));
        break;
      case T_DEPENDENCY_REMOVED:
        ({ ok, cardID } = applyDependencyRemoved(next, env, p));
        break;
      case T_CHECKLIST_ADDED:
        ({ ok, cardID } = applyChecklistAdded(next, env, p));
        break;
      case T_CHECKLIST_UPDATED:
        ({ ok, cardID } = applyChecklistUpdated(next, env, p));
        break;
      case T_CHECKLIST_MOVED:
        ({ ok, cardID } = applyChecklistMoved(next, env, p));
        break;
      case T_CHECKLIST_DELETED:
        ({ ok, cardID } = applyChecklistDeleted(next, env, p));
        break;
      case T_COMMENT_ADDED:
        ({ ok, cardID } = applyCommentAdded(next, env, p));
        break;
      case T_COMMENT_EDITED:
        ({ ok, cardID } = applyCommentEdited(next, env, p));
        break;
      case T_COMMENT_DELETED:
        ({ ok, cardID } = applyCommentDeleted(next, env, p));
        break;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    next.ignored += 1;
    return false;
  }
  next.audit.push(auditEntry(env, p, cardID, columnID));
  if (next.audit.length > MAX_AUDIT) next.audit.splice(0, next.audit.length - MAX_AUDIT);
  return true;
}

// advanceSeq returns the state with lastSeq moved to seq, for an event that could not be read.
// It keeps the room limits. A seq <= state.lastSeq returns the same state: lastSeq never goes back.
export function advanceSeq(state: BoardState, seq: number): BoardState {
  if (seq <= state.lastSeq) return state;
  const next = draftOf(state);
  next.lastSeq = seq;
  return next;
}

function applyRoomCreated(s: BoardState, env: Envelope, p: Payload): boolean {
  if (env.seq !== 1 || s.columns.length !== 0) return false;
  const cols = p.data.columns as Array<Record<string, unknown>>;
  s.name = trimAscii(p.data.name as string);
  s.columns = cols.map((c) => ({
    columnId: c.columnId as string,
    title: trimAscii(c.title as string),
    done: c.done as boolean,
    limit: null,
    cards: [],
  }));
  return true;
}

function applyRoomRenamed(s: BoardState, env: Envelope, p: Payload): boolean {
  if (env.actor !== ACTOR_LINK_OWNER) return false;
  s.name = trimAscii(p.data.name as string);
  return true;
}

const TOKEN_MEMBER_PREFIX = "tok_";

// tokenOfBy returns the 11-character token id of a by value "tok_<id>", or "" when by is not a
// token member id. A person's 11-character id never matches (wrong length).
function tokenOfBy(by: string): string {
  return TOKEN_MEMBER_ID_RE.test(by) ? by.slice(TOKEN_MEMBER_PREFIX.length) : "";
}

// tokenOfActor returns the 11-character token id of an actor "token:<id>", or "" for any other
// actor (a link actor, or "token:" with a wrong id).
function tokenOfActor(actor: string): string {
  if (!actor.startsWith(ACTOR_TOKEN_PREFIX)) return "";
  const id = actor.slice(ACTOR_TOKEN_PREFIX.length);
  return SHORT_ID_RE.test(id) ? id : "";
}

// actorAllowed: the payload's author must match the server-assigned actor (PROTOCOL.md §4.5
// rule 18, OQ-20). B1: a by "tok_X" counts only under the actor "token:X", except
// the creator's browser announcing the token (member.joined for that same id from link:edit or
// link:owner). B2: under the actor "token:X" only the by "tok_X" counts. Port of Go actorAllowed.
export function actorAllowed(env: Envelope, p: Payload): boolean {
  const byTok = tokenOfBy(p.by);
  const actorTok = tokenOfActor(env.actor);
  if (byTok !== "" && byTok !== actorTok && !tokenAnnouncement(env, p)) return false;
  if (actorTok !== "" && p.by !== TOKEN_MEMBER_PREFIX + actorTok) return false;
  return true;
}

// tokenAnnouncement is the B1 exception: a member.joined whose memberId equals by, posted under
// link:edit or link:owner.
function tokenAnnouncement(env: Envelope, p: Payload): boolean {
  if (p.type !== T_MEMBER_JOINED) return false;
  if (env.actor !== ACTOR_LINK_EDIT && env.actor !== ACTOR_LINK_OWNER) return false;
  return p.data.memberId === p.by;
}

function applyMemberJoined(s: BoardState, p: Payload): boolean {
  // Upsert: re-join with the same id = rename and kind update.
  s.members[p.data.memberId as string] = {
    name: trimAscii(p.data.name as string),
    kind: p.data.kind as "human" | "agent",
  };
  return true;
}

function applyMemberRenamed(s: BoardState, p: Payload): boolean {
  const id = p.data.memberId as string;
  const m = getOwn(s.members, id);
  if (!m) return false;
  s.members[id] = { name: trimAscii(p.data.name as string), kind: m.kind };
  return true;
}

function applyColumnCreated(s: BoardState, p: Payload): { ok: boolean; columnID?: string } {
  const id = p.data.columnId as string;
  if (columnIndex(s, id) >= 0) return { ok: false };
  const after = p.data.after as string | null;
  const col: Column = {
    columnId: id,
    title: trimAscii(p.data.title as string),
    done: false,
    limit: null,
    cards: [],
  };
  let idx = 0;
  if (after !== null) {
    idx = s.columns.length;
    const i = s.columns.findIndex((c) => c.columnId === after);
    if (i >= 0) idx = i + 1;
  }
  s.columns = [...s.columns.slice(0, idx), col, ...s.columns.slice(idx)];
  return { ok: true, columnID: id };
}

function applyColumnRenamed(s: BoardState, p: Payload): { ok: boolean; columnID?: string } {
  const id = p.data.columnId as string;
  if (!setColumn(s, id, (c) => {
    c.title = trimAscii(p.data.title as string);
  })) return { ok: false };
  return { ok: true, columnID: id };
}

function applyColumnMoved(s: BoardState, p: Payload): { ok: boolean; columnID?: string } {
  const id = p.data.columnId as string;
  const after = p.data.after as string | null;
  if (after === id) return { ok: false };
  const i = columnIndex(s, id);
  if (i < 0) return { ok: false };
  const col = at(s.columns, i);
  const rest = [...s.columns.slice(0, i), ...s.columns.slice(i + 1)];
  let idx = 0;
  if (after !== null) {
    idx = rest.length;
    const j = rest.findIndex((c) => c.columnId === after);
    if (j >= 0) idx = j + 1;
  }
  s.columns = [...rest.slice(0, idx), col, ...rest.slice(idx)];
  return { ok: true, columnID: id };
}

function applyColumnUpdated(s: BoardState, p: Payload): { ok: boolean; columnID?: string } {
  const id = p.data.columnId as string;
  const data = p.data;
  if (!setColumn(s, id, (c) => {
    if (Object.prototype.hasOwnProperty.call(data, "done")) c.done = data.done as boolean;
    if (Object.prototype.hasOwnProperty.call(data, "limit")) c.limit = data.limit as number | null;
  })) return { ok: false };
  return { ok: true, columnID: id };
}

function applyColumnDeleted(s: BoardState, env: Envelope, p: Payload): { ok: boolean; columnID?: string } {
  const id = p.data.columnId as string;
  const i = columnIndex(s, id);
  if (i < 0 || s.columns.length === 1) return { ok: false };
  const col = at(s.columns, i);
  for (const cardID of col.cards) {
    if (setCard(s, cardID, (c) => {
      c.archived = true;
      c.history = pushCapped(c.history, historyEntry(env, p, cardID, id), MAX_HISTORY_PER_CARD);
    })) {
      // archived
    }
  }
  s.columns = [...s.columns.slice(0, i), ...s.columns.slice(i + 1)];
  return { ok: true, columnID: id };
}

function applyCardCreated(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string; columnID?: string } {
  const cardID = p.data.cardId as string;
  const columnID = p.data.columnId as string;
  const colI = columnIndex(s, columnID);
  if (colI < 0) return { ok: false };
  if (getOwn(s.cards, cardID) !== undefined) return { ok: false };
  const card: Card = {
    title: trimAscii(p.data.title as string),
    description: "",
    columnId: columnID,
    archived: false,
    priority: "none",
    startDate: null,
    dueDate: null,
    assignees: [],
    labels: [],
    checklist: [],
    comments: [],
    links: [],
    blockedBy: [],
    createdBy: p.by,
    createdAt: env.ts,
    history: [],
  };
  card.history = pushCapped(card.history, historyEntry(env, p, cardID, columnID), MAX_HISTORY_PER_CARD);
  s.cards[cardID] = card;
  const col = at(s.columns, colI);
  s.columns[colI] = { ...col, cards: insertAfter(col.cards, cardID, p.data.after as string | null) };
  return { ok: true, cardID, columnID };
}

function applyCardMoved(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string; columnID?: string } {
  const cardID = p.data.cardId as string;
  const columnID = p.data.columnId as string;
  const after = p.data.after as string | null;
  const card = getOwn(s.cards, cardID);
  if (!card || card.archived) return { ok: false };
  const newI = columnIndex(s, columnID);
  if (newI < 0) return { ok: false };
  if (after === cardID) return { ok: false };
  const oldI = columnIndex(s, card.columnId);
  if (oldI >= 0) {
    const old = at(s.columns, oldI);
    s.columns[oldI] = { ...old, cards: removeID(old.cards, cardID) };
  }
  const newCol = at(s.columns, newI);
  s.columns[newI] = { ...newCol, cards: insertAfter(newCol.cards, cardID, after) };
  s.cards[cardID] = { ...card, columnId: columnID, history: pushCapped(card.history, historyEntry(env, p, cardID, columnID), MAX_HISTORY_PER_CARD) };
  return { ok: true, cardID, columnID };
}

function applyCardUpdated(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const data = p.data;
  const card = getOwn(s.cards, cardID);
  if (!card) return { ok: false };
  let title = card.title;
  let description = card.description;
  let priority = card.priority;
  let startDate = card.startDate;
  let dueDate = card.dueDate;
  if (Object.prototype.hasOwnProperty.call(data, "title")) title = trimAscii(data.title as string);
  if (Object.prototype.hasOwnProperty.call(data, "description")) description = data.description as string;
  if (Object.prototype.hasOwnProperty.call(data, "priority")) priority = data.priority as Card["priority"];
  if (Object.prototype.hasOwnProperty.call(data, "startDate")) startDate = data.startDate as string | null;
  if (Object.prototype.hasOwnProperty.call(data, "dueDate")) dueDate = data.dueDate as string | null;
  if (startDate !== null && dueDate !== null && startDate > dueDate) return { ok: false };
  s.cards[cardID] = {
    ...card,
    title,
    description,
    priority,
    startDate,
    dueDate,
    history: pushCapped(card.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD),
  };
  return { ok: true, cardID };
}

function applyCardArchived(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const card = getOwn(s.cards, cardID);
  if (!card || card.archived) return { ok: false };
  const oldI = columnIndex(s, card.columnId);
  if (oldI >= 0) {
    const old = at(s.columns, oldI);
    s.columns[oldI] = { ...old, cards: removeID(old.cards, cardID) };
  }
  s.cards[cardID] = {
    ...card,
    archived: true,
    history: pushCapped(card.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD),
  };
  return { ok: true, cardID };
}

function applyCardRestored(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const card = getOwn(s.cards, cardID);
  if (!card || !card.archived) return { ok: false };
  let colI = columnIndex(s, card.columnId);
  if (colI < 0) {
    if (s.columns.length === 0) return { ok: false };
    colI = 0;
  }
  const col = at(s.columns, colI);
  s.columns[colI] = { ...col, cards: [...col.cards, cardID] };
  s.cards[cardID] = {
    ...card,
    columnId: col.columnId,
    archived: false,
    history: pushCapped(card.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD),
  };
  return { ok: true, cardID };
}

function applyCardDeleted(s: BoardState, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const card = getOwn(s.cards, cardID);
  if (!card) return { ok: false };
  const oldI = columnIndex(s, card.columnId);
  if (oldI >= 0) {
    const old = at(s.columns, oldI);
    s.columns[oldI] = { ...old, cards: removeID(old.cards, cardID) };
  }
  delete s.cards[cardID];
  for (const id of Object.keys(s.cards)) {
    const c = s.cards[id];
    if (c !== undefined && c.blockedBy.includes(cardID)) {
      s.cards[id] = { ...c, blockedBy: removeID(c.blockedBy, cardID) };
    }
  }
  return { ok: true, cardID };
}

// insertItemAfter inserts a checklist item into a new array per PROTOCOL.md §4.5 rule 5 (the item
// version of insertAfter): after null at index 0, directly after the reference when found, at the
// end when the reference is missing.
function insertItemAfter(list: ChecklistItem[], item: ChecklistItem, after: string | null): ChecklistItem[] {
  let idx = 0;
  if (after !== null) {
    idx = list.length;
    const i = list.findIndex((it) => it.itemId === after);
    if (i >= 0) idx = i + 1;
  }
  return [...list.slice(0, idx), item, ...list.slice(idx)];
}

// applyLabelCreated applies label.created (PROTOCOL.md §4.3 "Label names", §4.5 rule 13): the
// labelId must be new and the name's labelKey must not collide with another label's. Label names
// are stored trimmed. Label events add no card history.
function applyLabelCreated(s: BoardState, p: Payload): boolean {
  const labelID = p.data.labelId as string;
  const name = trimAscii(p.data.name as string);
  if (getOwn(s.labels, labelID) !== undefined) return false;
  const key = labelKey(name);
  for (const l of Object.values(s.labels)) {
    if (labelKey(l.name) === key) return false;
  }
  s.labels[labelID] = { name, color: p.data.color as Label["color"] };
  return true;
}

// applyLabelUpdated applies label.updated: at least one of name (its own key is fine, so "Bug" →
// "bug" is allowed) and color; a name colliding with another label's key is ignored.
function applyLabelUpdated(s: BoardState, p: Payload): boolean {
  const labelID = p.data.labelId as string;
  const cur = getOwn(s.labels, labelID);
  if (cur === undefined) return false;
  let name = cur.name;
  if (p.data.name !== undefined) {
    name = trimAscii(p.data.name as string);
    const key = labelKey(name);
    for (const [id, l] of Object.entries(s.labels)) {
      if (id !== labelID && labelKey(l.name) === key) return false;
    }
  }
  const color = p.data.color !== undefined ? (p.data.color as Label["color"]) : cur.color;
  s.labels[labelID] = { name, color };
  return true;
}

// applyLabelDeleted applies label.deleted: the label is removed from the room's set and from every
// card (archived cards too).
function applyLabelDeleted(s: BoardState, p: Payload): boolean {
  const labelID = p.data.labelId as string;
  if (getOwn(s.labels, labelID) === undefined) return false;
  delete s.labels[labelID];
  for (const [id, c] of Object.entries(s.cards)) {
    if (c.labels.includes(labelID)) s.cards[id] = { ...c, labels: c.labels.filter((l) => l !== labelID) };
  }
  return true;
}

// applyCardLabeled applies card.labeled: the card and label must exist and the label must not be
// on the card already.
function applyCardLabeled(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const labelID = p.data.labelId as string;
  const ok = setCard(s, cardID, (c) => {
    if (getOwn(s.labels, labelID) === undefined) throw new Error("unknown labelId");
    if (c.labels.includes(labelID)) throw new Error("already labeled");
    c.labels = [...c.labels, labelID];
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCardUnlabeled applies card.unlabeled: the label must be on the card.
function applyCardUnlabeled(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const labelID = p.data.labelId as string;
  const ok = setCard(s, cardID, (c) => {
    if (!c.labels.includes(labelID)) throw new Error("not labeled");
    c.labels = c.labels.filter((l) => l !== labelID);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCardAssigned applies card.assigned (PROTOCOL.md §4.5 rule 7): the memberId must be "ai" or
// a known member and not already an assignee; assignment order is kept. Archived cards allowed.
function applyCardAssigned(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const memberId = p.data.memberId as string;
  const ok = setCard(s, cardID, (c) => {
    if (memberId !== "ai" && getOwn(s.members, memberId) === undefined) throw new Error("unknown memberId");
    if (c.assignees.includes(memberId)) throw new Error("already assigned");
    c.assignees = [...c.assignees, memberId];
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCardUnassigned applies card.unassigned: the memberId must be an assignee of the card.
function applyCardUnassigned(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const memberId = p.data.memberId as string;
  const ok = setCard(s, cardID, (c) => {
    if (!c.assignees.includes(memberId)) throw new Error("not assigned");
    c.assignees = c.assignees.filter((m) => m !== memberId);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyLinkAdded applies link.added (P2-11, PROTOCOL.md §4.3): the card must exist and the linkId
// must be new on it. URL and title are stored trimmed; the same URL twice on one card is allowed
// (different link ids). Archived cards allowed.
function applyLinkAdded(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const linkID = p.data.linkId as string;
  const ok = setCard(s, cardID, (c) => {
    if (c.links.some((l) => l.linkId === linkID)) throw new Error("duplicate linkId");
    c.links = [
      ...c.links,
      { linkId: linkID, url: trimAscii(p.data.url as string), title: trimAscii(p.data.title as string) },
    ];
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyLinkDeleted applies link.deleted: the linkId must be on the card. Archived cards allowed.
function applyLinkDeleted(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const linkID = p.data.linkId as string;
  const ok = setCard(s, cardID, (c) => {
    if (!c.links.some((l) => l.linkId === linkID)) throw new Error("unknown linkId");
    c.links = c.links.filter((l) => l.linkId !== linkID);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyDependencyAdded applies dependency.added (P2-12, PROTOCOL.md §4.5 rule 14): both cards
// must exist, the pair must be new and must not create a cycle.
function applyDependencyAdded(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const blockedBy = p.data.blockedBy as string;
  if (getOwn(s.cards, blockedBy) === undefined) return { ok: false };
  const ok = setCard(s, cardID, (c) => {
    if (c.blockedBy.includes(blockedBy)) throw new Error("already blocked by");
    if (wouldCreateCycle(s, cardID, blockedBy)) throw new Error("would create a cycle");
    c.blockedBy = [...c.blockedBy, blockedBy];
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyDependencyRemoved applies dependency.removed: the pair must exist on the card.
function applyDependencyRemoved(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const blockedBy = p.data.blockedBy as string;
  const ok = setCard(s, cardID, (c) => {
    if (!c.blockedBy.includes(blockedBy)) throw new Error("not blocked by");
    c.blockedBy = c.blockedBy.filter((id) => id !== blockedBy);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyChecklistAdded applies checklist.added (PROTOCOL.md §4.5 rules 5, 6, 11). Archived cards are
// allowed; a duplicate itemId in the card is ignored. The text is stored trimmed.
function applyChecklistAdded(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const itemId = p.data.itemId as string;
  const after = p.data.after as string | null;
  const ok = setCard(s, cardID, (c) => {
    if (c.checklist.some((it) => it.itemId === itemId)) throw new Error("duplicate itemId");
    c.checklist = insertItemAfter(c.checklist, { itemId, text: trimAscii(p.data.text as string), done: false }, after);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyChecklistUpdated applies checklist.updated: the item must exist; only the present fields
// change (text stored trimmed).
function applyChecklistUpdated(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const itemId = p.data.itemId as string;
  const ok = setCard(s, cardID, (c) => {
    const it = c.checklist.find((i) => i.itemId === itemId);
    if (it === undefined) throw new Error("unknown itemId");
    const next = { ...it };
    if (p.data.text !== undefined) next.text = trimAscii(p.data.text as string);
    if (p.data.done !== undefined) next.done = p.data.done as boolean;
    c.checklist = c.checklist.map((i) => (i.itemId === itemId ? next : i));
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyChecklistMoved applies checklist.moved: remove from the old position first, then insert by
// the after rule (§4.5 rule 5); after equal to the item itself is ignored.
function applyChecklistMoved(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const itemId = p.data.itemId as string;
  const after = p.data.after as string | null;
  if (after === itemId) return { ok: false };
  const ok = setCard(s, cardID, (c) => {
    const it = c.checklist.find((i) => i.itemId === itemId);
    if (it === undefined) throw new Error("unknown itemId");
    c.checklist = insertItemAfter(c.checklist.filter((i) => i.itemId !== itemId), it, after);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyChecklistDeleted applies checklist.deleted: the item must exist in the card.
function applyChecklistDeleted(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const itemId = p.data.itemId as string;
  const ok = setCard(s, cardID, (c) => {
    const before = c.checklist.length;
    c.checklist = c.checklist.filter((i) => i.itemId !== itemId);
    if (c.checklist.length === before) throw new Error("unknown itemId");
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCommentAdded applies comment.added (PROTOCOL.md §4.5 rule 12): the card must exist and the
// commentId must be unused in it; the comment is appended at the end with at = envelope ts. The
// text is stored unchanged; comments on archived cards are allowed.
function applyCommentAdded(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const commentID = p.data.commentId as string;
  const ok = setCard(s, cardID, (c) => {
    if (c.comments.some((it) => it.commentId === commentID)) throw new Error("duplicate commentId");
    c.comments = [...c.comments, { commentId: commentID, by: p.by, at: env.ts, text: p.data.text as string, edited: false }];
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCommentEdited applies comment.edited: the comment must exist and the payload by must equal
// the comment's by; the text is replaced (stored unchanged) and edited set, at stays.
function applyCommentEdited(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const commentID = p.data.commentId as string;
  const ok = setCard(s, cardID, (c) => {
    const it = c.comments.find((i) => i.commentId === commentID);
    if (it === undefined) throw new Error("unknown commentId");
    if (p.by !== it.by) throw new Error("not the author");
    c.comments = c.comments.map((i) => (i.commentId === commentID ? { ...i, text: p.data.text as string, edited: true } : i));
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}

// applyCommentDeleted applies comment.deleted: the comment must exist; the payload by equals the
// comment's by, or the envelope actor is the owner link.
function applyCommentDeleted(s: BoardState, env: Envelope, p: Payload): { ok: boolean; cardID?: string } {
  const cardID = p.data.cardId as string;
  const commentID = p.data.commentId as string;
  const ok = setCard(s, cardID, (c) => {
    const it = c.comments.find((i) => i.commentId === commentID);
    if (it === undefined) throw new Error("unknown commentId");
    if (p.by !== it.by && env.actor !== "link:owner") throw new Error("not allowed");
    c.comments = c.comments.filter((i) => i.commentId !== commentID);
    c.history = pushCapped(c.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  });
  return ok ? { ok: true, cardID } : { ok: false };
}
