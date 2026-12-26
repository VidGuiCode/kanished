// Card history and room activity sentences (P2-15, FR-CARD-07/FR-SYNC-05): both lists are built
// from the board state. The stored entries carry no old or new values (PROTOCOL.md §5), so the
// "what" of a line (who was assigned, which field changed, the old and new name, which column
// setting) comes from an EntryDetail that the session records from the event itself when it
// applies it (entryDetail, P2-FIX-25). An entry without a detail (older than the snapshot the
// board loaded from) keeps the general line. Column titles are looked up in the current state; a
// column that no longer exists is "a deleted column", a card that no longer exists is "a card".
// All text is plain words built with string concatenation; card titles are user content and are
// never parsed as HTML anywhere.
import {
  CARD_FIELDS, T_CARD_ARCHIVED, T_CARD_ASSIGNED, T_CARD_CREATED, T_CARD_DELETED, T_CARD_LABELED, T_CARD_MOVED,
  T_CARD_RESTORED, T_CARD_UNASSIGNED, T_CARD_UNLABELED, T_CARD_UPDATED, T_CHECKLIST_ADDED, T_CHECKLIST_DELETED,
  T_CHECKLIST_MOVED, T_CHECKLIST_UPDATED, T_COLUMN_CREATED, T_COLUMN_DELETED, T_COLUMN_MOVED, T_COLUMN_RENAMED,
  T_COLUMN_UPDATED, T_COMMENT_ADDED, T_COMMENT_DELETED, T_COMMENT_EDITED, T_DEPENDENCY_ADDED,
  T_DEPENDENCY_REMOVED, T_LABEL_CREATED, T_LABEL_DELETED, T_LABEL_UPDATED, T_LINK_ADDED, T_LINK_DELETED,
  T_MEMBER_JOINED, T_MEMBER_RENAMED, T_ROOM_CREATED, T_ROOM_RENAMED,
} from "./types";
import type { AuditEntry, BoardState, CardField, ChecklistItem, EventData, HistoryEntry, Payload } from "./types";
import { memberLabel } from "./derived";
import type { RevokedLookup } from "./derived";
import { linkHost } from "./links";
import { findRun, inWord, isPunct, isWs, runLength } from "./runs";
import { columnOf, emptyRecord, getOwn } from "./records";

export type Scope = "card" | "room";

export interface ActivityLine {
  seq: number;
  at: number;
  who: string;
  text: string;
  via: string;
  cardId: string | null; // the entry's cardId when that card still exists, else null
  // Where the card's quoted title starts in text, or -1 when the line has none. A line can quote
  // other user text before it (a checklist item, a label), so the place is never searched for.
  cardAt: number;
}

const MAX_TITLE = 60; // code points shown of a card title, a checklist item or a link title

// EntryLike is the part of a history or audit entry describeEntry needs. Both entry kinds
// (PROTOCOL.md §5) fit it; cardId and columnId are optional context fields, by is the actor's
// member id (needed to say "themselves" and "their name").
export type EntryLike = { type: string; by?: string; cardId?: string; columnId?: string };

const FIELD_TEXT: Record<CardField, string> = {
  title: "the title",
  description: "the description",
  priority: "the priority",
  startDate: "the start date",
  dueDate: "the due date",
};

// EntryDetail is what one applied event says beyond its stored entry (P2-FIX-25). It lives only
// in the session's memory, never in the board state, a snapshot or a log (rule 10).
// - memberId: card.assigned / card.unassigned (the assignee), member.renamed (the renamed member),
//   member.joined (the new member)
// - fields: card.updated, the changed fields in CARD_FIELDS order
// - from / to: the old and new name of member.renamed, room.renamed, column.renamed and a
//   label.updated that carries a name; to alone is the label's name when only its colour changed
// - done / limit: column.updated, the new value of each setting the event carries
// - colour: label.updated carries a colour
// - name: the thing a line is about (P2-FIX-36): the text of the checklist item of checklist.*
//   (with from, the old text, when checklist.updated changed it), the link of link.* in its
//   display form (the quoted title, or the host), the name of the label of label.created, label.deleted, card.labeled and
//   card.unlabeled, the name of an agent of member.joined
// - ticked: checklist.updated carries done, the stored new value
export interface EntryDetail {
  memberId?: string;
  fields?: CardField[];
  from?: string;
  to?: string;
  done?: boolean;
  limit?: number | null;
  colour?: boolean;
  name?: string;
  ticked?: boolean;
}

// DetailLookup returns the detail recorded for the event with that seq, if any.
export type DetailLookup = (seq: number) => EntryDetail | undefined;

// EventLike is the part of an applied event the detail is made from. The reducer applies only what
// validatePayload took, so the fields of the data have their types.
type EventLike = Pick<Payload, "type" | "data">;

// entryBefore keeps what entryDetail reads of the state before an event, for a replay that applies
// the event to the state itself: the columns and the one member, label and card the event names. It
// costs the same for every size of board.
export function entryBefore(state: BoardState, { data }: EventLike): BoardState {
  return {
    ...state,
    members: onlyRecord(state.members, data.memberId),
    labels: onlyRecord(state.labels, data.labelId),
    cards: onlyRecord(state.cards, data.cardId),
    columns: state.columns.map((c) => ({ ...c })),
  };
}

// onlyRecord returns a record with the entry id of r, or an empty one.
function onlyRecord<T>(r: Readonly<Record<string, T>>, id: unknown): Record<string, T> {
  const out = emptyRecord<T>();
  const entry = getOwn(r, id as string);
  if (entry !== undefined) out[id as string] = entry;
  return out;
}

// entryDetail builds the detail of one event that the reducer applied: before is the state just
// before the event, after the state it produced. Values come from the event (assignee id, which fields
// and settings it carries) and from the two states (old and new name, the stored new setting). null for
// an event whose line needs nothing more.
export function entryDetail(before: BoardState, after: BoardState, { type, data }: EventLike): EntryDetail | null {
  const { memberId, columnId, labelId, cardId, itemId, linkId } = data as EventData;
  const has = (key: string): boolean => Object.hasOwn(data, key);
  const item = (s: BoardState): ChecklistItem | undefined => getOwn(s.cards, cardId)?.checklist.find((it) => it.itemId === itemId);
  // What the event makes is only in the state after it, what it takes away only in the one before.
  const known = /\.(added|created)$/.test(type) ? after : before;
  switch (type) {
    case T_CARD_ASSIGNED:
    case T_CARD_UNASSIGNED:
      return { memberId };
    case T_CARD_UPDATED: {
      const fields = CARD_FIELDS.filter(has);
      return fields.length > 0 ? { fields } : null;
    }
    case T_MEMBER_JOINED: {
      const joined = getOwn(after.members, memberId);
      return { memberId, name: joined?.kind === "agent" ? joined.name : undefined };
    }
    case T_MEMBER_RENAMED:
      return renamed(getOwn(before.members, memberId)?.name, getOwn(after.members, memberId)?.name, { memberId });
    case T_ROOM_RENAMED:
      return renamed(before.name, after.name);
    case T_COLUMN_RENAMED:
      return renamed(columnOf(before, columnId)?.title, columnOf(after, columnId)?.title);
    case T_COLUMN_UPDATED: {
      const now = columnOf(after, columnId);
      return now === undefined ? null : { ...(has("done") && { done: now.done }), ...(has("limit") && { limit: now.limit }) };
    }
    case T_LABEL_UPDATED: {
      const d = renamed(getOwn(before.labels, labelId)?.name, getOwn(after.labels, labelId)?.name);
      return d && { from: has("name") ? d.from : undefined, to: d.to, colour: has("color") };
    }
    case T_LABEL_CREATED:
    case T_LABEL_DELETED:
    case T_CARD_LABELED:
    case T_CARD_UNLABELED:
      return named(getOwn(known.labels, labelId)?.name);
    case T_CHECKLIST_ADDED:
    case T_CHECKLIST_MOVED:
    case T_CHECKLIST_DELETED:
      return named(item(known)?.text);
    case T_CHECKLIST_UPDATED: {
      const old = item(before);
      const now = item(after);
      if (old === undefined || now === undefined) return null;
      return { name: now.text, from: old.text === now.text ? undefined : old.text, ticked: has("done") ? now.done : undefined };
    }
    case T_LINK_ADDED:
    case T_LINK_DELETED: {
      // A line calls a link by its title in quotes, or by its host when it has no title: the same two
      // forms the card shows.
      const link = getOwn(known.cards, cardId)?.links.find((l) => l.linkId === linkId);
      return named(link && (link.title === "" ? cut(linkHost(link.url)) : quotedCardTitle(link.title)));
    }
    default:
      return null;
  }
}

// named is the detail that only names the thing, or null when the state does not have it.
const named = (name?: string): EntryDetail | null => (name ? { name } : null);

// renamed is the detail of a thing that has another name now.
const renamed = (from?: string, to?: string, more?: EntryDetail): EntryDetail | null =>
  from === undefined || to === undefined ? null : { ...more, from, to };

// quoted puts a name or title in the curly quotes every line uses for user text.
function quoted(text: string): string {
  return `“${text}”`;
}

// actorText turns a credential from the envelope into its display form, "" when unknown.
export function actorText(actor: string): string {
  const role = /^link:(owner|edit|view)$/.exec(actor)?.[1];
  if (role !== undefined) return `via ${role} link`;
  return actor.startsWith("token:") ? "via API token" : "";
}

// SHORT are the lines that name nothing but the card.
const SHORT: Readonly<Record<string, string>> = {
  [T_CARD_ARCHIVED]: "archived",
  [T_CARD_RESTORED]: "restored",
  [T_COMMENT_ADDED]: "commented on",
  [T_COMMENT_EDITED]: "edited a comment on",
  [T_COMMENT_DELETED]: "deleted a comment on",
  [T_DEPENDENCY_REMOVED]: "removed a blocker from",
};

// describeEntry builds the verb phrase of one entry (without the actor's name). In scope "card"
// the concerned card is "this card"; in scope "room" it is its quoted title, or "a card" when the
// card is gone or the entry names none. A column part is left out when the entry has no columnId.
// d is the entry's EntryDetail; without it the line stays general.
// revoked marks an assignee whose API token was revoked (memberLabel). card replaces the part that
// names the card: activityLine builds a line a second time without it to find where the title stands.
export function describeEntry(
  state: BoardState,
  e: EntryLike,
  scope: Scope,
  d: EntryDetail = {},
  revoked?: RevokedLookup,
  card = cardText(state, e.cardId, scope),
): string {
  const col = columnText(state, e.columnId);
  const column = col ?? DELETED_COLUMN;
  const isLink = e.type.startsWith("link.");
  // The thing a checklist, link or label line names (P2-FIX-36). The name of a link is already in its
  // display form: no quotes around a host.
  const thing = d.name === undefined || isLink ? d.name : quoted(cut(e.type.startsWith("checklist.") ? plainItem(d.name) : d.name));
  // The card part that follows a named thing in room scope: a card's own history does not repeat "this
  // card" after it.
  const onCard = (word: string): string => (scope === "card" ? "" : ` ${word} ${card}`);
  const named = (verb: string, noun: string, word: string): string =>
    thing === undefined ? `${verb} a ${noun} ${word} ${card}` : `${verb} the ${noun} ${thing}${onCard(word)}`;
  const names = d.from === undefined || d.to === undefined ? "" : `${quoted(d.from)} to ${quoted(d.to)}`;
  const short = SHORT[e.type];
  if (short !== undefined) return `${short} ${card}`;
  switch (e.type) {
    case T_ROOM_CREATED:
      return "created the room";
    case T_ROOM_RENAMED:
      return names === "" ? "renamed the room" : `renamed the room from ${names}`;
    case T_MEMBER_JOINED:
      // Whoever makes the token of an AI agent writes this event for it. Whether it is a web app or a program
      // on a computer is not in the event. Without a detail nothing tells an agent from a person.
      if (thing !== undefined && d.memberId !== e.by) return `added the AI agent ${thing}`;
      return d.memberId === undefined && getOwn(state.members, e.by ?? "")?.kind === "human" && Object.values(state.members).some((m) => m.kind === "agent")
        ? "joined the room or added an AI agent"
        : "joined the room";
    case T_MEMBER_RENAMED:
      if (names === "") return "changed their name";
      return d.memberId !== undefined && e.by !== undefined && d.memberId !== e.by
        ? `changed the name of ${names}`
        : `changed their name from ${names}`;
    case T_COLUMN_CREATED:
      // A column created and then deleted has no name left: "a deleted column" would read as
      // "added the column a deleted column" (P2-REVIEW). Without a columnId the reducer recorded
      // no name at all, so the line stays general.
      if (col === null) return "added a column";
      return col === DELETED_COLUMN ? "added a column that is now deleted" : `added the column ${col}`;
    case T_COLUMN_RENAMED:
      return `renamed the column ${names || column}`;
    case T_COLUMN_MOVED:
      return `moved the column ${column}`;
    case T_COLUMN_UPDATED: {
      const limit = d.done === undefined ? `the card limit of ${column}` : "its card limit";
      const changes = [
        d.done === undefined ? "" : `marked ${column} as ${d.done ? "" : "not "}a done column`,
        d.limit === undefined ? "" : d.limit === null ? `removed ${limit}` : `set ${limit} to ${d.limit}`,
      ];
      return changes.filter(Boolean).join(" and ") || `changed the settings of ${column}`;
    }
    case T_COLUMN_DELETED:
      return scope === "card" ? "archived this card when its column was deleted" : "deleted a column";
    case T_CARD_CREATED:
      return `created ${card}${col === null ? "" : ` in ${col}`}`;
    case T_CARD_MOVED:
      return `moved ${card}${col === null ? "" : ` to ${col}`}`;
    case T_CARD_UPDATED:
      return d.fields?.length
        ? `changed ${d.fields.map((f) => FIELD_TEXT[f]).join(", ").replace(/, ([^,]*)$/, " and $1")}${onCard("of")}`
        : `edited ${card}`;
    case T_CARD_DELETED:
      return "deleted a card";
    case T_CARD_ASSIGNED:
    case T_CARD_UNASSIGNED: {
      const [verb, word] = e.type === T_CARD_ASSIGNED ? ["assigned", "to"] : ["unassigned", "from"];
      if (d.memberId === undefined) return `${verb} someone ${word} ${card}`;
      return `${verb} ${d.memberId === e.by ? "themselves" : memberLabel(state, d.memberId, revoked)}${onCard(word)}`;
    }
    case T_LABEL_CREATED:
      return thing === undefined ? "created a label" : `created the label ${thing}`;
    case T_LABEL_UPDATED:
      if (names !== "") return `renamed the label ${names}${d.colour ? " and changed its colour" : ""}`;
      return d.to !== undefined && d.colour ? `changed the colour of the label ${quoted(d.to)}` : "changed a label";
    case T_LABEL_DELETED:
      return thing === undefined ? "deleted a label" : `deleted the label ${thing}`;
    case T_CARD_LABELED:
      return named("added", "label", "to");
    case T_CARD_UNLABELED:
      return named("removed", "label", "from");
    case T_CHECKLIST_ADDED:
      return named("added", "checklist item", "to");
    case T_CHECKLIST_UPDATED: {
      const tick = d.ticked === undefined ? "" : `as ${d.ticked ? "" : "not "}done`;
      const old = d.from === undefined ? d.name : plainItem(d.from);
      // A change of the marks alone (bold, a link's address) reads the same before and after.
      if (thing !== undefined && old !== undefined && d.from !== undefined && old !== plainItem(d.name ?? "")) {
        return `renamed the checklist item ${quoted(cut(old))} to ${thing}${tick && ` and marked it ${tick}`}${onCard("on")}`;
      }
      return thing === undefined || tick === ""
        ? named("updated", "checklist item", "on")
        : `marked the checklist item ${thing} ${tick}${onCard("on")}`;
    }
    case T_CHECKLIST_MOVED:
      return thing === undefined ? `reordered the checklist of ${card}` : named("moved", "checklist item", "on");
    case T_CHECKLIST_DELETED:
      return named("removed", "checklist item", "from");
    case T_LINK_ADDED:
      return named("added", "link", "to");
    case T_LINK_DELETED:
      return named("removed", "link", "from");
    case T_DEPENDENCY_ADDED:
      return `marked ${card} as blocked`;
    default:
      return "made a change";
  }
}

const LINK = /\[([^[\]]+)\]\([^\s)]+\)/y;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]*)>/y;
const BARE_URL = /https?:\/\/[^\s<]*[^\s<*_]/y;

// plainItem is a checklist item's text without its inline Markdown marks (P2-FIX-54): the words the
// card shows, as plain text ("Ask **Marta**" → "Ask Marta"). It follows markdown/render.ts, which
// builds DOM nodes and so is not for the model. A mark without its partner is text and stays.
function plainItem(src: string): string {
  const out: string[] = [];
  const open: { mark: string; length: number; at: number }[] = []; // runs of * or _ without a closer yet
  let i = 0;
  const match = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    return re.exec(src);
  };
  while (i < src.length) {
    const c = src[i] ?? "";
    if (c === "\\" && isPunct(src[i + 1])) {
      out.push(src[i + 1] ?? "");
      i += 2;
      continue;
    }
    const link = c === "[" ? match(LINK) : null;
    const url = c === "<" ? match(AUTOLINK) : c === "h" ? match(BARE_URL) : null;
    if (link !== null || url !== null) {
      out.push(link !== null ? plainItem(link[1] ?? "") : (url?.[1] ?? url?.[0] ?? ""));
      i += (link ?? url)?.[0].length ?? 1;
      continue;
    }
    if (c !== "`" && c !== "*" && c !== "_") {
      out.push(c);
      i += 1;
      continue;
    }
    let length = runLength(src, i);
    const end = i + length;
    if (c === "`") {
      const close = findRun(src, end, c, (_, n) => n === length);
      out.push(close < 0 ? src.slice(i, end) : src.slice(end, close).replace(/^ (.*\S.*) $/s, "$1"));
      i = close < 0 ? end : close + length;
      continue;
    }
    const isText = inWord(src, i, length);
    for (let k = open.length - 1; k >= 0 && length > 0 && !isText && !isWs(src[i - 1]); k--) {
      const o = open[k];
      if (o === undefined || o.mark !== c || o.length > length) continue;
      // "x*y**2": two marks do not close one, unless the rest closes one further out ("**a *b***").
      if (o.length === 1 && length > 1 && !open.some((p, at) => at < k && p.mark === c)) continue;
      out[o.at] = "";
      length -= o.length;
      open.length = k; // what was opened inside and never closed stays as text
    }
    if (length > 0 && !isText && !isWs(src[end])) open.push({ mark: c, length, at: out.length });
    out.push(c.repeat(length));
    i = end;
  }
  const plain = out.join("");
  return plain.trim() === "" ? src : plain;
}

// cardStart is where the card's title stands in a line: text is the line, bare the same line
// built with an empty card part. Both are equal up to the card part, and the card part starts
// with a quote mark that never follows it, so the first difference is its first character. -1
// when the line has no card part.
function cardStart(text: string, bare: string): number {
  if (text === bare) return -1;
  let i = 0;
  while (i < bare.length && text[i] === bare[i]) i += 1;
  return i;
}

// activityLines makes the display lines of stored entries, newest first.
function activityLines(
  state: BoardState,
  entries: readonly (HistoryEntry & Partial<AuditEntry>)[],
  scope: Scope,
  details?: DetailLookup,
  revoked?: RevokedLookup,
): ActivityLine[] {
  return entries.map((e) => {
    const d = details?.(e.seq);
    const text = describeEntry(state, e, scope, d, revoked);
    const cardId = getOwn(state.cards, e.cardId ?? "") === undefined ? null : (e.cardId ?? null);
    return {
      seq: e.seq,
      at: e.at,
      who: memberLabel(state, e.by, revoked),
      text,
      via: actorText(e.actor ?? ""),
      cardId,
      // A card's own history says "this card".
      cardAt: cardId === null || scope === "card" ? -1 : cardStart(text, describeEntry(state, e, scope, d, revoked, "")),
    };
  });
}

const newestFirst = <T extends HistoryEntry>(entries: readonly T[]): T[] => [...entries].sort((a, b) => b.seq - a.seq);

// cardHistory returns the card's history as display lines, newest first (the stored order is
// oldest first). The history entries carry no actor, so via stays empty. details gives the
// recorded EntryDetail of an entry's seq (none: every line stays general); revoked marks the
// agents whose API token was revoked.
export function cardHistory(state: BoardState, cardId: string, details?: DetailLookup, revoked?: RevokedLookup): ActivityLine[] {
  return activityLines(state, newestFirst(getOwn(state.cards, cardId)?.history ?? []), "card", details, revoked);
}

// roomActivity returns the room's audit log as display lines, newest first, one page of `limit`
// entries from `offset` (beyond the end → empty). details and revoked as in cardHistory.
export function roomActivity(
  state: BoardState,
  offset: number,
  limit: number,
  details?: DetailLookup,
  revoked?: RevokedLookup,
): ActivityLine[] {
  return activityLines(state, newestFirst(state.audit).slice(offset, offset + limit), "room", details, revoked);
}

// cardText is the {card} part of a phrase: "this card" in card scope; in room scope the quoted
// title (cut to MAX_TITLE code points with an ellipsis), or "a card" when the card is gone.
function cardText(state: BoardState, cardId: string | undefined, scope: Scope): string {
  if (scope === "card") return "this card";
  const card = getOwn(state.cards, cardId ?? "");
  return card === undefined ? "a card" : quotedCardTitle(card.title);
}

// quotedCardTitle is a card title in room-scope form: quoted, cut to MAX_TITLE code points with
// an ellipsis. The room activity panel reuses it to build the card-opening button (P2-15).
export function quotedCardTitle(title: string): string {
  return quoted(cut(title));
}

// cut shortens user text to MAX_TITLE code points, with an ellipsis when something was left out.
function cut(text: string): string {
  const chars = [...text];
  return chars.length <= MAX_TITLE ? text : `${chars.slice(0, MAX_TITLE).join("")}…`;
}

// DELETED_COLUMN is the {column} part when the column is gone; the created case needs to recognise
// it, so it is a constant rather than a literal in two places.
const DELETED_COLUMN = "a deleted column";

// columnText is the {column} part: the quoted title, DELETED_COLUMN when the column is gone, null
// when the entry carries no columnId at all (the caller then leaves the part out).
function columnText(state: BoardState, columnId: string | undefined): string | null {
  if (columnId === undefined) return null;
  const col = columnOf(state, columnId);
  return col === undefined ? DELETED_COLUMN : quoted(col.title);
}
