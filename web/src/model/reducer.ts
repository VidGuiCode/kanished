// The pure board reducer (PROTOCOL.md §4.5), a port of Go internal/events/apply.go. apply never
// mutates its input: it returns a new state that shares only the unchanged parts (copy-on-write).
// A replay of many events copies the board once (draftOf) and applies them to that copy
// (applyToDraft); a copy per event would make loading a room cost the square of its cards.
// Never throws — a caught exception counts as ignored.
import type { AuditEntry, BoardState, Card, Column, Envelope, EventData, Limits, Payload } from "./types";
import {
  ACTOR_LINK_EDIT,
  ACTOR_LINK_OWNER,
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
import { columnOf, copyRecord, emptyRecord, getOwn } from "./records";
import { TOKEN_MEMBER_ID_RE, trimAscii, validatePayload } from "./validate";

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

// draftOf returns a copy of the state for applyToDraft: its top level, its columns and its collections
// (members, cards, labels, audit) are its own, while the cards, members and labels in them are
// shared and therefore replaced, never changed; so is the list of cards of a column. The board records are
// copied with copyRecord: a spread would give them Object.prototype again.
export function draftOf(s: BoardState): BoardState {
  return withLimits({
    ...s,
    members: copyRecord(s.members),
    columns: s.columns.map((c) => ({ ...c })),
    cards: copyRecord(s.cards),
    labels: copyRecord(s.labels),
    audit: [...s.audit],
  }, limitsOf(s));
}

// insertItemAfter returns a new list with item per PROTOCOL.md §4.5 rule 5: after null at index 0,
// directly after the reference when found, at the end when the reference is missing.
function insertItemAfter<T>(list: readonly T[], item: T, after: string | null, idOf: (item: T) => string): T[] {
  const at = after === null ? 0 : list.findIndex((other) => idOf(other) === after) + 1 || list.length;
  return [...list.slice(0, at), item, ...list.slice(at)];
}

// insertAfter is insertItemAfter for a list of ids.
export const insertAfter = (list: readonly string[], id: string, after: string | null): string[] =>
  insertItemAfter(list, id, after, (other) => other);

// removeID returns a new array without id.
const removeID = (list: readonly string[], id: string): string[] => list.filter((v) => v !== id);

// Named holds the card and the column that the history of an event names, in this order.
type Named = { cardId?: string; columnId?: string };

// Applied is what became of an event: false when it did not fit the board, or what it names.
type Applied = Named | false;

// Stamp is the entry of an event in the audit, without what it names.
type Stamp = Omit<AuditEntry, keyof Named>;

// withHistory returns the card with the event as the newest entry of its history.
function withHistory(card: Card, { seq, type, by, at }: Stamp, named: Named): Card {
  return { ...card, history: [...card.history, { seq, type, by, at, ...named }].slice(-MAX_HISTORY_PER_CARD) };
}

// editCard applies an event to the card it names: change returns the new fields, and the event joins
// the card's history. change returns null for an event that does not fit the card, which stays as it was.
function editCard(s: BoardState, { cardId }: EventData, e: Stamp, change: (c: Card) => Partial<Card> | null): Applied {
  const card = getOwn(s.cards, cardId);
  const fields = card && change(card);
  if (!fields) return false;
  s.cards[cardId] = withHistory({ ...card, ...fields }, e, { cardId });
  return { cardId };
}

// addId and dropId are editCard for a list of ids: the event adds the id at the end or takes it out. It
// does not fit when that is so already.
type IdList = "assignees" | "blockedBy" | "labels";

const addId = (s: BoardState, d: EventData, e: Stamp, list: IdList, id: string): Applied =>
  editCard(s, d, e, (c) => (c[list].includes(id) ? null : { [list]: [...c[list], id] }));

const dropId = (s: BoardState, d: EventData, e: Stamp, list: IdList, id: string): Applied =>
  editCard(s, d, e, (c) => (c[list].includes(id) ? { [list]: removeID(c[list], id) } : null));

// removeFromCards takes an id that is gone out of a list of every card, archived ones too.
function removeFromCards(s: BoardState, list: IdList, id: string): void {
  for (const [cardId, c] of Object.entries(s.cards)) {
    if (c[list].includes(id)) s.cards[cardId] = { ...c, [list]: removeID(c[list], id) };
  }
}

// editColumn gives a column new values; false when it does not exist.
function editColumn(s: BoardState, columnId: string, change: (c: Column) => Partial<Column>): Applied {
  const col = columnOf(s, columnId);
  if (col === undefined) return false;
  Object.assign(col, change(col));
  return { columnId };
}

// removeFromColumn takes the card out of the list of its column, if that column still exists.
function removeFromColumn(s: BoardState, columnId: string, cardId: string): void {
  editColumn(s, columnId, ({ cards }) => ({ cards: removeID(cards, cardId) }));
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
  if (v.ok && actorAllowed(env, v.payload)) {
    const { type, by, data } = v.payload;
    const e: Stamp = { seq: env.seq, type, by, actor: env.actor, at: env.ts };
    let named: Applied | undefined;
    try {
      named = APPLY[type]?.(next, data as EventData, e);
    } catch {
      // An event that breaks a rule nobody thought of counts as ignored.
    }
    if (named) {
      next.audit.push({ ...e, ...named });
      if (next.audit.length > MAX_AUDIT) next.audit.shift();
      return true;
    }
  }
  next.ignored += 1;
  return false;
}

const TOKEN_ACTOR_RE = /^token:([A-Za-z0-9_-]{11})$/;

// actorAllowed: the payload's author must match the server-assigned actor (PROTOCOL.md §4.5
// rule 18, OQ-20). B1: a by "tok_X" counts only under the actor "token:X", except the creator's browser
// announcing the token (member.joined for that same id from link:edit or link:owner). B2: under the actor
// "token:X" only the by "tok_X" counts. Port of Go actorAllowed.
function actorAllowed({ actor }: Envelope, { type, by, data }: Payload): boolean {
  const id = TOKEN_ACTOR_RE.exec(actor)?.[1];
  if (id !== undefined) return by === `tok_${id}`;
  const announces = type === T_MEMBER_JOINED && (actor === ACTOR_LINK_EDIT || actor === ACTOR_LINK_OWNER) && data.memberId === by;
  return announces || !TOKEN_MEMBER_ID_RE.test(by);
}

// APPLY holds what every event type does to the board. A name, a title and the text of a checklist item are
// stored trimmed. Everything works on archived cards too, unless it says otherwise.
const APPLY: Readonly<Record<string, (s: BoardState, d: EventData, e: Stamp) => Applied>> = {
  [T_ROOM_CREATED](s, d, e) {
    if (e.seq !== 1 || s.columns.length !== 0) return false;
    s.name = trimAscii(d.name);
    s.columns = d.columns.map(({ columnId, title, done }) => ({ columnId, title: trimAscii(title), done, limit: null, cards: [] }));
    return {};
  },
  [T_ROOM_RENAMED](s, d, e) {
    if (e.actor !== ACTOR_LINK_OWNER) return false;
    s.name = trimAscii(d.name);
    return {};
  },

  // Joining again with the same id changes the name and the kind.
  [T_MEMBER_JOINED](s, { memberId, name, kind }) {
    s.members[memberId] = { name: trimAscii(name), kind };
    return {};
  },
  [T_MEMBER_RENAMED](s, { memberId, name }) {
    const m = getOwn(s.members, memberId);
    if (!m) return false;
    s.members[memberId] = { name: trimAscii(name), kind: m.kind };
    return {};
  },

  [T_COLUMN_CREATED](s, { columnId, title, after }) {
    if (columnOf(s, columnId)) return false;
    s.columns = insertItemAfter(s.columns, { columnId, title: trimAscii(title), done: false, limit: null, cards: [] }, after, (c) => c.columnId);
    return { columnId };
  },
  [T_COLUMN_RENAMED]: (s, d) => editColumn(s, d.columnId, () => ({ title: trimAscii(d.title) })),
  [T_COLUMN_MOVED](s, { columnId, after }) {
    const col = columnOf(s, columnId);
    if (!col || after === columnId) return false;
    s.columns = insertItemAfter(s.columns.filter((c) => c !== col), col, after, (c) => c.columnId);
    return { columnId };
  },
  [T_COLUMN_UPDATED]: (s, d) =>
    editColumn(s, d.columnId, (c) => ({ done: d.done ?? c.done, limit: d.limit === undefined ? c.limit : d.limit })),
  // Its cards are archived. The last column stays.
  [T_COLUMN_DELETED](s, { columnId }, e) {
    const col = columnOf(s, columnId);
    if (!col || s.columns.length === 1) return false;
    for (const cardId of col.cards) {
      const card = getOwn(s.cards, cardId);
      if (card) s.cards[cardId] = withHistory({ ...card, archived: true }, e, { cardId, columnId });
    }
    s.columns = s.columns.filter((c) => c !== col);
    return { columnId };
  },

  [T_CARD_CREATED](s, { cardId, columnId, title, after }, e) {
    if (getOwn(s.cards, cardId) || !editColumn(s, columnId, ({ cards }) => ({ cards: insertAfter(cards, cardId, after) }))) return false;
    s.cards[cardId] = withHistory({
      title: trimAscii(title),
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
      createdBy: e.by,
      createdAt: e.at,
      history: [],
    }, e, { cardId, columnId });
    return { cardId, columnId };
  },
  // An archived card does not move.
  [T_CARD_MOVED](s, { cardId, columnId, after }, e) {
    const card = getOwn(s.cards, cardId);
    if (!card || card.archived || after === cardId || !columnOf(s, columnId)) return false;
    removeFromColumn(s, card.columnId, cardId);
    editColumn(s, columnId, ({ cards }) => ({ cards: insertAfter(cards, cardId, after) }));
    s.cards[cardId] = withHistory({ ...card, columnId }, e, { cardId, columnId });
    return { cardId, columnId };
  },
  [T_CARD_UPDATED]: (s, d, e) => editCard(s, d, e, (c) => {
    const next: Partial<Card> = {};
    for (const key of CARD_FIELDS) if (d[key] !== undefined) next[key] = d[key] as never;
    if (next.title !== undefined) next.title = trimAscii(next.title);
    const { startDate, dueDate } = { ...c, ...next };
    return startDate !== null && dueDate !== null && startDate > dueDate ? null : next;
  }),
  [T_CARD_ARCHIVED]: (s, d, e) => editCard(s, d, e, (c) => {
    if (c.archived) return null;
    removeFromColumn(s, c.columnId, d.cardId);
    return { archived: true };
  }),
  // A restored card goes to the end of its column, or of the first one when that is gone.
  [T_CARD_RESTORED]: (s, d, e) => editCard(s, d, e, (c) => {
    const col = columnOf(s, c.columnId) ?? s.columns[0];
    if (!c.archived || !col) return null;
    col.cards = [...col.cards, d.cardId];
    return { columnId: col.columnId, archived: false };
  }),
  [T_CARD_DELETED](s, { cardId }) {
    const card = getOwn(s.cards, cardId);
    if (!card) return false;
    removeFromColumn(s, card.columnId, cardId);
    delete s.cards[cardId];
    removeFromCards(s, "blockedBy", cardId);
    return { cardId };
  },
  // The assignee is "ai" or a known member (PROTOCOL.md §4.5 rule 7); the order of the assignments is kept.
  [T_CARD_ASSIGNED]: (s, d, e) =>
    (d.memberId === "ai" || getOwn(s.members, d.memberId) !== undefined) && addId(s, d, e, "assignees", d.memberId),
  [T_CARD_UNASSIGNED]: (s, d, e) => dropId(s, d, e, "assignees", d.memberId),

  // No two labels have the same labelKey (PROTOCOL.md §4.3 "Label names", §4.5 rule 13); a label may keep its
  // own, so "Bug" becomes "bug". Label events add no card history.
  [T_LABEL_CREATED](s, { labelId, name, color }) {
    if (getOwn(s.labels, labelId) || isLabelNameTaken(s, name, labelId)) return false;
    s.labels[labelId] = { name: trimAscii(name), color };
    return {};
  },
  [T_LABEL_UPDATED](s, { labelId, name, color }) {
    const cur = getOwn(s.labels, labelId);
    if (!cur || (name !== undefined && isLabelNameTaken(s, name, labelId))) return false;
    s.labels[labelId] = { name: trimAscii(name ?? cur.name), color: color ?? cur.color };
    return {};
  },
  [T_LABEL_DELETED](s, { labelId }) {
    if (!getOwn(s.labels, labelId)) return false;
    delete s.labels[labelId];
    removeFromCards(s, "labels", labelId);
    return {};
  },
  [T_CARD_LABELED]: (s, d, e) => getOwn(s.labels, d.labelId) !== undefined && addId(s, d, e, "labels", d.labelId),
  [T_CARD_UNLABELED]: (s, d, e) => dropId(s, d, e, "labels", d.labelId),

  // The same URL twice on one card is allowed, with different link ids (P2-11).
  [T_LINK_ADDED]: (s, d, e) => editCard(s, d, e, ({ links }) =>
    links.some((l) => l.linkId === d.linkId)
      ? null
      : { links: [...links, { linkId: d.linkId, url: trimAscii(d.url), title: trimAscii(d.title) }] }),
  [T_LINK_DELETED]: (s, d, e) => editCard(s, d, e, ({ links }) =>
    links.some((l) => l.linkId === d.linkId) ? { links: links.filter((l) => l.linkId !== d.linkId) } : null),

  // Both cards must exist, the pair must be new and must not create a cycle (PROTOCOL.md §4.5 rule 14).
  [T_DEPENDENCY_ADDED]: (s, d, e) =>
    getOwn(s.cards, d.blockedBy) !== undefined && !wouldCreateCycle(s, d.cardId, d.blockedBy) && addId(s, d, e, "blockedBy", d.blockedBy),
  [T_DEPENDENCY_REMOVED]: (s, d, e) => dropId(s, d, e, "blockedBy", d.blockedBy),

  // PROTOCOL.md §4.5 rules 5, 6 and 11.
  [T_CHECKLIST_ADDED]: (s, d, e) => editCard(s, d, e, ({ checklist }) =>
    checklist.some((it) => it.itemId === d.itemId)
      ? null
      : { checklist: insertItemAfter(checklist, { itemId: d.itemId, text: trimAscii(d.text), done: false }, d.after, (it) => it.itemId) }),
  [T_CHECKLIST_UPDATED]: (s, d, e) => editCard(s, d, e, ({ checklist }) =>
    checklist.some((it) => it.itemId === d.itemId)
      ? { checklist: checklist.map((it) => (it.itemId === d.itemId ? { ...it, text: trimAscii(d.text ?? it.text), done: d.done ?? it.done } : it)) }
      : null),
  [T_CHECKLIST_MOVED]: (s, d, e) => editCard(s, d, e, ({ checklist }) => {
    const it = checklist.find((i) => i.itemId === d.itemId);
    return !it || d.after === d.itemId
      ? null
      : { checklist: insertItemAfter(checklist.filter((i) => i !== it), it, d.after, (i) => i.itemId) };
  }),
  [T_CHECKLIST_DELETED]: (s, d, e) => editCard(s, d, e, ({ checklist }) =>
    checklist.some((it) => it.itemId === d.itemId) ? { checklist: checklist.filter((it) => it.itemId !== d.itemId) } : null),

  // PROTOCOL.md §4.5 rule 12: the text is stored unchanged, at stays the time of the first envelope. Only its
  // author edits a comment; the owner link may delete it too.
  [T_COMMENT_ADDED]: (s, d, e) => editCard(s, d, e, ({ comments }) =>
    comments.some((it) => it.commentId === d.commentId)
      ? null
      : { comments: [...comments, { commentId: d.commentId, by: e.by, at: e.at, text: d.text, edited: false }] }),
  [T_COMMENT_EDITED]: (s, d, e) => editCard(s, d, e, ({ comments }) =>
    comments.find((it) => it.commentId === d.commentId)?.by === e.by
      ? { comments: comments.map((it) => (it.commentId === d.commentId ? { ...it, text: d.text, edited: true } : it)) }
      : null),
  [T_COMMENT_DELETED]: (s, d, e) => editCard(s, d, e, ({ comments }) => {
    const it = comments.find((i) => i.commentId === d.commentId);
    return !it || (e.by !== it.by && e.actor !== ACTOR_LINK_OWNER) ? null : { comments: comments.filter((i) => i !== it) };
  }),
};
