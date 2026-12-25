// @vitest-environment node
// P2-15: describeEntry for every event type (FR-CARD-07/FR-SYNC-05), actorText, cardHistory and
// roomActivity paging. The expected strings are the phrase table of the task file.
// P2-FIX-25: the lines that say who and what changed. Every expected line below is written by
// hand from the wording rule, never copied from the function's output.
import { describe, expect, it } from "vitest";
import { actorText, cardHistory, describeEntry, entryBefore, entryDetail, roomActivity } from "./activity";
import type { EntryDetail, EntryLike } from "./activity";
import type { BoardState, Envelope, HistoryEntry, AuditEntry, Payload } from "./types";
import { apply, initialState } from "./reducer";
import { makeCard } from "../testutil/fakes";

const ana = "memberAna001";
const col = "“To do”"; // the quoted column title of the fixture

function fixture(): BoardState {
  const s = initialState();
  s.members = { [ana]: { name: "Ana", kind: "human" } };
  s.columns = [
    { columnId: "colA", title: "To do", done: false, limit: null, cards: ["card1"] },
    { columnId: "colB", title: "Done", done: true, limit: null, cards: [] },
  ];
  s.cards = { card1: makeCard({ title: "First", columnId: "colA" }) };
  return s;
}

describe("describeEntry — every type of the phrase table", () => {
  const thisCard = "this card";
  const quoted = "“First”";
  const cases: Array<{ type: string; withCard?: boolean; withColumn?: boolean; cardScope: string; roomScope: string }> = [
    { type: "room.created", cardScope: "created the room", roomScope: "created the room" },
    { type: "room.renamed", cardScope: "renamed the room", roomScope: "renamed the room" },
    { type: "member.joined", cardScope: "joined the room", roomScope: "joined the room" },
    { type: "member.renamed", cardScope: "changed their name", roomScope: "changed their name" },
    { type: "column.created", withColumn: true, cardScope: `added the column ${col}`, roomScope: `added the column ${col}` },
    { type: "column.renamed", withColumn: true, cardScope: `renamed the column ${col}`, roomScope: `renamed the column ${col}` },
    { type: "column.moved", withColumn: true, cardScope: `moved the column ${col}`, roomScope: `moved the column ${col}` },
    { type: "column.updated", withColumn: true, cardScope: `changed the settings of ${col}`, roomScope: `changed the settings of ${col}` },
    {
      type: "column.deleted",
      withCard: true,
      cardScope: "archived this card when its column was deleted",
      roomScope: "deleted a column",
    },
    { type: "card.created", withCard: true, withColumn: true, cardScope: `created ${thisCard} in ${col}`, roomScope: `created ${quoted} in ${col}` },
    { type: "card.moved", withCard: true, withColumn: true, cardScope: `moved ${thisCard} to ${col}`, roomScope: `moved ${quoted} to ${col}` },
    { type: "card.updated", withCard: true, cardScope: `edited ${thisCard}`, roomScope: `edited ${quoted}` },
    { type: "card.archived", withCard: true, cardScope: `archived ${thisCard}`, roomScope: `archived ${quoted}` },
    { type: "card.restored", withCard: true, cardScope: `restored ${thisCard}`, roomScope: `restored ${quoted}` },
    { type: "card.deleted", cardScope: "deleted a card", roomScope: "deleted a card" },
    { type: "card.assigned", withCard: true, cardScope: `assigned someone to ${thisCard}`, roomScope: `assigned someone to ${quoted}` },
    { type: "card.unassigned", withCard: true, cardScope: `unassigned someone from ${thisCard}`, roomScope: `unassigned someone from ${quoted}` },
    { type: "label.created", cardScope: "created a label", roomScope: "created a label" },
    { type: "label.updated", cardScope: "changed a label", roomScope: "changed a label" },
    { type: "label.deleted", cardScope: "deleted a label", roomScope: "deleted a label" },
    { type: "card.labeled", withCard: true, cardScope: `added a label to ${thisCard}`, roomScope: `added a label to ${quoted}` },
    { type: "card.unlabeled", withCard: true, cardScope: `removed a label from ${thisCard}`, roomScope: `removed a label from ${quoted}` },
    { type: "checklist.added", withCard: true, cardScope: `added a checklist item to ${thisCard}`, roomScope: `added a checklist item to ${quoted}` },
    { type: "checklist.updated", withCard: true, cardScope: `updated a checklist item on ${thisCard}`, roomScope: `updated a checklist item on ${quoted}` },
    { type: "checklist.moved", withCard: true, cardScope: `reordered the checklist of ${thisCard}`, roomScope: `reordered the checklist of ${quoted}` },
    { type: "checklist.deleted", withCard: true, cardScope: `removed a checklist item from ${thisCard}`, roomScope: `removed a checklist item from ${quoted}` },
    { type: "comment.added", withCard: true, cardScope: `commented on ${thisCard}`, roomScope: `commented on ${quoted}` },
    { type: "comment.edited", withCard: true, cardScope: `edited a comment on ${thisCard}`, roomScope: `edited a comment on ${quoted}` },
    { type: "comment.deleted", withCard: true, cardScope: `deleted a comment on ${thisCard}`, roomScope: `deleted a comment on ${quoted}` },
    { type: "link.added", withCard: true, cardScope: `added a link to ${thisCard}`, roomScope: `added a link to ${quoted}` },
    { type: "link.deleted", withCard: true, cardScope: `removed a link from ${thisCard}`, roomScope: `removed a link from ${quoted}` },
    { type: "dependency.added", withCard: true, cardScope: `marked ${thisCard} as blocked`, roomScope: `marked ${quoted} as blocked` },
    { type: "dependency.removed", withCard: true, cardScope: `removed a blocker from ${thisCard}`, roomScope: `removed a blocker from ${quoted}` },
    { type: "mystery.event", cardScope: "made a change", roomScope: "made a change" },
  ];

  it("every phrase, in card scope and in room scope", () => {
    const state = fixture();
    for (const c of cases) {
      const e: EntryLike = {
        type: c.type,
        ...(c.withCard === true ? { cardId: "card1" } : {}),
        ...(c.withColumn === true ? { columnId: "colA" } : {}),
      };
      expect(describeEntry(state, e, "card"), c.type).toBe(c.cardScope);
      expect(describeEntry(state, e, "room"), c.type).toBe(c.roomScope);
    }
  });

  it("{card} in room scope: existing card, long title cut to 60, deleted card, no cardId", () => {
    const state = fixture();
    expect(describeEntry(state, { type: "card.updated", cardId: "card1" }, "room")).toBe("edited “First”");
    state.cards.card1!.title = "a".repeat(70);
    expect(describeEntry(state, { type: "card.updated", cardId: "card1" }, "room")).toBe(
      `edited “${"a".repeat(60)}…”`,
    );
    expect(describeEntry(state, { type: "card.updated", cardId: "cardGone00" }, "room")).toBe("edited a card");
    expect(describeEntry(state, { type: "card.updated" }, "room")).toBe("edited a card");
  });

  it("{column}: existing, deleted, and card.moved without a columnId has no column part", () => {
    const state = fixture();
    expect(describeEntry(state, { type: "card.moved", cardId: "card1", columnId: "colGone00" }, "room")).toBe(
      "moved “First” to a deleted column",
    );
    expect(describeEntry(state, { type: "card.moved", cardId: "card1" }, "room")).toBe("moved “First”");
    expect(describeEntry(state, { type: "card.moved", cardId: "card1" }, "card")).toBe("moved this card");
    expect(describeEntry(state, { type: "card.created", cardId: "card1" }, "room")).toBe("created “First”");
  });

  it("column.created of a deleted column says it is now deleted, not 'a deleted column' twice", () => {
    const state = fixture();
    // A column created and then deleted: the entry keeps its columnId, the name is gone.
    expect(describeEntry(state, { type: "column.created", columnId: "colGone00" }, "room")).toBe(
      "added a column that is now deleted",
    );
    expect(describeEntry(state, { type: "column.created", columnId: "colGone00" }, "card")).toBe(
      "added a column that is now deleted",
    );
    // A column that still exists keeps its quoted name.
    expect(describeEntry(state, { type: "column.created", columnId: "colA" }, "room")).toBe(`added the column ${col}`);
  });
});

describe("actorText", () => {
  it("the four actor forms and an unknown string", () => {
    expect(actorText("link:owner")).toBe("via owner link");
    expect(actorText("link:edit")).toBe("via edit link");
    expect(actorText("link:view")).toBe("via view link");
    expect(actorText("token:abc123")).toBe("via API token");
    expect(actorText("weird")).toBe("");
  });
});

describe("cardHistory", () => {
  it("newest first; who through memberLabel, unknown members included; via stays empty", () => {
    const state = fixture();
    state.cards.card1!.history = [
      { seq: 1, type: "card.created", by: ana, at: 100, cardId: "card1", columnId: "colA" },
      { seq: 2, type: "card.moved", by: "memberGone01", at: 200, cardId: "card1", columnId: "colB" },
      { seq: 3, type: "comment.added", by: ana, at: 300, cardId: "card1" },
    ] as HistoryEntry[];
    const lines = cardHistory(state, "card1");
    expect(lines.map((l) => l.seq)).toEqual([3, 2, 1]);
    expect(lines[0]).toEqual({
      seq: 3,
      at: 300,
      who: "Ana",
      text: "commented on this card",
      via: "",
      cardId: "card1",
      cardAt: -1,
    });
    expect(lines[1]!.who).toBe("Unknown member");
    expect(lines[1]!.text).toBe("moved this card to “Done”");
    expect(lines[2]!.text).toBe("created this card in “To do”");
    // A card without history and an unknown card: empty, no error.
    expect(cardHistory(state, "cardGone00")).toEqual([]);
  });
});

describe("roomActivity", () => {
  function auditState(n: number): BoardState {
    const state = fixture();
    state.audit = Array.from({ length: n }, (_, i): AuditEntry => {
      return {
        seq: i + 1,
        type: "card.updated",
        by: ana,
        actor: "link:edit",
        at: 1000 + i,
        cardId: "card1",
      };
    });
    return state;
  }

  it("newest first, paged; via from the actor; offsets beyond the end are empty", () => {
    const state = auditState(120);
    const first = roomActivity(state, 0, 50);
    expect(first).toHaveLength(50);
    expect(first[0]!.seq).toBe(120);
    expect(first[49]!.seq).toBe(71);
    expect(first[0]!.via).toBe("via edit link");
    expect(first[0]!.text).toBe("edited “First”");

    const second = roomActivity(state, 50, 50);
    expect(second[0]!.seq).toBe(70);
    expect(second[49]!.seq).toBe(21);

    const third = roomActivity(state, 100, 50);
    expect(third).toHaveLength(20);
    expect(third[0]!.seq).toBe(20);

    expect(roomActivity(state, 200, 50)).toEqual([]);
  });

  it("cardId is the entry's cardId when the card exists, else null", () => {
    const state = auditState(2);
    state.audit[1]!.cardId = "cardGone00";
    const lines = roomActivity(state, 0, 10);
    expect(lines[0]!.cardId).toBeNull(); // seq 2: the card is gone
    expect(lines[0]!.text).toBe("edited a card");
    expect(lines[1]!.cardId).toBe("card1");
  });
});

describe("P2-FIX-25 — describeEntry with the event's detail", () => {
  const bo = "memberBo0001";
  function withBo(): BoardState {
    const s = fixture();
    s.members[bo] = { name: "Bo", kind: "human" };
    return s;
  }
  const line = (s: BoardState, e: EntryLike, scope: "card" | "room", d: EntryDetail): string =>
    describeEntry(s, e, scope, d);

  it("an assignment names the person or agent, in both scopes", () => {
    const s = withBo();
    const e = { type: "card.assigned", by: ana, cardId: "card1" };
    expect(line(s, e, "card", { memberId: bo })).toBe("assigned Bo");
    expect(line(s, e, "room", { memberId: bo })).toBe("assigned Bo to “First”");
    const u = { type: "card.unassigned", by: ana, cardId: "card1" };
    expect(line(s, u, "card", { memberId: bo })).toBe("unassigned Bo");
    expect(line(s, u, "room", { memberId: bo })).toBe("unassigned Bo from “First”");
  });

  it("an assignment of oneself says themselves; agents and unknown ids use the usual labels", () => {
    const s = withBo();
    const e = { type: "card.assigned", by: ana, cardId: "card1" };
    expect(line(s, e, "card", { memberId: ana })).toBe("assigned themselves");
    expect(line(s, { ...e, type: "card.unassigned" }, "room", { memberId: ana })).toBe(
      "unassigned themselves from “First”",
    );
    expect(line(s, e, "card", { memberId: "ai" })).toBe("assigned Any agent");
    expect(line(s, e, "card", { memberId: "tok_abcdefghijk" })).toBe("assigned Agent");
    expect(line(s, e, "room", { memberId: "memberGone01" })).toBe("assigned Unknown member to “First”");
  });

  it("an edit names the field, two fields with and, three with a comma", () => {
    const s = withBo();
    const e = { type: "card.updated", by: bo, cardId: "card1" };
    expect(line(s, e, "card", { fields: ["title"] })).toBe("changed the title");
    expect(line(s, e, "card", { fields: ["description"] })).toBe("changed the description");
    expect(line(s, e, "card", { fields: ["dueDate"] })).toBe("changed the due date");
    expect(line(s, e, "card", { fields: ["startDate"] })).toBe("changed the start date");
    expect(line(s, e, "card", { fields: ["priority"] })).toBe("changed the priority");
    expect(line(s, e, "card", { fields: ["startDate", "dueDate"] })).toBe("changed the start date and the due date");
    expect(line(s, e, "room", { fields: ["title", "description", "priority"] })).toBe(
      "changed the title, the description and the priority of “First”",
    );
    expect(line(s, e, "room", { fields: ["dueDate"] })).toBe("changed the due date of “First”");
    // A card that is gone keeps the general card part.
    expect(line(s, { ...e, cardId: "cardGone00" }, "room", { fields: ["title"] })).toBe("changed the title of a card");
  });

  it("a name change shows the old and the new name", () => {
    const s = withBo();
    expect(line(s, { type: "member.renamed", by: bo }, "room", { memberId: bo, from: "Bob", to: "Bo" })).toBe(
      "changed their name from “Bob” to “Bo”",
    );
    // Someone else's name (an agent or a script can send it): the line says whose.
    expect(line(s, { type: "member.renamed", by: ana }, "room", { memberId: bo, from: "Bob", to: "Bo" })).toBe(
      "changed the name of “Bob” to “Bo”",
    );
    expect(line(s, { type: "room.renamed", by: ana }, "room", { from: "Uni", to: "Uni project" })).toBe(
      "renamed the room from “Uni” to “Uni project”",
    );
    expect(line(s, { type: "column.renamed", by: ana, columnId: "colA" }, "room", { from: "Todo", to: "To do" })).toBe(
      "renamed the column “Todo” to “To do”",
    );
    expect(line(s, { type: "label.updated", by: ana }, "room", { from: "bug", to: "defect" })).toBe(
      "renamed the label “bug” to “defect”",
    );
    expect(line(s, { type: "label.updated", by: ana }, "room", { from: "bug", to: "defect", colour: true })).toBe(
      "renamed the label “bug” to “defect” and changed its colour",
    );
    expect(line(s, { type: "label.updated", by: ana }, "room", { to: "bug", colour: true })).toBe(
      "changed the colour of the label “bug”",
    );
  });

  it("a column settings change names the setting", () => {
    const s = withBo();
    const e = { type: "column.updated", by: ana, columnId: "colA" };
    expect(line(s, e, "room", { done: true })).toBe("marked “To do” as a done column");
    expect(line(s, e, "room", { done: false })).toBe("marked “To do” as not a done column");
    expect(line(s, e, "room", { limit: 3 })).toBe("set the card limit of “To do” to 3");
    expect(line(s, e, "room", { limit: null })).toBe("removed the card limit of “To do”");
    expect(line(s, e, "room", { done: true, limit: 5 })).toBe("marked “To do” as a done column and set its card limit to 5");
    expect(line(s, e, "room", { done: false, limit: null })).toBe(
      "marked “To do” as not a done column and removed its card limit",
    );
    expect(line(s, { ...e, columnId: "colGone00" }, "room", { limit: 2 })).toBe("set the card limit of a deleted column to 2");
  });

  it("without a detail (or an empty one) every line stays general", () => {
    const s = withBo();
    expect(describeEntry(s, { type: "card.assigned", by: ana, cardId: "card1" }, "card")).toBe("assigned someone to this card");
    expect(describeEntry(s, { type: "card.updated", cardId: "card1" }, "room", {})).toBe("edited “First”");
    expect(describeEntry(s, { type: "card.updated", cardId: "card1" }, "room", { fields: [] })).toBe("edited “First”");
    expect(describeEntry(s, { type: "member.renamed", by: bo }, "room", {})).toBe("changed their name");
    expect(describeEntry(s, { type: "room.renamed" }, "room", { from: "A" })).toBe("renamed the room");
    expect(describeEntry(s, { type: "column.updated", columnId: "colA" }, "room", {})).toBe("changed the settings of “To do”");
    expect(describeEntry(s, { type: "label.updated" }, "room", {})).toBe("changed a label");
    expect(describeEntry(s, { type: "label.updated" }, "room", { to: "bug" })).toBe("changed a label");
    expect(describeEntry(s, { type: "column.renamed", columnId: "colGone00" }, "room")).toBe("renamed the column a deleted column");
  });
});

describe("P2-FIX-25 — entryDetail from real events, through cardHistory and roomActivity", () => {
  // Real 11-character ids: the reducer validates them (CONVENTIONS.md §Gotchas).
  const A = "memberAna01";
  const B = "memberBob01";
  const card = "cardFirst01";
  const todo = "colTodo0001";
  const label = "labelBug001";

  function env(seq: number): Envelope {
    return { seq, id: `evt${String(seq).padStart(19, "0")}`, actor: "link:owner", ts: 1795770000000 + seq * 1000, blob: "" };
  }

  // run applies the events in order, records each applied event's detail like the session does,
  // and fails the test when the reducer ignores one (the fixture would prove nothing).
  function run(events: Array<[string, string, Record<string, unknown>]>): { state: BoardState; details: Map<number, EntryDetail> } {
    let state = initialState();
    const details = new Map<number, EntryDetail>();
    events.forEach(([by, type, data], i) => {
      const p: Payload = { v: 1, type, by, at: 1795770000000, data };
      const r = apply(state, env(i + 1), p);
      if (!r.applied) throw new Error(`event ${i + 1} (${type}) was ignored`);
      const d = entryDetail(state, r.state, p);
      if (d !== null) details.set(i + 1, d);
      expect(entryDetail(entryBefore(state, p), r.state, p)).toEqual(d); // what a replay records
      state = r.state;
    });
    return { state, details };
  }

  const events: Array<[string, string, Record<string, unknown>]> = [
    [A, "room.created", { name: "Uni", columns: [{ columnId: todo, title: "Todo", done: false }] }], // 1
    [A, "member.joined", { memberId: A, name: "Ana", kind: "human" }], // 2
    [B, "member.joined", { memberId: B, name: "Bob", kind: "human" }], // 3
    [A, "card.created", { cardId: card, columnId: todo, title: "Fix login", after: null }], // 4
    [A, "card.assigned", { cardId: card, memberId: B }], // 5
    [B, "card.updated", { cardId: card, title: "Fix the login", dueDate: "2026-12-20" }], // 6
    [B, "card.updated", { cardId: card, description: "Steps…" }], // 7
    [B, "member.renamed", { memberId: B, name: "  Bo  " }], // 8 (stored trimmed)
    [A, "column.updated", { columnId: todo, limit: 3 }], // 9
    [A, "column.renamed", { columnId: todo, title: "To do" }], // 10
    [A, "room.renamed", { name: "Uni project" }], // 11
    [A, "label.created", { labelId: label, name: "bug", color: "red" }], // 12
    [A, "label.updated", { labelId: label, name: "defect" }], // 13
    [A, "label.updated", { labelId: label, color: "blue" }], // 14
    [A, "card.unassigned", { cardId: card, memberId: B }], // 15
    [A, "column.updated", { columnId: todo, done: true, limit: null }], // 16
  ];

  it("the card's History says who and what", () => {
    const { state, details } = run(events);
    const lines = cardHistory(state, card, (seq) => details.get(seq)).map((l) => `${l.who} ${l.text}`);
    expect(lines).toEqual([
      "Ana unassigned Bo",
      "Bo changed the description",
      "Bo changed the title and the due date",
      "Ana assigned Bo",
      "Ana created this card in “To do”",
    ]);
  });

  it("the room's Activity says who and what, the old and the new names included", () => {
    const { state, details } = run(events);
    const lines = roomActivity(state, 0, 100, (seq) => details.get(seq)).map((l) => `${l.who} ${l.text}`);
    expect(lines).toEqual([
      "Ana marked “To do” as a done column and removed its card limit",
      "Ana unassigned Bo from “Fix the login”",
      "Ana changed the colour of the label “defect”",
      "Ana renamed the label “bug” to “defect”",
      "Ana created the label “bug”",
      "Ana renamed the room from “Uni” to “Uni project”",
      "Ana renamed the column “Todo” to “To do”",
      "Ana set the card limit of “To do” to 3",
      "Bo changed their name from “Bob” to “Bo”",
      "Bo changed the description of “Fix the login”",
      "Bo changed the title and the due date of “Fix the login”",
      "Ana assigned Bo to “Fix the login”",
      "Ana created “Fix the login” in “To do”",
      "Bo joined the room",
      "Ana joined the room",
      "Ana created the room",
    ]);
  });

  it("an agent that a person adds has not “joined”: the line names it, and nothing claims more than the event says", () => {
    const token = "tok_abcdefghijk";
    const { state, details } = run([
      ...events.slice(0, 2),
      [A, "member.joined", { memberId: token, name: " Claude ", kind: "agent" }],
      [token, "member.joined", { memberId: token, name: "Claude", kind: "agent" }],
      [B, "member.joined", { memberId: B, name: "Bob", kind: "human" }],
    ]);
    const lines = (d?: typeof details): string[] => roomActivity(state, 0, 9, d === undefined ? undefined : (seq) => d.get(seq)).map((l) => `${l.who} ${l.text}`);
    expect(lines(details)).toEqual(["Bob joined the room", "Claude joined the room", "Ana added the AI agent “Claude”", "Ana joined the room", "Ana created the room"]);
    // Older than the snapshot, an entry does not say who came, and a room with agents has both kinds.
    expect(lines()).toEqual([
      "Bob joined the room or added an AI agent", "Claude joined the room", "Ana joined the room or added an AI agent",
      "Ana joined the room or added an AI agent", "Ana created the room",
    ]);
  });

  it("without the lookup (events older than the snapshot) the lines stay general", () => {
    const { state } = run(events);
    const lines = roomActivity(state, 0, 4).map((l) => l.text);
    expect(lines).toEqual([
      "changed the settings of “To do”",
      "unassigned someone from “Fix the login”",
      "changed a label",
      "changed a label",
    ]);
  });

  it("entryDetail: null for events that need no detail and for malformed payloads", () => {
    const s = initialState();
    expect(entryDetail(s, s, { type: "card.moved", data: { cardId: card } })).toBeNull();
    expect(entryDetail(s, s, null)).toBeNull();
    expect(entryDetail(s, s, { type: "card.assigned" })).toBeNull();
    expect(entryDetail(s, s, { type: "card.assigned", data: [] })).toBeNull();
    expect(entryDetail(s, s, { type: "card.assigned", data: { memberId: 7 } })).toBeNull();
    expect(entryDetail(s, s, { type: "card.updated", data: { cardId: card } })).toBeNull();
    // The member, column or label is unknown to the states: no names to show.
    expect(entryDetail(s, s, { type: "member.renamed", data: { memberId: B, name: "Bo" } })).toBeNull();
    expect(entryDetail(s, s, { type: "member.renamed", data: { memberId: 1 } })).toBeNull();
    expect(entryDetail(s, s, { type: "member.joined", data: { memberId: 1 } })).toBeNull();
    expect(entryDetail(s, s, { type: "column.renamed", data: { columnId: todo, title: "X" } })).toBeNull();
    expect(entryDetail(s, s, { type: "column.updated", data: { columnId: todo, done: true } })).toBeNull();
    expect(entryDetail(s, s, { type: "label.updated", data: { labelId: label, name: "x" } })).toBeNull();
    expect(entryDetail(s, s, { type: "label.updated", data: { labelId: 5 } })).toBeNull();
  });
});

describe("P2-FIX-36 — lines name the checklist item, the link and the label", () => {
  const s = fixture();
  const line = (e: EntryLike, scope: "card" | "room", d?: EntryDetail): string => describeEntry(s, { ...e, cardId: "card1" }, scope, d);

  it("a checklist line names the item; the card's own history does not repeat the card", () => {
    const d = { name: "Check PR" };
    expect(line({ type: "checklist.added" }, "card", d)).toBe("added the checklist item “Check PR”");
    expect(line({ type: "checklist.added" }, "room", d)).toBe("added the checklist item “Check PR” to “First”");
    expect(line({ type: "checklist.deleted" }, "card", d)).toBe("removed the checklist item “Check PR”");
    expect(line({ type: "checklist.deleted" }, "room", d)).toBe("removed the checklist item “Check PR” from “First”");
    expect(line({ type: "checklist.moved" }, "card", d)).toBe("moved the checklist item “Check PR”");
    expect(line({ type: "checklist.moved" }, "room", d)).toBe("moved the checklist item “Check PR” on “First”");
  });

  it("a checklist change says what changed: the tick, the text, or both", () => {
    expect(line({ type: "checklist.updated" }, "card", { name: "Check PR", ticked: true })).toBe(
      "marked the checklist item “Check PR” as done",
    );
    expect(line({ type: "checklist.updated" }, "room", { name: "Check PR", ticked: false })).toBe(
      "marked the checklist item “Check PR” as not done on “First”",
    );
    expect(line({ type: "checklist.updated" }, "card", { name: "Check the PR", from: "Check PR" })).toBe(
      "renamed the checklist item “Check PR” to “Check the PR”",
    );
    expect(line({ type: "checklist.updated" }, "room", { name: "Check the PR", from: "Check PR", ticked: true })).toBe(
      "renamed the checklist item “Check PR” to “Check the PR” and marked it as done on “First”",
    );
    // The event carried the text the item already had: nothing to name but the item.
    expect(line({ type: "checklist.updated" }, "card", { name: "Check PR" })).toBe("updated the checklist item “Check PR”");
  });

  it("a link line names the link as the card shows it, a label line the label", () => {
    expect(line({ type: "link.added" }, "card", { name: "example.com" })).toBe("added the link example.com");
    expect(line({ type: "link.added" }, "room", { name: "“Docs”" })).toBe("added the link “Docs” to “First”");
    expect(line({ type: "link.deleted" }, "card", { name: "example.com" })).toBe("removed the link example.com");
    expect(line({ type: "link.deleted" }, "room", { name: "example.com" })).toBe("removed the link example.com from “First”");
    expect(describeEntry(s, { type: "label.created" }, "room", { name: "bug" })).toBe("created the label “bug”");
    expect(describeEntry(s, { type: "label.deleted" }, "room", { name: "bug" })).toBe("deleted the label “bug”");
    expect(line({ type: "card.labeled" }, "card", { name: "bug" })).toBe("added the label “bug”");
    expect(line({ type: "card.labeled" }, "room", { name: "bug" })).toBe("added the label “bug” to “First”");
    expect(line({ type: "card.unlabeled" }, "card", { name: "bug" })).toBe("removed the label “bug”");
    expect(line({ type: "card.unlabeled" }, "room", { name: "bug" })).toBe("removed the label “bug” from “First”");
  });

  it("a long checklist item is cut to 60 characters like a card title", () => {
    const long = "x".repeat(61);
    expect(line({ type: "checklist.added" }, "card", { name: long })).toBe(`added the checklist item “${"x".repeat(60)}…”`);
    expect(line({ type: "checklist.added" }, "card", { name: "x".repeat(60) })).toBe(`added the checklist item “${"x".repeat(60)}”`);
  });

  it("without a detail the lines stay general", () => {
    expect(line({ type: "checklist.added" }, "room")).toBe("added a checklist item to “First”");
    expect(line({ type: "checklist.updated" }, "card")).toBe("updated a checklist item on this card");
    expect(line({ type: "checklist.moved" }, "card")).toBe("reordered the checklist of this card");
    expect(line({ type: "link.added" }, "card")).toBe("added a link to this card");
    expect(line({ type: "card.labeled" }, "room")).toBe("added a label to “First”");
    expect(describeEntry(s, { type: "label.deleted" }, "room")).toBe("deleted a label");
  });

  // Real 11-character ids: the reducer validates them.
  const A = "memberAna01";
  const card = "cardFirst01";
  const todo = "colTodo0001";
  const label = "labelBug001";
  const item = "itemCheck01";
  const link1 = "linkDocs001";
  const link2 = "linkPlain01";

  function run(events: Array<[string, Record<string, unknown>]>): { state: BoardState; details: Map<number, EntryDetail> } {
    let state = initialState();
    const details = new Map<number, EntryDetail>();
    events.forEach(([type, data], i) => {
      const p: Payload = { v: 1, type, by: A, at: 1795770000000, data };
      const env: Envelope = { seq: i + 1, id: `evt${String(i + 1).padStart(19, "0")}`, actor: "link:owner", ts: 1795770000000 + i * 1000, blob: "" };
      const r = apply(state, env, p);
      if (!r.applied) throw new Error(`event ${i + 1} (${type}) was ignored`);
      const d = entryDetail(state, r.state, p);
      if (d !== null) details.set(i + 1, d);
      state = r.state;
    });
    return { state, details };
  }

  const events: Array<[string, Record<string, unknown>]> = [
    ["room.created", { name: "Uni", columns: [{ columnId: todo, title: "To do", done: false }] }], // 1
    ["member.joined", { memberId: A, name: "Ana", kind: "human" }], // 2
    ["card.created", { cardId: card, columnId: todo, title: "Check PR", after: null }], // 3
    ["label.created", { labelId: label, name: "bug", color: "red" }], // 4
    ["card.labeled", { cardId: card, labelId: label }], // 5
    ["checklist.added", { cardId: card, itemId: item, text: "  Check PR  ", after: null }], // 6 (stored trimmed)
    ["checklist.updated", { cardId: card, itemId: item, done: true }], // 7
    ["checklist.updated", { cardId: card, itemId: item, text: "Check the PR", done: false }], // 8
    ["link.added", { cardId: card, linkId: link1, url: "https://example.com/docs", title: "Docs" }], // 9
    ["link.added", { cardId: card, linkId: link2, url: "https://example.com/a?b=1", title: "" }], // 10
    ["link.deleted", { cardId: card, linkId: link2 }], // 11
    ["checklist.deleted", { cardId: card, itemId: item }], // 12
    ["card.unlabeled", { cardId: card, labelId: label }], // 13
    ["label.deleted", { labelId: label }], // 14
  ];

  it("the card's History names each thing from the event that was applied", () => {
    const { state, details } = run(events);
    expect(cardHistory(state, card, (seq) => details.get(seq)).map((l) => l.text)).toEqual([
      "removed the label “bug”",
      "removed the checklist item “Check the PR”",
      "removed the link example.com",
      "added the link example.com",
      "added the link “Docs”",
      "renamed the checklist item “Check PR” to “Check the PR” and marked it as not done",
      "marked the checklist item “Check PR” as done",
      "added the checklist item “Check PR”",
      "added the label “bug”",
      "created this card in “To do”",
    ]);
  });

  it("the room's Activity names each thing and says where the card's title stands", () => {
    const { state, details } = run(events);
    const lines = roomActivity(state, 0, 100, (seq) => details.get(seq));
    expect(lines.slice(0, 4).map((l) => l.text)).toEqual([
      "deleted the label “bug”",
      "removed the label “bug” from “Check PR”",
      "removed the checklist item “Check the PR” from “Check PR”",
      "removed the link example.com from “Check PR”",
    ]);
    // Seq 6: the checklist item has the same text as the card. The card's title is the second
    // “Check PR” of the line — counted by hand:
    // 'added the checklist item “Check PR” to ' has 39 characters, so the title starts at 39.
    const added = lines.find((l) => l.seq === 6)!;
    expect(added.text).toBe("added the checklist item “Check PR” to “Check PR”");
    expect(added.cardAt).toBe(39);
    expect(added.text.slice(added.cardAt)).toBe("“Check PR”");
    // The card comes first in a line that names its column after it.
    const created = lines.find((l) => l.seq === 3)!;
    expect(created.text).toBe("created “Check PR” in “To do”");
    expect(created.cardAt).toBe(8);
    // A line without a card has no place for one.
    expect(lines.find((l) => l.seq === 4)!.cardAt).toBe(-1);
    expect(lines.find((l) => l.seq === 14)!.cardAt).toBe(-1);
  });

  it("entryDetail: null when the state does not have the thing the event names", () => {
    const { state } = run(events.slice(0, 3));
    expect(entryDetail(state, state, { type: "checklist.deleted", data: { cardId: card, itemId: "itemGone001" } })).toBeNull();
    expect(entryDetail(state, state, { type: "checklist.updated", data: { cardId: card, itemId: "itemGone001", done: true } })).toBeNull();
    expect(entryDetail(state, state, { type: "link.deleted", data: { cardId: card, linkId: "linkGone001" } })).toBeNull();
    expect(entryDetail(state, state, { type: "card.labeled", data: { cardId: card, labelId: "labelGone01" } })).toBeNull();
    expect(entryDetail(state, state, { type: "label.created", data: { labelId: 7 } })).toBeNull();
    expect(entryDetail(state, state, { type: "checklist.added", data: { cardId: 1, itemId: 2 } })).toBeNull();
  });
});

describe("P2-FIX-36 — an agent whose API token was revoked", () => {
  const agent = "tok_AAAAAAAAAAA";
  const state = (): BoardState => {
    const s = fixture();
    s.members[agent] = { name: "Claude local", kind: "agent" };
    s.cards.card1!.history = [{ seq: 1, type: "card.assigned", by: agent, at: 100, cardId: "card1" } as HistoryEntry];
    s.audit = [{ seq: 1, type: "card.assigned", by: ana, actor: "link:owner", at: 100, cardId: "card1" } as AuditEntry];
    return s;
  };
  const revoked = (id: string): boolean => id === agent;

  it("is marked as the actor of a line and as the assignee", () => {
    const s = state();
    expect(cardHistory(s, "card1", undefined, revoked)[0]!.who).toBe("Claude local (revoked)");
    expect(cardHistory(s, "card1")[0]!.who).toBe("Claude local");
    const line = roomActivity(s, 0, 10, () => ({ memberId: agent }), revoked)[0]!;
    expect(line.text).toBe("assigned Claude local (revoked) to “First”");
    expect(line.who).toBe("Ana");
    // The card's title still stands where the line says, after the mark.
    expect(line.text.slice(line.cardAt)).toBe("“First”");
    expect(describeEntry(s, { type: "card.unassigned", by: ana, cardId: "card1" }, "card", { memberId: agent }, revoked)).toBe(
      "unassigned Claude local (revoked)",
    );
  });
});
