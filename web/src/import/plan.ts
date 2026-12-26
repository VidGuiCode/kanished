// Turns a board into the events that build it again in a fresh room: new ids for everything, all of it by
// the person who moves it. Nothing is sent here. dryRun tells before the move whether every event fits.
import { fmtTime, oneLine } from "../export/markdown";
import { roomTitle } from "../device/rooms";
import { archivedCards, memberLabel } from "../model/derived";
import { labelKey } from "../model/labels";
import { getOwn } from "../model/records";
import { applyToDraft, initialState } from "../model/reducer";
import {
  ACTOR_LINK_OWNER,
  MAX_COMMENT,
  MAX_LABEL_NAME,
  T_CARD_ARCHIVED,
  T_CARD_ASSIGNED,
  T_CARD_CREATED,
  T_CARD_LABELED,
  T_CARD_UPDATED,
  T_CHECKLIST_ADDED,
  T_CHECKLIST_UPDATED,
  T_COLUMN_UPDATED,
  T_COMMENT_ADDED,
  T_DEPENDENCY_ADDED,
  T_LABEL_CREATED,
  T_LINK_ADDED,
  T_MEMBER_JOINED,
  T_ROOM_CREATED,
  type BoardState,
  type Comment,
} from "../model/types";
import { cut, trimAscii } from "../model/validate";

export interface PlannedEvent {
  type: string;
  data: Record<string, unknown>;
}

export interface ImportPlan {
  roomName: string;
  columns: { columnId: string; title: string; done: boolean }[];
  events: PlannedEvent[];
  cardCount: number;
  columnCount: number;
}

// signed is a comment with its author and its time on top. The limit of a comment counts both, so the end of a
// very long text can need a second comment; "…" on both sides shows the cut.
function signed(state: BoardState, { by, at, text, edited }: Comment): string[] {
  // Without the spaces around the text, which its limit does not count: they would count here, or make an event too large.
  const all = `**${oneLine(memberLabel(state, by))}** · ${fmtTime(at)}${edited ? " (edited)" : ""}\n\n${trimAscii(text)}`;
  const chars = [...all];
  if (chars.length <= MAX_COMMENT) return [all];
  const first = chars.splice(0, MAX_COMMENT - 1);
  return [`${first.join("")}…`, `…${chars.join("")}`];
}

// planImport returns the columns of the new room and the events after room.created, in order. newId
// returns a fresh id of 8 bytes. joined are the members who are in the new room already, old id to new id:
// the person who moves the board does not come a second time.
// An agent keeps the form of an agent's id, so it is never taken for a person. No token has the new id: the
// tokens stay behind, and the agent counts as revoked (PROTOCOL.md §9.1).
export function planImport(state: BoardState, newId: () => string, joined: Readonly<Record<string, string>> = {}): ImportPlan {
  const events: PlannedEvent[] = [];
  const add = (type: string, data: PlannedEvent["data"]): void => {
    events.push({ type, data });
  };
  const fresh = (ids: string[]): Map<string, string> => new Map(ids.map((id) => [id, newId()]));
  const members = new Map([["ai", "ai"], ...Object.entries(joined)]);
  for (const [id, { name, kind }] of Object.entries(state.members)) {
    if (members.has(id)) continue;
    const memberId = (kind === "agent" ? "tok_" : "") + newId();
    members.set(id, memberId);
    add(T_MEMBER_JOINED, { memberId, name, kind });
  }
  const labels = fresh(Object.keys(state.labels));
  // The first character stays: it gives the column its colour (model/paper.ts).
  const columns = new Map(state.columns.map(({ columnId: id }) => [id, id.charAt(0) + newId().slice(1)]));
  const cards = new Map<string, string>();

  // An old board can have two labels with one name, which a new one refuses: the second gets a number.
  const taken = new Set<string>();
  for (const [id, label] of Object.entries(state.labels)) {
    let { name } = label;
    for (let n = 2; taken.has(labelKey(name)); n++) name = `${cut(label.name, MAX_LABEL_NAME - 4)} ${n}`;
    taken.add(labelKey(name));
    add(T_LABEL_CREATED, { labelId: labels.get(id), name, color: label.color });
  }

  // addCard adds a card with all it holds and returns its new id: the next card stands after it.
  const addCard = (id: string, columnId: string | undefined, after: string | null, given?: string): string | null => {
    const card = getOwn(state.cards, id);
    if (!card || cards.has(id)) return after;
    const cardId = given ?? newId();
    cards.set(id, cardId);
    const on = (type: string, data: PlannedEvent["data"]): void => add(type, { cardId, ...data });
    on(T_CARD_CREATED, { columnId, title: card.title, after });
    // On its own: a long description can fill an event to the last byte.
    if (card.description) on(T_CARD_UPDATED, { description: card.description });
    const fields = (["priority", "startDate", "dueDate"] as const).filter((key) => card[key] !== null && card[key] !== "none");
    if (fields.length > 0) on(T_CARD_UPDATED, Object.fromEntries(fields.map((key) => [key, card[key]])));
    for (const l of card.labels) if (labels.has(l)) on(T_CARD_LABELED, { labelId: labels.get(l) });
    for (const m of card.assignees) if (members.has(m)) on(T_CARD_ASSIGNED, { memberId: members.get(m) });
    let above: string | null = null;
    for (const { text, done } of card.checklist) {
      const itemId = newId();
      on(T_CHECKLIST_ADDED, { itemId, text, after: above });
      if (done) on(T_CHECKLIST_UPDATED, { itemId, done });
      above = itemId;
    }
    for (const { url, title } of card.links) on(T_LINK_ADDED, { linkId: newId(), url, title });
    for (const text of card.comments.flatMap((c) => signed(state, c))) on(T_COMMENT_ADDED, { commentId: newId(), text });
    if (card.archived) on(T_CARD_ARCHIVED, {});
    return cardId;
  };
  for (const c of state.columns) {
    let after: string | null = null;
    for (const id of c.cards) after = addCard(id, columns.get(c.columnId), after);
  }
  // The other cards are the archived ones, the oldest first, so that the newest is on top again. Events
  // that are sent together get one time, and then the id decides the order: the oldest gets the smallest. The
  // list of all cards behind them leaves none out, whatever the board says about it.
  const archived = archivedCards(state).reverse();
  const ids = archived.map(() => newId()).sort();
  for (const id of [...archived, ...Object.keys(state.cards)]) {
    addCard(id, columns.get(state.cards[id]?.columnId ?? "") ?? columns.values().next().value, null, ids.shift());
  }
  for (const [id, cardId] of cards) {
    for (const b of state.cards[id]?.blockedBy ?? []) if (cards.has(b)) add(T_DEPENDENCY_ADDED, { cardId, blockedBy: cards.get(b) });
  }
  // Last, so that no limit stands in the way of the cards.
  for (const { columnId, limit } of state.columns) if (limit !== null) add(T_COLUMN_UPDATED, { columnId: columns.get(columnId), limit });

  return {
    roomName: roomTitle(state.name),
    columns: state.columns.map(({ columnId, title, done }) => ({ columnId: columns.get(columnId) as string, title, done })),
    events,
    cardCount: cards.size,
    columnCount: columns.size,
  };
}

// dryRun applies the plan to an empty board and returns how many of its events the new room would ignore. by is
// the member id of the person who moves the board.
export function dryRun({ roomName, columns, events }: ImportPlan, importerName: string, by = "importer000"): number {
  const state = initialState();
  [
    { type: T_ROOM_CREATED, data: { name: roomName, columns } },
    { type: T_MEMBER_JOINED, data: { memberId: by, name: importerName, kind: "human" } },
    ...events,
  ].forEach(({ type, data }, i) => {
    applyToDraft(state, { seq: i + 1, id: "", actor: ACTOR_LINK_OWNER, ts: 0, blob: "" }, { v: 1, type, by, at: 0, data });
  });
  return state.ignored;
}
