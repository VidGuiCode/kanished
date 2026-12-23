// @vitest-environment node
import { describe, expect, it } from "vitest";
import { archivedCards, checklistProgress, columnCount, isBlocked, isColumnFull, isOverdue, memberLabel, todayLocal, visibleCards } from "./derived";
import { apply, initialState } from "./reducer";
import type { BoardState, Card, Envelope, Payload } from "./types";
import { makeCard, makeState } from "../testutil/fakes";
import { emptyFilter, weekRange } from "./filter";
import type { CardFilter, CardSort } from "./filter";

// deepFreeze freezes an object and everything reachable from it: a function that mutated the state
// it was given throws in strict mode instead of passing.
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

const ana = "memberAna01";

function env(seq: number): Envelope {
  return { seq, id: `evt${String(seq).padStart(19, "0")}`, actor: "link:owner", ts: 1795770000000 + seq * 1000, blob: "" };
}

function payload(type: string, data: Record<string, unknown>): Payload {
  return { v: 1, type, by: ana, at: 1795770000000, data };
}

function board(): BoardState {
  let s = initialState();
  s = apply(s, env(1), payload("room.created", {
    name: "R",
    columns: [
      { columnId: "colTodo0001", title: "To do", done: false },
      { columnId: "colDone0001", title: "Done", done: true },
    ],
  })).state;
  s = apply(s, env(2), payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "Blocker", after: null })).state;
  s = apply(s, env(3), payload("card.created", { cardId: "card0000002", columnId: "colTodo0001", title: "Blocked", after: null })).state;
  s = apply(s, env(4), payload("card.updated", { cardId: "card0000002", dueDate: "2026-11-01" })).state;
  return s;
}

describe("isBlocked / isOverdue", () => {
  it("blocked by an open card; not by done-column, archived or unknown", () => {
    let s = board();
    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, blockedBy: ["card0000001"] } } };
    expect(isBlocked(s, "card0000002")).toBe(true);
    expect(isBlocked(s, "card0000001")).toBe(false);
    expect(isBlocked(s, "card0009999")).toBe(false);

    s = { ...s, cards: { ...s.cards, card0000001: { ...s.cards["card0000001"]!, columnId: "colDone0001" } } };
    expect(isBlocked(s, "card0000002")).toBe(false);

    s = { ...s, cards: { ...s.cards, card0000001: { ...s.cards["card0000001"]!, columnId: "colTodo0001", archived: true } } };
    expect(isBlocked(s, "card0000002")).toBe(false);

    // A blocker id with no card does not block; next to a real blocker it does.
    s = { ...s, cards: { ...s.cards, card0000001: { ...s.cards["card0000001"]!, archived: false }, card0000002: { ...s.cards["card0000002"]!, blockedBy: ["card0009999"] } } };
    expect(isBlocked(s, "card0000002")).toBe(false);
    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, blockedBy: ["card0009999", "card0000001"] } } };
    expect(isBlocked(s, "card0000002")).toBe(true);
  });

  it("overdue only when due < today and not archived and not in a done column", () => {
    let s = board();
    expect(isOverdue(s, "card0000002", "2026-11-02")).toBe(true);
    expect(isOverdue(s, "card0000002", "2026-11-01")).toBe(false);
    expect(isOverdue(s, "card0000002", "2026-10-31")).toBe(false);
    expect(isOverdue(s, "card0009999", "2026-11-02")).toBe(false);

    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, columnId: "colDone0001" } } };
    expect(isOverdue(s, "card0000002", "2026-11-02")).toBe(false);

    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, columnId: "colTodo0001", archived: true } } };
    expect(isOverdue(s, "card0000002", "2026-11-02")).toBe(false);
  });

  it("isOverdue: invalid today or no due date → false (vector 8 cases)", () => {
    const s = board();
    expect(isOverdue(s, "card0000002", "2026-13-01")).toBe(false); // invalid today
    expect(isOverdue(s, "card0000002", "not a date")).toBe(false);
    expect(isOverdue(s, "card0000001", "2026-11-02")).toBe(false); // dueDate null
  });

  it("isBlocked: a deleted blocker id no longer blocks", () => {
    let s = board();
    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, blockedBy: ["card0009999"] } } };
    expect(isBlocked(s, "card0000002")).toBe(false);
    // No blockers at all → false.
    expect(isBlocked(s, "card0000001")).toBe(false);
  });

  it("todayLocal formats YYYY-MM-DD in local time", () => {
    expect(todayLocal(new Date(2026, 10, 27, 23, 59))).toBe("2026-11-27");
    expect(todayLocal(new Date(2026, 0, 5, 0, 1))).toBe("2026-01-05");
    expect(/^\d{4}-\d{2}-\d{2}$/.test(todayLocal())).toBe(true);
  });
});

describe("checklistProgress", () => {
  it("empty checklist → 0/0; mixed; all done", () => {
    expect(checklistProgress(makeCard())).toEqual({ done: 0, total: 0 });
    const mixed: Card = makeCard({
      checklist: [
        { itemId: "item0000001", text: "a", done: true },
        { itemId: "item0000002", text: "b", done: false },
        { itemId: "item0000003", text: "c", done: true },
      ],
    });
    expect(checklistProgress(mixed)).toEqual({ done: 2, total: 3 });
    const all: Card = makeCard({
      checklist: [
        { itemId: "item0000001", text: "a", done: true },
        { itemId: "item0000002", text: "b", done: true },
      ],
    });
    expect(checklistProgress(all)).toEqual({ done: 2, total: 2 });
  });
});

describe("memberLabel", () => {
  it("ai → Any agent; known member → its name; unknown tok_ → Agent; other unknown → Unknown member", () => {
    const s = makeState();
    s.members = { memberAna01: { name: "Ana", kind: "human" } };
    expect(memberLabel(s, "ai")).toBe("Any agent");
    expect(memberLabel(s, "memberAna01")).toBe("Ana");
    expect(memberLabel(s, "tok_abcdefghijk")).toBe("Agent");
    expect(memberLabel(s, "memberWho01")).toBe("Unknown member");
  });
});

describe("columnCount / isColumnFull / archivedCards (P2-13)", () => {
  it("columnCount: the column's card count; a missing column is 0", () => {
    const s = board(); // two cards in colTodo0001
    expect(columnCount(s, "colTodo0001")).toBe(2);
    expect(columnCount(s, "colMissing1")).toBe(0);
  });

  it("isColumnFull: no limit never full; below, equal and over the limit", () => {
    let s = board();
    expect(isColumnFull(s, "colTodo0001")).toBe(false); // no limit
    s = { ...s, columns: s.columns.map((c) => (c.columnId === "colTodo0001" ? { ...c, limit: 3 } : c)) };
    expect(isColumnFull(s, "colTodo0001")).toBe(false); // 2 < 3
    s = { ...s, columns: s.columns.map((c) => (c.columnId === "colTodo0001" ? { ...c, limit: 2 } : c)) };
    expect(isColumnFull(s, "colTodo0001")).toBe(true); // 2 = 2
    s = { ...s, columns: s.columns.map((c) => (c.columnId === "colTodo0001" ? { ...c, limit: 1 } : c)) };
    expect(isColumnFull(s, "colTodo0001")).toBe(true); // 2 > 1
    expect(isColumnFull(s, "colMissing1")).toBe(false);
  });

  it("archivedCards: newest archive first, ties by id descending", () => {
    let s = board();
    s = apply(s, env(10), payload("card.created", { cardId: "card0000003", columnId: "colTodo0001", title: "C", after: null })).state;
    s = apply(s, env(11), payload("card.archived", { cardId: "card0000002" })).state;
    s = apply(s, env(12), payload("card.archived", { cardId: "card0000003" })).state;
    s = apply(s, env(13), payload("card.archived", { cardId: "card0000001" })).state;
    expect(archivedCards(s)).toEqual(["card0000001", "card0000003", "card0000002"]); // by the last history at
  });
});

// --- visibleCards (P2-14) ---------------------------------------------------

// reuses `ana` from above
const bob = "memberBob01";
const bug = "lbl00000001";
const ui = "lbl00000002";

// fixtureBoard: three columns, about ten cards covering every card field. today is fixed to
// 2026-12-02 (a Wednesday, week 2026-11-30 .. 2026-12-06).
function fixtureBoard(): BoardState {
  const s = initialState();
  s.members = { [ana]: { name: "Ana", kind: "human" }, [bob]: { name: "Bob", kind: "human" } };
  s.labels = { [bug]: { name: "bug", color: "red" }, [ui]: { name: "ui", color: "blue" } };
  s.columns = [
    { columnId: "colA", title: "To do", done: false, limit: null, cards: ["cardA1", "cardA2", "cardA3"] },
    { columnId: "colB", title: "Doing", done: false, limit: null, cards: ["cardB1", "cardB2", "cardB3", "cardB4"] },
    { columnId: "colC", title: "Done", done: true, limit: null, cards: [] },
  ];
  s.cards = {
    cardA1: makeCard({
      title: "Fix Login Bug",
      columnId: "colA",
      labels: [bug],
      priority: "high",
      dueDate: "2026-11-28",
      assignees: [ana],
      checklist: [{ itemId: "chkl00000001", text: "Repro the login bug", done: false }],
      comments: [{ commentId: "comm00000001", by: ana, at: 1, text: "Seen on staging", edited: false }],
    }),
    cardA2: makeCard({
      title: "Polish dashboard UI",
      columnId: "colA",
      description: "Make it pretty",
      labels: [ui],
      priority: "medium",
      dueDate: "2026-12-04",
    }),
    cardA3: makeCard({ title: "Writing", columnId: "colA", labels: [bug], assignees: [bob] }),
    cardB1: makeCard({
      title: "Deploy server",
      columnId: "colB",
      labels: [bug, ui],
      priority: "urgent",
      dueDate: "2026-12-08",
      assignees: ["ai"],
    }),
    cardB2: makeCard({
      title: "Ship release",
      columnId: "colB",
      priority: "low",
      assignees: [ana],
      blockedBy: ["cardA1"],
    }),
    cardB3: makeCard({ title: "Old mockups", columnId: "colB", archived: true, priority: "high", dueDate: "2026-11-01" }),
    cardB4: makeCard({ title: "Cleanup", columnId: "colB", priority: "urgent", dueDate: "2026-12-08" }),
  };
  return s;
}

function f(over: Partial<CardFilter> = {}): CardFilter {
  return { ...emptyFilter(), ...over };
}

function ids(state: BoardState, filter: CardFilter, sort: CardSort = "manual"): Record<string, string[]> {
  return visibleCards(state, filter, sort, "2026-12-02");
}

describe("visibleCards", () => {
  it("no filter shows every non-archived card in manual order; empty columns stay keys", () => {
    const out = ids(fixtureBoard(), f());
    expect(out).toEqual({
      colA: ["cardA1", "cardA2", "cardA3"],
      colB: ["cardB1", "cardB2", "cardB4"],
      colC: [],
    });
  });

  it("text: single term, two terms AND, case-insensitive; no match empties every column", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ text: "login" })).colA).toEqual(["cardA1"]);
    expect(ids(s, f({ text: "Fix Bug" })).colA).toEqual(["cardA1"]); // both terms in the title
    expect(ids(s, f({ text: "fix deploy" }))).toEqual({ colA: [], colB: [], colC: [] });
  });

  it("a broken character in the search finds the text it was stored as (P2-FIX-58)", () => {
    const s = fixtureBoard();
    s.cards.cardA1!.title = "Party \ufffd";
    expect(ids(s, f({ text: "party \ud83d" })).colA).toEqual(["cardA1"]);
  });

  it("text matches in the description, checklist, comments and label names", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ text: "pretty" })).colA).toEqual(["cardA2"]); // description
    expect(ids(s, f({ text: "repro" })).colA).toEqual(["cardA1"]); // checklist
    expect(ids(s, f({ text: "staging" })).colA).toEqual(["cardA1"]); // comment
    expect(ids(s, f({ text: "ui" }))).toEqual({ colA: ["cardA2"], colB: ["cardB1"], colC: [] }); // label name
  });

  it("assignees: one, two (OR), ai and none", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ assignees: [ana] }))).toEqual({ colA: ["cardA1"], colB: ["cardB2"], colC: [] });
    expect(ids(s, f({ assignees: [ana, bob] }))).toEqual({
      colA: ["cardA1", "cardA3"],
      colB: ["cardB2"],
      colC: [],
    });
    expect(ids(s, f({ assignees: ["ai"] }))).toEqual({ colA: [], colB: ["cardB1"], colC: [] });
    expect(ids(s, f({ assignees: ["none"] }))).toEqual({ colA: ["cardA2"], colB: ["cardB4"], colC: [] });
  });

  it("labels: one, two (OR); a deleted label id matches nothing", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ labels: [bug] }))).toEqual({ colA: ["cardA1", "cardA3"], colB: ["cardB1"], colC: [] });
    expect(ids(s, f({ labels: [bug, ui] }))).toEqual({
      colA: ["cardA1", "cardA2", "cardA3"],
      colB: ["cardB1"],
      colC: [],
    });
    expect(ids(s, f({ labels: ["lbl00000999"] }))).toEqual({ colA: [], colB: [], colC: [] });
  });

  it("priorities combine with OR", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ priorities: ["high"] }))).toEqual({ colA: ["cardA1"], colB: [], colC: [] });
    expect(ids(s, f({ priorities: ["urgent", "low"] }))).toEqual({ colA: [], colB: ["cardB1", "cardB2", "cardB4"], colC: [] });
  });

  it("due: overdue, this week, no due date (fixed today)", () => {
    const s = fixtureBoard();
    expect(weekRange("2026-12-02")).toEqual({ start: "2026-11-30", end: "2026-12-06" });
    expect(ids(s, f({ due: "overdue" }))).toEqual({ colA: ["cardA1"], colB: [], colC: [] });
    expect(ids(s, f({ due: "week" }))).toEqual({ colA: ["cardA2"], colB: [], colC: [] });
    expect(ids(s, f({ due: "none" }))).toEqual({ colA: ["cardA3"], colB: ["cardB2"], colC: [] });
  });

  it("blocked and unblocked", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ blocked: "blocked" }))).toEqual({ colA: [], colB: ["cardB2"], colC: [] });
    expect(ids(s, f({ blocked: "unblocked" }))).toEqual({
      colA: ["cardA1", "cardA2", "cardA3"],
      colB: ["cardB1", "cardB4"],
      colC: [],
    });
  });

  it("groups combine with AND", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ text: "bug", priorities: ["high"] }))).toEqual({ colA: ["cardA1"], colB: [], colC: [] });
    expect(ids(s, f({ labels: [bug], assignees: [ana] }))).toEqual({ colA: ["cardA1"], colB: [], colC: [] });
    expect(ids(s, f({ due: "none", blocked: "blocked" }))).toEqual({ colA: [], colB: ["cardB2"], colC: [] });
  });

  it("archived cards never appear, even with a matching filter", () => {
    const s = fixtureBoard();
    expect(ids(s, f({ text: "mockups" }))).toEqual({ colA: [], colB: [], colC: [] });
    expect(ids(s, f({ priorities: ["high"] })).colB).toEqual([]);
  });

  it("sort priority reorders and keeps manual order on ties; sort due is ascending, null last", () => {
    const s = fixtureBoard();
    expect(ids(s, f(), "priority").colB).toEqual(["cardB1", "cardB4", "cardB2"]); // urgent tie keeps manual order
    expect(ids(s, f(), "priority").colA).toEqual(["cardA1", "cardA2", "cardA3"]);
    expect(ids(s, f(), "due").colB).toEqual(["cardB1", "cardB4", "cardB2"]); // equal dates keep manual order, null last
    expect(ids(s, f(), "due").colA).toEqual(["cardA1", "cardA2", "cardA3"]);
  });

  it("does not mutate the input state (deep-frozen)", () => {
    const s = fixtureBoard();
    deepFreeze(s);
    const filter = f({ text: "bug", labels: [bug], due: "week" });
    deepFreeze(filter);
    expect(() => ids(s, filter, "priority")).not.toThrow();
    expect(s.columns[0]!.cards).toEqual(["cardA1", "cardA2", "cardA3"]);
  });
});
