// The pure board reducer (PROTOCOL.md §4.5), a port of Go internal/events/apply.go. apply never
// mutates its input: it returns a new state that shares only the unchanged parts (copy-on-write).
// A replay of many events copies the board once (draftOf) and applies them to that copy
// (applyToDraft); a copy per event would make loading a room cost the square of its cards.
// Never throws — a caught exception counts as ignored.
import type {
  BoardState,
  Card,
  ChecklistItem,
  Column,
  Envelope,
  HistoryEntry,
  Label,
  Limits,
  Member,
  Payload,
} from "./types";
import {
  ACTOR_LINK_EDIT,
  ACTOR_LINK_OWNER,
  ACTOR_TOKEN_PREFIX,
  CARD_FIELDS,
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
import { isLabelNameTaken } from "./labels";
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
// Zero, negative or missing limit values mean the defaults.
export function withLimits(state: BoardState, limits: Partial<Limits> = {}): BoardState {
  const { maxCardsPerRoom, maxColumnsPerBoard } = DEFAULT_LIMITS;
  const value: Limits = {
    maxCardsPerRoom: positive(limits.maxCardsPerRoom, maxCardsPerRoom),
    maxColumnsPerBoard: positive(limits.maxColumnsPerBoard, maxColumnsPerBoard),
  };
  return Object.defineProperty({ ...state }, LIMITS, { value }); // not enumerable
}

function positive(n: unknown, otherwise: number): number {
  return typeof n === "number" && n > 0 ? n : otherwise;
}

// initialState returns an empty board state with the given limits.
export function initialState(limits?: Partial<Limits>): BoardState {
  return withLimits({
    name: "",
    members: emptyRecord(),
    columns: [],
    cards: emptyRecord(),
    labels: emptyRecord(),
    audit: [],
    lastSeq: 0,
    ignored: 0,
  }, limits);
}

// draftOf returns a copy of the state for applyToDraft: its top level and its collections (members,
// columns, cards, labels, audit) are its own, while the cards, members and labels in them are
// shared and therefore replaced, never changed. The board records are copied with copyRecord: a
// spread would give them Object.prototype again.
export function draftOf(s: BoardState): BoardState {
  return withLimits({
    ...s,
    members: copyRecord(s.members),
    columns: s.columns.map((c) => ({ ...c, cards: [...c.cards] })),
    cards: copyRecord(s.cards),
    labels: copyRecord(s.labels),
    audit: [...s.audit],
  }, limitsOf(s));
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

// columnIndex returns the index of the column with the id, or -1.
function columnIndex(s: BoardState, id: string): number {
  return s.columns.findIndex((c) => c.columnId === id);
}

// editColumn replaces the column with the id by a changed copy; false when it does not exist.
function editColumn(s: BoardState, id: string, change: (c: Column) => Partial<Column>): boolean {
  const i = columnIndex(s, id);
  const cur = s.columns[i];
  if (cur === undefined) return false;
  s.columns[i] = { ...cur, ...change(cur) };
  return true;
}

// historyEntry builds an entry with the optional context fields set only when defined.
function historyEntry(env: Envelope, p: Payload, { cardId, columnId }: Named): HistoryEntry {
  const e: HistoryEntry = { seq: env.seq, type: p.type, by: p.by, at: env.ts };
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
function removeFromColumn(s: BoardState, columnId: string, cardId: string): void {
  editColumn(s, columnId, (col) => ({ cards: removeID(col.cards, cardId) }));
}

// Named holds the card and the column that the history of an event names.
type Named = { cardId?: string; columnId?: string };

// Applied is what became of an event: false when it did not fit the board, or what it names.
type Applied = Named | boolean;

// withHistory returns the card with the event as the newest entry of its history.
function withHistory(card: Card, env: Envelope, p: Payload, named: Named): Card {
  return { ...card, history: pushCapped(card.history, historyEntry(env, p, named), MAX_HISTORY_PER_CARD) };
}

// editCard applies an event to the card it names: change returns the new fields, and the event joins
// the card's history. change returns null for an event that does not fit the card, which stays as it was.
function editCard(s: BoardState, env: Envelope, p: Payload, change: (c: Card) => Partial<Card> | null): Applied {
  const cardId = p.data.cardId as string;
  const card = getOwn(s.cards, cardId);
  const fields = card && change(card);
  if (!fields) return false;
  s.cards[cardId] = withHistory({ ...card, ...fields }, env, p, { cardId });
  return { cardId };
}

// editList is editCard for a list of ids: the event adds the id at the end or takes it out. It does
// not fit when that is so already.
function editList(
  s: BoardState, env: Envelope, p: Payload, list: "assignees" | "blockedBy" | "labels", id: string, add: boolean,
): Applied {
  return editCard(s, env, p, (c) =>
    c[list].includes(id) === add ? null : { [list]: add ? [...c[list], id] : removeID(c[list], id) });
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
  let result: Applied = false;
  try {
    if (v.ok && actorAllowed(env, v.payload)) result = APPLY[v.payload.type]?.(next, env, v.payload) ?? false;
  } catch {
    // An event that breaks a rule nobody thought of counts as ignored.
  }
  if (!v.ok || result === false) {
    next.ignored += 1;
    return false;
  }
  const { seq, type, by, ...rest } = historyEntry(env, v.payload, result === true ? {} : result);
  next.audit.push({ seq, type, by, actor: env.actor, ...rest });
  if (next.audit.length > MAX_AUDIT) next.audit.splice(0, next.audit.length - MAX_AUDIT);
  return true;
}

// APPLY holds what every event type does. The payload is validated, so its fields have their types.
const APPLY: Readonly<Record<string, (s: BoardState, env: Envelope, p: Payload) => Applied>> = {
  [T_ROOM_CREATED]: applyRoomCreated,
  [T_ROOM_RENAMED]: applyRoomRenamed,
  [T_MEMBER_JOINED]: applyMemberJoined,
  [T_MEMBER_RENAMED]: applyMemberRenamed,
  [T_COLUMN_CREATED]: applyColumnCreated,
  [T_COLUMN_RENAMED]: applyColumnRenamed,
  [T_COLUMN_MOVED]: applyColumnMoved,
  [T_COLUMN_UPDATED]: applyColumnUpdated,
  [T_COLUMN_DELETED]: applyColumnDeleted,
  [T_CARD_CREATED]: applyCardCreated,
  [T_CARD_MOVED]: applyCardMoved,
  [T_CARD_UPDATED]: applyCardUpdated,
  [T_CARD_ARCHIVED]: applyCardArchived,
  [T_CARD_RESTORED]: applyCardRestored,
  [T_CARD_DELETED]: applyCardDeleted,
  [T_CARD_ASSIGNED]: applyCardAssigned,
  [T_CARD_UNASSIGNED]: applyCardUnassigned,
  [T_LABEL_CREATED]: applyLabelCreated,
  [T_LABEL_UPDATED]: applyLabelUpdated,
  [T_LABEL_DELETED]: applyLabelDeleted,
  [T_CARD_LABELED]: applyCardLabeled,
  [T_CARD_UNLABELED]: applyCardUnlabeled,
  [T_LINK_ADDED]: applyLinkAdded,
  [T_LINK_DELETED]: applyLinkDeleted,
  [T_DEPENDENCY_ADDED]: applyDependencyAdded,
  [T_DEPENDENCY_REMOVED]: applyDependencyRemoved,
  [T_CHECKLIST_ADDED]: applyChecklistAdded,
  [T_CHECKLIST_UPDATED]: applyChecklistUpdated,
  [T_CHECKLIST_MOVED]: applyChecklistMoved,
  [T_CHECKLIST_DELETED]: applyChecklistDeleted,
  [T_COMMENT_ADDED]: applyCommentAdded,
  [T_COMMENT_EDITED]: applyCommentEdited,
  [T_COMMENT_DELETED]: applyCommentDeleted,
};

function applyRoomCreated(s: BoardState, env: Envelope, p: Payload): boolean {
  if (env.seq !== 1 || s.columns.length !== 0) return false;
  s.name = nameOf(p);
  s.columns = (p.data.columns as Column[]).map((c) => ({
    columnId: c.columnId,
    title: trimAscii(c.title),
    done: c.done,
    limit: null,
    cards: [],
  }));
  return true;
}

function applyRoomRenamed(s: BoardState, env: Envelope, p: Payload): boolean {
  if (env.actor !== ACTOR_LINK_OWNER) return false;
  s.name = nameOf(p);
  return true;
}

// nameOf and titleOf return the name or the title of an event as it is stored: trimmed.
const nameOf = (p: Payload): string => trimAscii(p.data.name as string);
const titleOf = (p: Payload): string => trimAscii(p.data.title as string);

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

function applyMemberJoined(s: BoardState, _: Envelope, p: Payload): boolean {
  // Upsert: re-join with the same id = rename and kind update.
  s.members[p.data.memberId as string] = { name: nameOf(p), kind: p.data.kind as Member["kind"] };
  return true;
}

function applyMemberRenamed(s: BoardState, _: Envelope, p: Payload): boolean {
  const id = p.data.memberId as string;
  const m = getOwn(s.members, id);
  if (!m) return false;
  s.members[id] = { name: nameOf(p), kind: m.kind };
  return true;
}

function applyColumnCreated(s: BoardState, _: Envelope, p: Payload): Applied {
  const columnId = p.data.columnId as string;
  if (columnIndex(s, columnId) >= 0) return false;
  const col: Column = { columnId, title: titleOf(p), done: false, limit: null, cards: [] };
  s.columns = insertItemAfter(s.columns, col, p.data.after as string | null, columnIdOf);
  return { columnId };
}

function applyColumnRenamed(s: BoardState, _: Envelope, p: Payload): Applied {
  const columnId = p.data.columnId as string;
  return editColumn(s, columnId, () => ({ title: titleOf(p) })) && { columnId };
}

function applyColumnMoved(s: BoardState, _: Envelope, p: Payload): Applied {
  const columnId = p.data.columnId as string;
  const after = p.data.after as string | null;
  const col = s.columns[columnIndex(s, columnId)];
  if (after === columnId || col === undefined) return false;
  s.columns = insertItemAfter(s.columns.filter((c) => c !== col), col, after, columnIdOf);
  return { columnId };
}

function applyColumnUpdated(s: BoardState, _: Envelope, { data }: Payload): Applied {
  const columnId = data.columnId as string;
  return editColumn(s, columnId, ({ done, limit }) => ({
    done: Object.hasOwn(data, "done") ? (data.done as boolean) : done,
    limit: Object.hasOwn(data, "limit") ? (data.limit as number | null) : limit,
  })) && { columnId };
}

function applyColumnDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  const columnId = p.data.columnId as string;
  const col = s.columns[columnIndex(s, columnId)];
  if (col === undefined || s.columns.length === 1) return false;
  for (const cardId of col.cards) {
    const card = getOwn(s.cards, cardId);
    if (card) s.cards[cardId] = withHistory({ ...card, archived: true }, env, p, { cardId, columnId });
  }
  s.columns = s.columns.filter((c) => c !== col);
  return { columnId };
}

function applyCardCreated(s: BoardState, env: Envelope, p: Payload): Applied {
  const { cardId, columnId, after } = p.data as { cardId: string; columnId: string; after: string | null };
  if (getOwn(s.cards, cardId) !== undefined) return false;
  if (!editColumn(s, columnId, (col) => ({ cards: insertAfter(col.cards, cardId, after) }))) return false;
  s.cards[cardId] = withHistory({
    title: titleOf(p),
    description: "",
    columnId,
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
  }, env, p, { cardId, columnId });
  return { cardId, columnId };
}

function applyCardMoved(s: BoardState, env: Envelope, p: Payload): Applied {
  const { cardId, columnId, after } = p.data as { cardId: string; columnId: string; after: string | null };
  const card = getOwn(s.cards, cardId);
  if (!card || card.archived || after === cardId || columnIndex(s, columnId) < 0) return false;
  removeFromColumn(s, card.columnId, cardId);
  editColumn(s, columnId, (col) => ({ cards: insertAfter(col.cards, cardId, after) }));
  s.cards[cardId] = withHistory({ ...card, columnId }, env, p, { cardId, columnId });
  return { cardId, columnId };
}

function applyCardUpdated(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    const next: Partial<Card> = {};
    for (const key of CARD_FIELDS) if (Object.hasOwn(p.data, key)) next[key] = p.data[key] as never;
    if (next.title !== undefined) next.title = titleOf(p);
    const { startDate, dueDate } = { ...c, ...next };
    return startDate !== null && dueDate !== null && startDate > dueDate ? null : next;
  });
}

function applyCardArchived(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    if (c.archived) return null;
    removeFromColumn(s, c.columnId, p.data.cardId as string);
    return { archived: true };
  });
}

function applyCardRestored(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    const columnId = (s.columns[columnIndex(s, c.columnId)] ?? s.columns[0])?.columnId;
    if (!c.archived || columnId === undefined) return null;
    editColumn(s, columnId, (col) => ({ cards: [...col.cards, p.data.cardId as string] }));
    return { columnId, archived: false };
  });
}

function applyCardDeleted(s: BoardState, _: Envelope, p: Payload): Applied {
  const cardId = p.data.cardId as string;
  const card = getOwn(s.cards, cardId);
  if (!card) return false;
  removeFromColumn(s, card.columnId, cardId);
  delete s.cards[cardId];
  removeFromCards(s, "blockedBy", cardId);
  return { cardId };
}

// removeFromCards takes an id that is gone out of a list of every card, archived ones too.
function removeFromCards(s: BoardState, list: "blockedBy" | "labels", id: string): void {
  for (const [cardId, c] of Object.entries(s.cards)) {
    if (c[list].includes(id)) s.cards[cardId] = { ...c, [list]: removeID(c[list], id) };
  }
}

// applyLabelCreated applies label.created (PROTOCOL.md §4.3 "Label names", §4.5 rule 13): the
// labelId must be new and the name's labelKey must not collide with another label's. Label names
// are stored trimmed. Label events add no card history.
function applyLabelCreated(s: BoardState, _: Envelope, p: Payload): boolean {
  const labelId = p.data.labelId as string;
  const name = nameOf(p);
  if (getOwn(s.labels, labelId) !== undefined || isLabelNameTaken(s, name, labelId)) return false;
  s.labels[labelId] = { name, color: p.data.color as Label["color"] };
  return true;
}

// applyLabelUpdated applies label.updated: at least one of name (its own key is fine, so "Bug" →
// "bug" is allowed) and color; a name colliding with another label's key is ignored.
function applyLabelUpdated(s: BoardState, _: Envelope, p: Payload): boolean {
  const labelId = p.data.labelId as string;
  const cur = getOwn(s.labels, labelId);
  if (cur === undefined) return false;
  const name = p.data.name === undefined ? cur.name : nameOf(p);
  if (p.data.name !== undefined && isLabelNameTaken(s, name, labelId)) return false;
  s.labels[labelId] = { name, color: (p.data.color as Label["color"] | undefined) ?? cur.color };
  return true;
}

// applyLabelDeleted applies label.deleted: the label is removed from the room's set and from every
// card (archived cards too).
function applyLabelDeleted(s: BoardState, _: Envelope, p: Payload): boolean {
  const labelId = p.data.labelId as string;
  if (getOwn(s.labels, labelId) === undefined) return false;
  delete s.labels[labelId];
  removeFromCards(s, "labels", labelId);
  return true;
}

// applyCardLabeled applies card.labeled: the card and label must exist and the label must not be
// on the card already.
function applyCardLabeled(s: BoardState, env: Envelope, p: Payload): Applied {
  const id = p.data.labelId as string;
  return getOwn(s.labels, id) !== undefined && editList(s, env, p, "labels", id, true);
}

// applyCardUnlabeled applies card.unlabeled: the label must be on the card.
function applyCardUnlabeled(s: BoardState, env: Envelope, p: Payload): Applied {
  return editList(s, env, p, "labels", p.data.labelId as string, false);
}

// applyCardAssigned applies card.assigned (PROTOCOL.md §4.5 rule 7): the memberId must be "ai" or
// a known member and not already an assignee; assignment order is kept. Archived cards allowed.
function applyCardAssigned(s: BoardState, env: Envelope, p: Payload): Applied {
  const id = p.data.memberId as string;
  return (id === "ai" || getOwn(s.members, id) !== undefined) && editList(s, env, p, "assignees", id, true);
}

// applyCardUnassigned applies card.unassigned: the memberId must be an assignee of the card.
function applyCardUnassigned(s: BoardState, env: Envelope, p: Payload): Applied {
  return editList(s, env, p, "assignees", p.data.memberId as string, false);
}

// applyLinkAdded applies link.added (P2-11, PROTOCOL.md §4.3): the card must exist and the linkId
// must be new on it. URL and title are stored trimmed; the same URL twice on one card is allowed
// (different link ids). Archived cards allowed.
function applyLinkAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const linkId = p.data.linkId as string;
  return editCard(s, env, p, ({ links }) =>
    links.some((l) => l.linkId === linkId)
      ? null
      : { links: [...links, { linkId, url: trimAscii(p.data.url as string), title: titleOf(p) }] });
}

// without returns the list without the item that has the id, or null when it is not there.
function without<T>(list: T[], id: unknown, idOf: (item: T) => string): T[] | null {
  const rest = list.filter((item) => idOf(item) !== id);
  return rest.length === list.length ? null : rest;
}

// applyLinkDeleted applies link.deleted: the linkId must be on the card. Archived cards allowed.
function applyLinkDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    const links = without(c.links, p.data.linkId, (l) => l.linkId);
    return links && { links };
  });
}

// applyDependencyAdded applies dependency.added (P2-12, PROTOCOL.md §4.5 rule 14): both cards
// must exist, the pair must be new and must not create a cycle.
function applyDependencyAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const id = p.data.blockedBy as string;
  if (getOwn(s.cards, id) === undefined || wouldCreateCycle(s, p.data.cardId as string, id)) return false;
  return editList(s, env, p, "blockedBy", id, true);
}

// applyDependencyRemoved applies dependency.removed: the pair must exist on the card.
function applyDependencyRemoved(s: BoardState, env: Envelope, p: Payload): Applied {
  return editList(s, env, p, "blockedBy", p.data.blockedBy as string, false);
}

// applyChecklistAdded applies checklist.added (PROTOCOL.md §4.5 rules 5, 6, 11). Archived cards are
// allowed; a duplicate itemId in the card is ignored. The text is stored trimmed.
function applyChecklistAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const { itemId, text, after } = p.data as { itemId: string; text: string; after: string | null };
  return editCard(s, env, p, ({ checklist }) =>
    checklist.some((it) => it.itemId === itemId)
      ? null
      : { checklist: insertItemAfter(checklist, { itemId, text: trimAscii(text), done: false }, after, itemIdOf) });
}

// applyChecklistUpdated applies checklist.updated: the item must exist; only the present fields
// change (text stored trimmed).
function applyChecklistUpdated(s: BoardState, env: Envelope, p: Payload): Applied {
  const { itemId, text, done } = p.data as { itemId: string; text?: string; done?: boolean };
  return editCard(s, env, p, ({ checklist }) =>
    checklist.some((it) => it.itemId === itemId)
      ? {
          checklist: checklist.map((it) =>
            it.itemId === itemId ? { itemId, text: text === undefined ? it.text : trimAscii(text), done: done ?? it.done } : it),
        }
      : null);
}

// applyChecklistMoved applies checklist.moved: remove from the old position first, then insert by
// the after rule (§4.5 rule 5); after equal to the item itself is ignored.
function applyChecklistMoved(s: BoardState, env: Envelope, p: Payload): Applied {
  const { itemId, after } = p.data as { itemId: string; after: string | null };
  return editCard(s, env, p, ({ checklist }) => {
    const it = checklist.find((i) => i.itemId === itemId);
    return it === undefined || after === itemId
      ? null
      : { checklist: insertItemAfter(checklist.filter((i) => i !== it), it, after, itemIdOf) };
  });
}

// applyChecklistDeleted applies checklist.deleted: the item must exist in the card.
function applyChecklistDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, (c) => {
    const checklist = without(c.checklist, p.data.itemId, itemIdOf);
    return checklist && { checklist };
  });
}

// applyCommentAdded applies comment.added (PROTOCOL.md §4.5 rule 12): the card must exist and the
// commentId must be unused in it; the comment is appended at the end with at = envelope ts. The
// text is stored unchanged; comments on archived cards are allowed.
function applyCommentAdded(s: BoardState, env: Envelope, p: Payload): Applied {
  const { commentId, text } = p.data as { commentId: string; text: string };
  return editCard(s, env, p, ({ comments }) =>
    comments.some((it) => it.commentId === commentId)
      ? null
      : { comments: [...comments, { commentId, by: p.by, at: env.ts, text, edited: false }] });
}

// applyCommentEdited applies comment.edited: the comment must exist and the payload by must equal
// the comment's by; the text is replaced (stored unchanged) and edited set, at stays.
function applyCommentEdited(s: BoardState, env: Envelope, p: Payload): Applied {
  const { commentId, text } = p.data as { commentId: string; text: string };
  return editCard(s, env, p, ({ comments }) =>
    comments.find((it) => it.commentId === commentId)?.by === p.by
      ? { comments: comments.map((it) => (it.commentId === commentId ? { ...it, text, edited: true } : it)) }
      : null);
}

// applyCommentDeleted applies comment.deleted: the comment must exist; the payload by equals the
// comment's by, or the envelope actor is the owner link.
function applyCommentDeleted(s: BoardState, env: Envelope, p: Payload): Applied {
  return editCard(s, env, p, ({ comments }) => {
    const it = comments.find((i) => i.commentId === p.data.commentId);
    return it === undefined || (p.by !== it.by && env.actor !== ACTOR_LINK_OWNER)
      ? null
      : { comments: comments.filter((i) => i !== it) };
  });
}
