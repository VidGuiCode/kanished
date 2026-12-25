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

// insertItemAfter inserts item into a new array per PROTOCOL.md §4.5 rule 5: after null at index 0,
// directly after the reference when found, at the end when the reference is missing.
function insertItemAfter<T>(list: readonly T[], item: T, after: string | null, idOf: (item: T) => string): T[] {
  let idx = 0;
  if (after !== null) {
    const i = list.findIndex((other) => idOf(other) === after);
    idx = i >= 0 ? i + 1 : list.length;
  }
  return [...list.slice(0, idx), item, ...list.slice(idx)];
}

// insertAfter is insertItemAfter for a list of ids.
export function insertAfter(list: readonly string[], id: string, after: string | null): string[] {
  return insertItemAfter(list, id, after, (other) => other);
}

const columnIdOf = (c: Column): string => c.columnId;
const itemIdOf = (it: ChecklistItem): string => it.itemId;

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

// removeFromColumn takes the card out of the list of its column, if that column still exists.
function removeFromColumn(s: BoardState, columnId: string, cardID: string): void {
  setColumn(s, columnId, (col) => {
    col.cards = removeID(col.cards, cardID);
  });
}

// Applied is what became of an event: whether it fitted the board, and the card and column it names.
type Applied = { ok: boolean; cardID?: string; columnID?: string };

// editCard applies an event to the card it names: mutate changes a copy, and the event joins the
// card's history. mutate returns false for an event that does not fit the card, which stays as it was.
function editCard(s: BoardState, env: Envelope, p: Payload, mutate: (c: Card) => boolean): Applied {
  const cardID = p.data.cardId as string;
  const card = getOwn(s.cards, cardID);
  if (!card) return { ok: false };
  const next = { ...card };
  if (!mutate(next)) return { ok: false };
  next.history = pushCapped(card.history, historyEntry(env, p, cardID), MAX_HISTORY_PER_CARD);
  s.cards[cardID] = next;
  return { ok: true, cardID };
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
  let result: Applied;
  try {
    result = applyType(next, env, p);
  } catch {
    result = { ok: false };
  }
  if (!result.ok) {
    next.ignored += 1;
    return false;
  }
  next.audit.push(auditEntry(env, p, result.cardID, result.columnID));
  if (next.audit.length > MAX_AUDIT) next.audit.splice(0, next.audit.length - MAX_AUDIT);
  return true;
}

// applyType applies the event by its type. A type this page does not know does not apply.
function applyType(next: BoardState, env: Envelope, p: Payload): Applied {
  switch (p.type) {
    case T_ROOM_CREATED:
      return { ok: applyRoomCreated(next, env, p) };
    case T_ROOM_RENAMED:
      return { ok: applyRoomRenamed(next, env, p) };
    case T_MEMBER_JOINED:
      return { ok: applyMemberJoined(next, p) };
    case T_MEMBER_RENAMED:
      return { ok: applyMemberRenamed(next, p) };
    case T_COLUMN_CREATED:
      return applyColumnCreated(next, p);
    case T_COLUMN_RENAMED:
      return applyColumnRenamed(next, p);
    case T_COLUMN_MOVED:
      return applyColumnMoved(next, p);
    case T_COLUMN_UPDATED:
      return applyColumnUpdated(next, p);
    case T_COLUMN_DELETED:
      return applyColumnDeleted(next, env, p);
    case T_CARD_CREATED:
      return applyCardCreated(next, env, p);
    case T_CARD_MOVED:
      return applyCardMoved(next, env, p);
    case T_CARD_UPDATED:
      return applyCardUpdated(next, env, p);
    case T_CARD_ARCHIVED:
      return applyCardArchived(next, env, p);
    case T_CARD_RESTORED:
      return applyCardRestored(next, env, p);
    case T_CARD_DELETED:
      return applyCardDeleted(next, p);
    case T_CARD_ASSIGNED:
      return applyCardAssigned(next, env, p);
    case T_CARD_UNASSIGNED:
      return applyCardUnassigned(next, env, p);
    case T_LABEL_CREATED:
      return { ok: applyLabelCreated(next, p) };
    case T_LABEL_UPDATED:
      return { ok: applyLabelUpdated(next, p) };
    case T_LABEL_DELETED:
      return { ok: applyLabelDeleted(next, p) };
    case T_CARD_LABELED:
      return applyCardLabeled(next, env, p);
    case T_CARD_UNLABELED:
      return applyCardUnlabeled(next, env, p);
    case T_LINK_ADDED:
      return applyLinkAdded(next, env, p);
    case T_LINK_DELETED:
      return applyLinkDeleted(next, env, p);
    case T_DEPENDENCY_ADDED:
      return applyDependencyAdded(next, env, p);
    case T_DEPENDENCY_REMOVED:
      return applyDependencyRemoved(next, env, p);
    case T_CHECKLIST_ADDED:
      return applyChecklistAdded(next, env, p);
    case T_CHECKLIST_UPDATED:
      return applyChecklistUpdated(next, env, p);
    case T_CHECKLIST_MOVED:
      return applyChecklistMoved(next, env, p);
    case T_CHECKLIST_DELETED:
      return applyChecklistDeleted(next, env, p);
    case T_COMMENT_ADDED:
      return applyCommentAdded(next, env, p);
    case T_COMMENT_EDITED:
      return applyCommentEdited(next, env, p);
    case T_COMMENT_DELETED:
      return applyCommentDeleted(next, env, p);
    default:
      return { ok: false };
  }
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

function applyColumnCreated(s: BoardState, p: Payload): Applied {
  const id = p.data.columnId as string;
  if (columnIndex(s, id) >= 0) return { ok: false };
  const col: Column = {
    columnId: id,
    title: trimAscii(p.data.title as string),
    done: false,
    limit: null,
    cards: [],
  };
  s.columns = insertItemAfter(s.columns, col, p.data.after as string | null, columnIdOf);
  return { ok: true, columnID: id };
}

function applyColumnRenamed(s: BoardState, p: Payload): Applied {
  const id = p.data.columnId as string;
  if (!setColumn(s, id, (c) => {
    c.title = trimAscii(p.data.title as string);
  })) return { ok: false };
  return { ok: true, columnID: id };
}

function applyColumnMoved(s: BoardState, p: Payload): Applied {
  const id = p.data.columnId as string;
  const after = p.data.after as string | null;
  if (after === id) return { ok: false };
  const i = columnIndex(s, id);
  if (i < 0) return { ok: false };
  const col = at(s.columns, i);
  s.columns = insertItemAfter(s.columns.filter((c) => c !== col), col, after, columnIdOf);
  return { ok: true, columnID: id };
}

function applyColumnUpdated(s: BoardState, p: Payload): Applied {
  const id = p.data.columnId as string;
  const data = p.data;
  if (!setColumn(s, id, (c) => {
    if (Object.hasOwn(data, "done")) c.done = data.done as boolean;
    if (Object.hasOwn(data, "limit")) c.limit = data.limit as number | null;
  })) return { ok: false };
  return { ok: true, columnID: id };
}

function applyColumnDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  const id = p.data.columnId as string;
  const i = columnIndex(s, id);
  if (i < 0 || s.columns.length === 1) return { ok: false };
  const col = at(s.columns, i);
  for (const cardID of col.cards) {
    const card = getOwn(s.cards, cardID);
    if (!card) continue;
    s.cards[cardID] = { ...card, archived: true, history: pushCapped(card.history, historyEntry(env, p, cardID, id), MAX_HISTORY_PER_CARD) };
  }
  s.columns = [...s.columns.slice(0, i), ...s.columns.slice(i + 1)];
  return { ok: true, columnID: id };
}

function applyCardCreated(s: BoardState, env: Envelope, p: Payload): Applied {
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

function applyCardMoved(s: BoardState, env: Envelope, p: Payload): Applied {
  const cardID = p.data.cardId as string;
  const columnID = p.data.columnId as string;
  const after = p.data.after as string | null;
  const card = getOwn(s.cards, cardID);
  if (!card || card.archived) return { ok: false };
  const newI = columnIndex(s, columnID);
  if (newI < 0) return { ok: false };
  if (after === cardID) return { ok: false };
  removeFromColumn(s, card.columnId, cardID);
  const newCol = at(s.columns, newI);
  s.columns[newI] = { ...newCol, cards: insertAfter(newCol.cards, cardID, after) };
  s.cards[cardID] = { ...card, columnId: columnID, history: pushCapped(card.history, historyEntry(env, p, cardID, columnID), MAX_HISTORY_PER_CARD) };
  return { ok: true, cardID, columnID };
}

function applyCardUpdated(s: BoardState, env: Envelope, p: Payload): Applied {
  const data = p.data;
  return editCard(s, env, p, (c) => {
    if (Object.hasOwn(data, "title")) c.title = trimAscii(data.title as string);
    if (Object.hasOwn(data, "description")) c.description = data.description as string;
    if (Object.hasOwn(data, "priority")) c.priority = data.priority as Card["priority"];
    if (Object.hasOwn(data, "startDate")) c.startDate = data.startDate as string | null;
    if (Object.hasOwn(data, "dueDate")) c.dueDate = data.dueDate as string | null;
    return !(c.startDate !== null && c.dueDate !== null && c.startDate > c.dueDate);
  });
}

function applyCardArchived(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    if (c.archived) return false;
    removeFromColumn(s, c.columnId, p.data.cardId as string);
    c.archived = true;
    return true;
  });
}

function applyCardRestored(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    const column = s.columns[columnIndex(s, c.columnId)] ?? s.columns[0];
    if (!c.archived || column === undefined) return false;
    setColumn(s, column.columnId, (col) => {
      col.cards.push(p.data.cardId as string);
    });
    c.columnId = column.columnId;
    c.archived = false;
    return true;
  });
}

function applyCardDeleted(s: BoardState, p: Payload): Applied {
  const cardID = p.data.cardId as string;
  const card = getOwn(s.cards, cardID);
  if (!card) return { ok: false };
  removeFromColumn(s, card.columnId, cardID);
  delete s.cards[cardID];
  for (const id of Object.keys(s.cards)) {
    const c = s.cards[id];
    if (c !== undefined && c.blockedBy.includes(cardID)) {
      s.cards[id] = { ...c, blockedBy: removeID(c.blockedBy, cardID) };
    }
  }
  return { ok: true, cardID };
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
function applyCardLabeled(s: BoardState, env: Envelope, p: Payload): Applied {
  const labelID = p.data.labelId as string;
  return editCard(s, env, p, (c) => {
    if (getOwn(s.labels, labelID) === undefined || c.labels.includes(labelID)) return false;
    c.labels = [...c.labels, labelID];
    return true;
  });
}

// applyCardUnlabeled applies card.unlabeled: the label must be on the card.
function applyCardUnlabeled(s: BoardState, env: Envelope, p: Payload): Applied {
  const labelID = p.data.labelId as string;
  return editCard(s, env, p, (c) => {
    if (!c.labels.includes(labelID)) return false;
    c.labels = c.labels.filter((l) => l !== labelID);
    return true;
  });
}

// applyCardAssigned applies card.assigned (PROTOCOL.md §4.5 rule 7): the memberId must be "ai" or
// a known member and not already an assignee; assignment order is kept. Archived cards allowed.
function applyCardAssigned(s: BoardState, env: Envelope, p: Payload): Applied {
  const memberId = p.data.memberId as string;
  return editCard(s, env, p, (c) => {
    if (memberId !== "ai" && getOwn(s.members, memberId) === undefined) return false;
    if (c.assignees.includes(memberId)) return false;
    c.assignees = [...c.assignees, memberId];
    return true;
  });
}

// applyCardUnassigned applies card.unassigned: the memberId must be an assignee of the card.
function applyCardUnassigned(s: BoardState, env: Envelope, p: Payload): Applied {
  const memberId = p.data.memberId as string;
  return editCard(s, env, p, (c) => {
    if (!c.assignees.includes(memberId)) return false;
    c.assignees = c.assignees.filter((m) => m !== memberId);
    return true;
  });
}

// applyLinkAdded applies link.added (P2-11, PROTOCOL.md §4.3): the card must exist and the linkId
// must be new on it. URL and title are stored trimmed; the same URL twice on one card is allowed
// (different link ids). Archived cards allowed.
function applyLinkAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const linkID = p.data.linkId as string;
  return editCard(s, env, p, (c) => {
    if (c.links.some((l) => l.linkId === linkID)) return false;
    c.links = [
      ...c.links,
      { linkId: linkID, url: trimAscii(p.data.url as string), title: trimAscii(p.data.title as string) },
    ];
    return true;
  });
}

// applyLinkDeleted applies link.deleted: the linkId must be on the card. Archived cards allowed.
function applyLinkDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  const linkID = p.data.linkId as string;
  return editCard(s, env, p, (c) => {
    if (!c.links.some((l) => l.linkId === linkID)) return false;
    c.links = c.links.filter((l) => l.linkId !== linkID);
    return true;
  });
}

// applyDependencyAdded applies dependency.added (P2-12, PROTOCOL.md §4.5 rule 14): both cards
// must exist, the pair must be new and must not create a cycle.
function applyDependencyAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const cardID = p.data.cardId as string;
  const blockedBy = p.data.blockedBy as string;
  if (getOwn(s.cards, blockedBy) === undefined) return { ok: false };
  return editCard(s, env, p, (c) => {
    if (c.blockedBy.includes(blockedBy) || wouldCreateCycle(s, cardID, blockedBy)) return false;
    c.blockedBy = [...c.blockedBy, blockedBy];
    return true;
  });
}

// applyDependencyRemoved applies dependency.removed: the pair must exist on the card.
function applyDependencyRemoved(s: BoardState, env: Envelope, p: Payload): Applied {
  const blockedBy = p.data.blockedBy as string;
  return editCard(s, env, p, (c) => {
    if (!c.blockedBy.includes(blockedBy)) return false;
    c.blockedBy = c.blockedBy.filter((id) => id !== blockedBy);
    return true;
  });
}

// applyChecklistAdded applies checklist.added (PROTOCOL.md §4.5 rules 5, 6, 11). Archived cards are
// allowed; a duplicate itemId in the card is ignored. The text is stored trimmed.
function applyChecklistAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const itemId = p.data.itemId as string;
  const after = p.data.after as string | null;
  return editCard(s, env, p, (c) => {
    if (c.checklist.some((it) => it.itemId === itemId)) return false;
    c.checklist = insertItemAfter(c.checklist, { itemId, text: trimAscii(p.data.text as string), done: false }, after, itemIdOf);
    return true;
  });
}

// applyChecklistUpdated applies checklist.updated: the item must exist; only the present fields
// change (text stored trimmed).
function applyChecklistUpdated(s: BoardState, env: Envelope, p: Payload): Applied {
  const itemId = p.data.itemId as string;
  return editCard(s, env, p, (c) => {
    const it = c.checklist.find((i) => i.itemId === itemId);
    if (it === undefined) return false;
    const next = { ...it };
    if (p.data.text !== undefined) next.text = trimAscii(p.data.text as string);
    if (p.data.done !== undefined) next.done = p.data.done as boolean;
    c.checklist = c.checklist.map((i) => (i.itemId === itemId ? next : i));
    return true;
  });
}

// applyChecklistMoved applies checklist.moved: remove from the old position first, then insert by
// the after rule (§4.5 rule 5); after equal to the item itself is ignored.
function applyChecklistMoved(s: BoardState, env: Envelope, p: Payload): Applied {
  const itemId = p.data.itemId as string;
  const after = p.data.after as string | null;
  if (after === itemId) return { ok: false };
  return editCard(s, env, p, (c) => {
    const it = c.checklist.find((i) => i.itemId === itemId);
    if (it === undefined) return false;
    c.checklist = insertItemAfter(c.checklist.filter((i) => i.itemId !== itemId), it, after, itemIdOf);
    return true;
  });
}

// applyChecklistDeleted applies checklist.deleted: the item must exist in the card.
function applyChecklistDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  const itemId = p.data.itemId as string;
  return editCard(s, env, p, (c) => {
    const before = c.checklist.length;
    c.checklist = c.checklist.filter((i) => i.itemId !== itemId);
    if (c.checklist.length === before) return false;
    return true;
  });
}

// applyCommentAdded applies comment.added (PROTOCOL.md §4.5 rule 12): the card must exist and the
// commentId must be unused in it; the comment is appended at the end with at = envelope ts. The
// text is stored unchanged; comments on archived cards are allowed.
function applyCommentAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const commentID = p.data.commentId as string;
  return editCard(s, env, p, (c) => {
    if (c.comments.some((it) => it.commentId === commentID)) return false;
    c.comments = [...c.comments, { commentId: commentID, by: p.by, at: env.ts, text: p.data.text as string, edited: false }];
    return true;
  });
}

// applyCommentEdited applies comment.edited: the comment must exist and the payload by must equal
// the comment's by; the text is replaced (stored unchanged) and edited set, at stays.
function applyCommentEdited(s: BoardState, env: Envelope, p: Payload): Applied {
  const commentID = p.data.commentId as string;
  return editCard(s, env, p, (c) => {
    const it = c.comments.find((i) => i.commentId === commentID);
    if (it?.by !== p.by) return false;
    c.comments = c.comments.map((i) => (i.commentId === commentID ? { ...i, text: p.data.text as string, edited: true } : i));
    return true;
  });
}

// applyCommentDeleted applies comment.deleted: the comment must exist; the payload by equals the
// comment's by, or the envelope actor is the owner link.
function applyCommentDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  const commentID = p.data.commentId as string;
  return editCard(s, env, p, (c) => {
    const it = c.comments.find((i) => i.commentId === commentID);
    if (it === undefined || (p.by !== it.by && env.actor !== "link:owner")) return false;
    c.comments = c.comments.filter((i) => i.commentId !== commentID);
    return true;
  });
}
