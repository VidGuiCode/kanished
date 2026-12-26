// Board model types — exact mirrors of docs/PROTOCOL.md §4.1, §4.2 and §5. Plain objects only
// (no classes, no Map), so JSON.stringify gives the canonical shape; optional context fields
// are left out when unset, never null.

// Envelope is what the server sees and stores (PROTOCOL.md §4.1).
export type Envelope = {
  seq: number;
  id: string;
  actor: string;
  ts: number;
  blob: string;
};

// Payload is the plaintext inside an encrypted blob (PROTOCOL.md §4.2).
export type Payload = {
  v: number;
  type: string;
  by: string;
  at: number;
  data: Record<string, unknown>;
};

// Limits are the client limits of a room (FR-LIMIT-03, PROTOCOL.md §4.4).
export type Limits = {
  maxCardsPerRoom: number;
  maxColumnsPerBoard: number;
};

export type Member = { name: string; kind: "human" | "agent" };

export type Column = {
  columnId: string;
  title: string;
  done: boolean;
  limit: number | null;
  cards: string[];
};

export type Priority = "none" | "low" | "medium" | "high" | "urgent";

export type Card = {
  title: string;
  description: string;
  columnId: string;
  archived: boolean;
  priority: Priority;
  startDate: string | null;
  dueDate: string | null;
  assignees: string[];
  labels: string[];
  checklist: ChecklistItem[];
  comments: Comment[];
  links: CardLink[];
  blockedBy: string[];
  createdBy: string;
  createdAt: number;
  history: HistoryEntry[];
};

// LabelColor and LABEL_COLORS (PROTOCOL.md §4.3): the nine chip colours of the theme.
export type LabelColor = "gray" | "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink";

export const LABEL_COLORS: readonly LabelColor[] = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

export type Label = { name: string; color: LabelColor };

export type ChecklistItem = { itemId: string; text: string; done: boolean };

export type Comment = {
  commentId: string;
  by: string;
  at: number;
  text: string;
  edited: boolean;
};

export type CardLink = { linkId: string; url: string; title: string };

// HistoryEntry is one entry of a card's history (PROTOCOL.md §5); cardId and columnId are
// optional context fields, left out when unset.
export type HistoryEntry = {
  seq: number;
  type: string;
  by: string;
  at: number;
  cardId?: string;
  columnId?: string;
};

// AuditEntry is one entry of the room audit (PROTOCOL.md §5).
export type AuditEntry = {
  seq: number;
  type: string;
  by: string;
  actor: string;
  at: number;
  cardId?: string;
  columnId?: string;
};

// BoardState is the canonical board state (PROTOCOL.md §5).
export type BoardState = {
  name: string;
  members: Record<string, Member>;
  columns: Column[];
  cards: Record<string, Card>;
  labels: Record<string, Label>;
  audit: AuditEntry[];
  lastSeq: number;
  ignored: number;
};

// Event type names (PROTOCOL.md §4.3-§4.5). Every type the app knows has a constant here; a payload
// of another type is ignored and counted in ignored.
export const T_ROOM_CREATED = "room.created";
export const T_ROOM_RENAMED = "room.renamed";
export const T_MEMBER_JOINED = "member.joined";
export const T_MEMBER_RENAMED = "member.renamed";
export const T_COLUMN_CREATED = "column.created";
export const T_COLUMN_RENAMED = "column.renamed";
export const T_COLUMN_MOVED = "column.moved";
export const T_COLUMN_UPDATED = "column.updated";
export const T_COLUMN_DELETED = "column.deleted";
export const T_CARD_CREATED = "card.created";
export const T_CARD_MOVED = "card.moved";
export const T_CARD_UPDATED = "card.updated";
export const T_CARD_ARCHIVED = "card.archived";
export const T_CARD_RESTORED = "card.restored";
export const T_CARD_DELETED = "card.deleted";
export const T_CARD_ASSIGNED = "card.assigned";
export const T_CARD_UNASSIGNED = "card.unassigned";
export const T_LABEL_CREATED = "label.created";
export const T_LABEL_UPDATED = "label.updated";
export const T_LABEL_DELETED = "label.deleted";
export const T_CARD_LABELED = "card.labeled";
export const T_CARD_UNLABELED = "card.unlabeled";
export const T_CHECKLIST_ADDED = "checklist.added";
export const T_CHECKLIST_UPDATED = "checklist.updated";
export const T_CHECKLIST_MOVED = "checklist.moved";
export const T_CHECKLIST_DELETED = "checklist.deleted";
export const T_COMMENT_ADDED = "comment.added";
export const T_COMMENT_EDITED = "comment.edited";
export const T_COMMENT_DELETED = "comment.deleted";
export const T_LINK_ADDED = "link.added";
export const T_LINK_DELETED = "link.deleted";
export const T_DEPENDENCY_ADDED = "dependency.added";
export const T_DEPENDENCY_REMOVED = "dependency.removed";

// Text limits in Unicode code points (PROTOCOL.md §4.3), same values as Go internal/events.
export const MAX_ROOM_NAME = 100;
export const MAX_MEMBER_NAME = 40;
export const MAX_COLUMN_TITLE = 60;
export const MAX_CARD_TITLE = 200;
export const MAX_DESCRIPTION = 20000;
export const MAX_COLUMN_LIMIT = 999;
export const MAX_CHECKLIST_ITEM = 500;
export const MAX_LABEL_NAME = 40;
export const MAX_COMMENT = 5000;
export const MAX_LINK_URL = 2000;
export const MAX_LINK_TITLE = 200;

// Actor values assigned by the server (PROTOCOL.md §4.1).
export const ACTOR_LINK_VIEW = "link:view";
export const ACTOR_LINK_EDIT = "link:edit";
export const ACTOR_LINK_OWNER = "link:owner";
// The actor of an API token: "token:" + the 11-character token id (PROTOCOL.md §4.1).
export const ACTOR_TOKEN_PREFIX = "token:";

// CARD_FIELDS are the fields a card.updated event can change, in the order a line of the history names them.
export const CARD_FIELDS = ["title", "description", "priority", "startDate", "dueDate"] as const;
export type CardField = (typeof CARD_FIELDS)[number];

// EventData are the fields of the data of all events. Those of one event are validated, so the ones its
// type has are there with their types.
export type EventData = {
  name: string;
  title: string;
  text: string;
  after: string | null;
  columnId: string;
  cardId: string;
  memberId: string;
  labelId: string;
  itemId: string;
  commentId: string;
  linkId: string;
  blockedBy: string;
  columns: Column[];
  kind: Member["kind"];
  color: Label["color"];
  limit: number | null;
  done: boolean;
  url: string;
} & Pick<Card, CardField>;

export const PRIORITIES: ReadonlySet<unknown> = new Set(["none", "low", "medium", "high", "urgent"]);
export const MEMBER_KINDS: ReadonlySet<unknown> = new Set(["human", "agent"]);
