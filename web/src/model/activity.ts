// Card history and room activity sentences (P2-15, FR-CARD-07/FR-SYNC-05): both lists are built
// from the board state. The stored entries carry no old or new values (PROTOCOL.md §5), so the
// "what" of a line (who was assigned, which field changed, the old and new name, which column
// setting) comes from an EntryDetail that the session records from the event itself when it
// applies it (entryDetail, P2-FIX-25). An entry without a detail (older than the snapshot the
// board loaded from) keeps the general line. Column titles are looked up in the current state; a
// column that no longer exists is "a deleted column", a card that no longer exists is "a card".
// All text is plain words built with string concatenation; card titles are user content and are
// never parsed as HTML anywhere.
import type { BoardState } from "./types";
import { codePoints } from "./validate";
import { memberLabel } from "./derived";
import type { RevokedLookup } from "./derived";
import { linkHost } from "./links";
import { emptyRecord, getOwn } from "./records";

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

// CardField is a field a card.updated event can change, in the order a line names them.
export type CardField = "title" | "description" | "priority" | "startDate" | "dueDate";

const CARD_FIELDS: ReadonlyArray<CardField> = ["title", "description", "priority", "startDate", "dueDate"];

const FIELD_TEXT: Record<CardField, string> = {
  title: "the title",
  description: "the description",
  priority: "the priority",
  startDate: "the start date",
  dueDate: "the due date",
};

// EntryDetail is what one applied event says beyond its stored entry (P2-FIX-25). It lives only
// in the session's memory, never in the board state, a snapshot or a log (rule 10).
// - memberId: card.assigned / card.unassigned (the assignee), member.renamed (the renamed member)
// - fields: card.updated, the changed fields in CARD_FIELDS order
// - from / to: the old and new name of member.renamed, room.renamed, column.renamed and a
//   label.updated that carries a name; to alone is the label's name when only its colour changed
// - done / limit: column.updated, the new value of each setting the event carries
// - colour: label.updated carries a colour
// - name: the thing a line is about (P2-FIX-36): the text of the checklist item of checklist.*
//   (with from, the old text, when checklist.updated changed it), the link of link.* in its
//   display form (the quoted title, or the host), the name of the label of label.created, label.deleted, card.labeled and
//   card.unlabeled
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

// entryBefore keeps what entryDetail reads of the state before an event, for a replay that applies
// the event to the state itself: the columns and the one member, label and card the event names. It
// costs the same for every size of board.
export function entryBefore(state: BoardState, payload: unknown): BoardState {
  const data = isObject(payload) && isObject(payload.data) ? payload.data : {};
  return {
    ...state,
    members: onlyRecord(state.members, data.memberId),
    labels: onlyRecord(state.labels, data.labelId),
    cards: onlyRecord(state.cards, data.cardId),
    columns: [...state.columns],
  };
}

// onlyRecord returns a record with the entry id of r, or an empty one.
function onlyRecord<T>(r: Readonly<Record<string, T>>, id: unknown): Record<string, T> {
  const out = emptyRecord<T>();
  const entry = typeof id === "string" ? getOwn(r, id) : undefined;
  if (typeof id === "string" && entry !== undefined) out[id] = entry;
  return out;
}

// entryDetail builds the detail of one event that the reducer applied: before is the state just
// before the event, after the state it produced, payload the decrypted event. Values come from
// the event (assignee id, which fields and settings it carries) and from the two states (old and
// new name, the stored new setting). null for an event whose line needs nothing more.
export function entryDetail(before: BoardState, after: BoardState, payload: unknown): EntryDetail | null {
  if (!isObject(payload) || !isObject(payload.data)) return null;
  const data = payload.data;
  switch (payload.type) {
    case "card.assigned":
    case "card.unassigned":
      return typeof data.memberId === "string" ? { memberId: data.memberId } : null;
    case "card.updated": {
      const fields = CARD_FIELDS.filter((f) => Object.hasOwn(data, f));
      return fields.length > 0 ? { fields } : null;
    }
    case "member.renamed": {
      if (typeof data.memberId !== "string") return null;
      const old = getOwn(before.members, data.memberId);
      const now = getOwn(after.members, data.memberId);
      if (old === undefined || now === undefined) return null;
      return { memberId: data.memberId, from: old.name, to: now.name };
    }
    case "room.renamed":
      return { from: before.name, to: after.name };
    case "column.renamed": {
      const old = findColumn(before, data.columnId);
      const now = findColumn(after, data.columnId);
      if (old === undefined || now === undefined) return null;
      return { from: old.title, to: now.title };
    }
    case "column.updated": {
      const now = findColumn(after, data.columnId);
      if (now === undefined) return null;
      const d: EntryDetail = {};
      if (Object.hasOwn(data, "done")) d.done = now.done;
      if (Object.hasOwn(data, "limit")) d.limit = now.limit;
      return d.done === undefined && d.limit === undefined ? null : d;
    }
    case "label.updated": {
      if (typeof data.labelId !== "string") return null;
      const old = getOwn(before.labels, data.labelId);
      const now = getOwn(after.labels, data.labelId);
      if (old === undefined || now === undefined) return null;
      const d: EntryDetail = { to: now.name };
      if (Object.hasOwn(data, "name")) d.from = old.name;
      if (Object.hasOwn(data, "color")) d.colour = true;
      return d;
    }
    case "label.created":
      return named(labelName(after, data.labelId));
    case "label.deleted":
    case "card.labeled":
    case "card.unlabeled":
      // The label is in the state before the event in all three (label.deleted removes it).
      return named(labelName(before, data.labelId));
    case "checklist.added":
      return named(itemText(after, data));
    case "checklist.moved":
    case "checklist.deleted":
      return named(itemText(before, data));
    case "checklist.updated": {
      const old = itemText(before, data);
      const now = findItem(after, data);
      if (old === undefined || now === undefined) return null;
      const d: EntryDetail = { name: now.text };
      if (Object.hasOwn(data, "text") && old !== now.text) d.from = old;
      if (Object.hasOwn(data, "done")) d.ticked = now.done;
      return d;
    }
    case "link.added":
      return named(linkName(after, data));
    case "link.deleted":
      return named(linkName(before, data));
    default:
      return null;
  }
}

// named is the detail that only names the thing, or null when the state does not have it.
function named(name: string | undefined): EntryDetail | null {
  return name === undefined ? null : { name };
}

function labelName(state: BoardState, labelId: unknown): string | undefined {
  return typeof labelId === "string" ? getOwn(state.labels, labelId)?.name : undefined;
}

function findItem(state: BoardState, data: Record<string, unknown>): { text: string; done: boolean } | undefined {
  if (typeof data.cardId !== "string" || typeof data.itemId !== "string") return undefined;
  return getOwn(state.cards, data.cardId)?.checklist.find((it) => it.itemId === data.itemId);
}

function itemText(state: BoardState, data: Record<string, unknown>): string | undefined {
  return findItem(state, data)?.text;
}

// linkName is what a line calls a link: its title in quotes, or its host when it has no title —
// the same two forms the card shows.
function linkName(state: BoardState, data: Record<string, unknown>): string | undefined {
  if (typeof data.cardId !== "string" || typeof data.linkId !== "string") return undefined;
  const link = getOwn(state.cards, data.cardId)?.links.find((l) => l.linkId === data.linkId);
  if (link === undefined) return undefined;
  if (link.title !== "") return quoted(cut(link.title));
  const host = linkHost(link.url);
  return host !== "" ? cut(host) : undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function findColumn(state: BoardState, columnId: unknown): BoardState["columns"][number] | undefined {
  return typeof columnId === "string" ? state.columns.find((c) => c.columnId === columnId) : undefined;
}

// quoted puts a name or title in the curly quotes every line uses for user text.
function quoted(text: string): string {
  return `“${text}”`;
}

// joinList joins parts as "a", "a and b", "a, b and c".
function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

// actorText turns a credential from the envelope into its display form, "" when unknown.
export function actorText(actor: string): string {
  if (actor === "link:owner") return "via owner link";
  if (actor === "link:edit") return "via edit link";
  if (actor === "link:view") return "via view link";
  if (actor.startsWith("token:")) return "via API token";
  return "";
}

// describeEntry builds the verb phrase of one entry (without the actor's name). In scope "card"
// the concerned card is "this card"; in scope "room" it is its quoted title, or "a card" when the
// card is gone or the entry names none. A column part is left out when the entry has no columnId.
// d is the entry's EntryDetail; without it the line stays general.
// revoked marks an assignee whose API token was revoked (memberLabel).
export function describeEntry(state: BoardState, e: EntryLike, scope: Scope, d?: EntryDetail, revoked?: RevokedLookup): string {
  return phrase(state, e, scope, d, cardText(state, e.cardId, scope), revoked);
}

// phrase is describeEntry with the {card} part given: roomActivity builds the line a second time
// without it to find where the card's title stands (cardStart).
function phrase(
  state: BoardState,
  e: EntryLike,
  scope: Scope,
  d: EntryDetail | undefined,
  card: string,
  revoked?: RevokedLookup,
): string {
  const col = columnText(state, e.columnId);
  // The thing a checklist, link or label line names (P2-FIX-36), and the card part that follows
  // it in room scope: a card's own history does not repeat "this card" after it.
  const thing = d?.name === undefined ? null : quoted(cut(e.type.startsWith("checklist.") ? plainItem(d.name) : d.name));
  const onCard = (word: string): string => (scope === "card" ? "" : ` ${word} ${card}`);
  const renamed = d?.from !== undefined && d.to !== undefined ? { from: quoted(d.from), to: quoted(d.to) } : null;
  switch (e.type) {
    case "room.created":
      return "created the room";
    case "room.renamed":
      return renamed === null ? "renamed the room" : `renamed the room from ${renamed.from} to ${renamed.to}`;
    case "member.joined":
      return "joined the room";
    case "member.renamed":
      if (renamed === null) return "changed their name";
      if (d?.memberId !== undefined && e.by !== undefined && d.memberId !== e.by) {
        return `changed the name of ${renamed.from} to ${renamed.to}`;
      }
      return `changed their name from ${renamed.from} to ${renamed.to}`;
    case "column.created":
      // A column created and then deleted has no name left: "a deleted column" would read as
      // "added the column a deleted column" (P2-REVIEW). Without a columnId the reducer recorded
      // no name at all, so the line stays general.
      if (col === null) return "added a column";
      return col === DELETED_COLUMN ? "added a column that is now deleted" : `added the column ${col}`;
    case "column.renamed":
      return renamed === null
        ? `renamed the column ${col ?? DELETED_COLUMN}`
        : `renamed the column ${renamed.from} to ${renamed.to}`;
    case "column.moved":
      return `moved the column ${col ?? "a deleted column"}`;
    case "column.updated":
      return columnSettingsText(col ?? DELETED_COLUMN, d);
    case "column.deleted":
      return scope === "card" ? "archived this card when its column was deleted" : "deleted a column";
    case "card.created":
      return col === null ? `created ${card}` : `created ${card} in ${col}`;
    case "card.moved":
      return col === null ? `moved ${card}` : `moved ${card} to ${col}`;
    case "card.updated":
      if (d?.fields === undefined || d.fields.length === 0) return `edited ${card}`;
      return scope === "card"
        ? `changed ${joinList(d.fields.map((f) => FIELD_TEXT[f]))}`
        : `changed ${joinList(d.fields.map((f) => FIELD_TEXT[f]))} of ${card}`;
    case "card.archived":
      return `archived ${card}`;
    case "card.restored":
      return `restored ${card}`;
    case "card.deleted":
      return "deleted a card";
    case "card.assigned": {
      const who = assigneeText(state, e, d, revoked);
      if (who === null) return `assigned someone to ${card}`;
      return scope === "card" ? `assigned ${who}` : `assigned ${who} to ${card}`;
    }
    case "card.unassigned": {
      const who = assigneeText(state, e, d, revoked);
      if (who === null) return `unassigned someone from ${card}`;
      return scope === "card" ? `unassigned ${who}` : `unassigned ${who} from ${card}`;
    }
    case "label.created":
      return thing === null ? "created a label" : `created the label ${thing}`;
    case "label.updated":
      return labelChangeText(d);
    case "label.deleted":
      return thing === null ? "deleted a label" : `deleted the label ${thing}`;
    case "card.labeled":
      return thing === null ? `added a label to ${card}` : `added the label ${thing}${onCard("to")}`;
    case "card.unlabeled":
      return thing === null ? `removed a label from ${card}` : `removed the label ${thing}${onCard("from")}`;
    case "checklist.added":
      return thing === null ? `added a checklist item to ${card}` : `added the checklist item ${thing}${onCard("to")}`;
    case "checklist.updated":
      return thing === null ? `updated a checklist item on ${card}` : `${itemChangeText(thing, d)}${onCard("on")}`;
    case "checklist.moved":
      return thing === null ? `reordered the checklist of ${card}` : `moved the checklist item ${thing}${onCard("on")}`;
    case "checklist.deleted":
      return thing === null ? `removed a checklist item from ${card}` : `removed the checklist item ${thing}${onCard("from")}`;
    case "comment.added":
      return `commented on ${card}`;
    case "comment.edited":
      return `edited a comment on ${card}`;
    case "comment.deleted":
      return `deleted a comment on ${card}`;
    case "link.added":
      // A link's name is already in its display form (linkName): no quotes around a host.
      return d?.name === undefined ? `added a link to ${card}` : `added the link ${d.name}${onCard("to")}`;
    case "link.deleted":
      return d?.name === undefined ? `removed a link from ${card}` : `removed the link ${d.name}${onCard("from")}`;
    case "dependency.added":
      return `marked ${card} as blocked`;
    case "dependency.removed":
      return `removed a blocker from ${card}`;
    default:
      return "made a change";
  }
}

const PUNCT = /[!-/:-@[-`{-~]/;
const LINK = /\[([^[\]]+)\]\([^\s)]+\)/y;
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]*)>/y;
const BARE_URL = /https?:\/\/[^\s<]*[^\s<*_]/y;

// plainItem is a checklist item's text without its inline Markdown marks (P2-FIX-54): the words the
// card shows, as plain text ("Ask **Marta**" → "Ask Marta"). It follows markdown/render.ts, which
// builds DOM nodes and so is not for the model. A mark without its partner is text and stays.
function plainItem(src: string): string {
  const out: string[] = [];
  const open: { mark: string; length: number; at: number }[] = []; // runs of * or _ without a closer yet
  const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
  const isWord = (c: string | undefined): boolean => c !== undefined && /[0-9A-Za-z]/.test(c);
  let i = 0;
  const match = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    return re.exec(src);
  };
  while (i < src.length) {
    const c = src[i] ?? "";
    if (c === "\\" && PUNCT.test(src[i + 1] ?? "")) {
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
    let end = i;
    while (src[end] === c) end += 1;
    let length = end - i;
    if (c === "`") {
      const close = closingTicks(src, end, length);
      out.push(close < 0 ? src.slice(i, end) : src.slice(end, close).replace(/^ (.*\S.*) $/s, "$1"));
      i = close < 0 ? end : close + length;
      continue;
    }
    const inWord = c === "_" && isWord(src[i - 1]) && isWord(src[end]);
    for (let k = open.length - 1; k >= 0 && length > 0 && !inWord && !isSpace(src[i - 1]); k--) {
      const o = open[k];
      if (o === undefined || o.mark !== c || o.length > length) continue;
      // "x*y**2": two marks do not close one, unless the rest closes one further out ("**a *b***").
      if (o.length === 1 && length > 1 && !open.some((p, at) => at < k && p.mark === c)) continue;
      out[o.at] = "";
      length -= o.length;
      open.length = k; // what was opened inside and never closed stays as text
    }
    if (length > 0 && !inWord && !isSpace(src[end])) open.push({ mark: c, length, at: out.length });
    out.push(c.repeat(length));
    i = end;
  }
  const plain = out.join("");
  return plain.trim() === "" ? src : plain;
}

// closingTicks returns where the next run of exactly n backticks starts at or after from, or -1.
function closingTicks(src: string, from: number, n: number): number {
  for (let k = src.indexOf("`", from); k >= 0; ) {
    let end = k;
    while (src[end] === "`") end += 1;
    if (end - k === n) return k;
    k = src.indexOf("`", end);
  }
  return -1;
}

// itemChangeText says what a checklist.updated changed: the item's text (old and new), its tick,
// or both. thing is the quoted new text.
function itemChangeText(thing: string, d: EntryDetail | undefined): string {
  const tick = d?.ticked === undefined ? null : d.ticked ? "done" : "not done";
  // A change of the marks alone (bold, a link's address) reads the same before and after.
  if (d?.from !== undefined && plainItem(d.from) !== plainItem(d.name ?? "")) {
    const rename = `renamed the checklist item ${quoted(cut(plainItem(d.from)))} to ${thing}`;
    return tick === null ? rename : `${rename} and marked it as ${tick}`;
  }
  return tick === null ? `updated the checklist item ${thing}` : `marked the checklist item ${thing} as ${tick}`;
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

// assigneeText is the assignee of an assignment line: "themselves" when the actor assigned
// themselves, else the member's label (memberLabel: the name, "Any agent", "Agent" or "Unknown
// member" like the actor of every line). null without a detail.
function assigneeText(state: BoardState, e: EntryLike, d: EntryDetail | undefined, revoked?: RevokedLookup): string | null {
  if (d?.memberId === undefined) return null;
  if (e.by !== undefined && d.memberId === e.by) return "themselves";
  return memberLabel(state, d.memberId, revoked);
}

// columnSettingsText names the column setting a column.updated changed: the done mark and the
// card limit, both when the event carries both. Without a detail the line stays general.
function columnSettingsText(col: string, d: EntryDetail | undefined): string {
  const done = d?.done === undefined ? null : d.done ? `marked ${col} as a done column` : `marked ${col} as not a done column`;
  if (d === undefined || d.limit === undefined) return done ?? `changed the settings of ${col}`;
  if (done === null) {
    return d.limit === null ? `removed the card limit of ${col}` : `set the card limit of ${col} to ${d.limit}`;
  }
  return d.limit === null ? `${done} and removed its card limit` : `${done} and set its card limit to ${d.limit}`;
}

// labelChangeText says what a label.updated changed: its name (old and new), its colour, or both.
function labelChangeText(d: EntryDetail | undefined): string {
  if (d?.to === undefined) return "changed a label";
  if (d.from !== undefined) {
    const rename = `renamed the label ${quoted(d.from)} to ${quoted(d.to)}`;
    return d.colour === true ? `${rename} and changed its colour` : rename;
  }
  return d.colour === true ? `changed the colour of the label ${quoted(d.to)}` : "changed a label";
}

// cardHistory returns the card's history as display lines, newest first (the stored order is
// oldest first). The history entries carry no actor, so via stays empty. details gives the
// recorded EntryDetail of an entry's seq (none: every line stays general); revoked marks the
// agents whose API token was revoked.
export function cardHistory(state: BoardState, cardId: string, details?: DetailLookup, revoked?: RevokedLookup): ActivityLine[] {
  const card = getOwn(state.cards, cardId);
  const entries = card?.history ?? [];
  return [...entries]
    .sort((a, b) => b.seq - a.seq)
    .map((e) => ({
      seq: e.seq,
      at: e.at,
      who: memberLabel(state, e.by, revoked),
      text: describeEntry(state, { type: e.type, by: e.by, cardId: e.cardId, columnId: e.columnId }, "card", details?.(e.seq), revoked),
      via: "",
      cardId: e.cardId !== undefined && getOwn(state.cards, e.cardId) !== undefined ? e.cardId : null,
      cardAt: -1, // a card's own history says "this card"
    }));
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
  return [...state.audit]
    .sort((a, b) => b.seq - a.seq)
    .slice(offset, offset + limit)
    .map((e) => {
      const entry: EntryLike = { type: e.type, by: e.by, cardId: e.cardId, columnId: e.columnId };
      const d = details?.(e.seq);
      const text = phrase(state, entry, "room", d, cardText(state, e.cardId, "room"), revoked);
      const cardId = e.cardId !== undefined && getOwn(state.cards, e.cardId) !== undefined ? e.cardId : null;
      return {
        seq: e.seq,
        at: e.at,
        who: memberLabel(state, e.by, revoked),
        text,
        via: actorText(e.actor),
        cardId,
        cardAt: cardId === null ? -1 : cardStart(text, phrase(state, entry, "room", d, "", revoked)),
      };
    });
}

// cardText is the {card} part of a phrase: "this card" in card scope; in room scope the quoted
// title (cut to MAX_TITLE code points with an ellipsis), or "a card" when the card is gone.
function cardText(state: BoardState, cardId: string | undefined, scope: Scope): string {
  if (scope === "card") return "this card";
  if (cardId === undefined) return "a card";
  const card = getOwn(state.cards, cardId);
  if (card === undefined) return "a card";
  return quotedCardTitle(card.title);
}

// quotedCardTitle is a card title in room-scope form: quoted, cut to MAX_TITLE code points with
// an ellipsis. The room activity panel reuses it to build the card-opening button (P2-15).
export function quotedCardTitle(title: string): string {
  return quoted(cut(title));
}

// cut shortens user text to MAX_TITLE code points, with an ellipsis when something was left out.
function cut(text: string): string {
  if (codePoints(text) <= MAX_TITLE) return text;
  let acc = "";
  let n = 0;
  for (const ch of text) {
    if (n === MAX_TITLE) break;
    acc += ch;
    n += 1;
  }
  return `${acc}…`;
}

// DELETED_COLUMN is the {column} part when the column is gone; the created case needs to recognise
// it, so it is a constant rather than a literal in two places.
const DELETED_COLUMN = "a deleted column";

// columnText is the {column} part: the quoted title, DELETED_COLUMN when the column is gone, null
// when the entry carries no columnId at all (the caller then leaves the part out).
function columnText(state: BoardState, columnId: string | undefined): string | null {
  if (columnId === undefined) return null;
  const col = state.columns.find((c) => c.columnId === columnId);
  return col === undefined ? DELETED_COLUMN : quoted(col.title);
}
