// @vitest-environment node
import { describe, expect, it } from "vitest";
import { blockers, blocking, wouldCreateCycle } from "./dependencies";
import { apply, initialState } from "./reducer";
import type { BoardState, Envelope, Payload } from "./types";

const ana = "memberAna01";

function env(seq: number): Envelope {
  return { seq, id: `evt${String(seq).padStart(19, "0")}`, actor: "link:owner", ts: 1795770000000 + seq * 1000, blob: "" };
}

function payload(type: string, data: Record<string, unknown>): Payload {
  return { v: 1, type, by: ana, at: 1795770000000, data };
}

// board builds a room with the cards c1..c4 in To do and c5 in the Done column.
function board(): BoardState {
  let s = initialState();
  s = apply(s, env(1), payload("room.created", {
    name: "R",
    columns: [
      { columnId: "colTodo0001", title: "To do", done: false },
      { columnId: "colDone0001", title: "Done", done: true },
    ],
  })).state;
  for (let i = 1; i <= 5; i++) {
    s = apply(s, env(i + 1), payload("card.created", {
      cardId: `card000000${i}`,
      columnId: i === 5 ? "colDone0001" : "colTodo0001",
      title: `C${i}`,
      after: null,
    })).state;
  }
  return s;
}

// edge sets one blockedBy relation directly on the state (the reducer is tested by the vectors).
function edge(s: BoardState, cardId: string, blockedBy: string): BoardState {
  const c = s.cards[cardId];
  if (c === undefined) throw new Error("no card");
  return { ...s, cards: { ...s.cards, [cardId]: { ...c, blockedBy: [...c.blockedBy, blockedBy] } } };
}

// The shared cycle table of P2-12 (PROTOCOL.md §4.5 rule 14) — the same cases as Go
// TestWouldCreateCycle.
describe("wouldCreateCycle", () => {
  it("self, direct, long and diamond", () => {
    let s = board();
    expect(wouldCreateCycle(s, "card0000001", "card0000001")).toBe(true); // self

    s = edge(board(), "card0000002", "card0000001"); // B by A
    expect(wouldCreateCycle(s, "card0000001", "card0000002")).toBe(true); // A by B closes it
    expect(wouldCreateCycle(s, "card0000002", "card0000001")).toBe(false); // the edge itself

    s = edge(edge(board(), "card0000001", "card0000002"), "card0000002", "card0000003"); // A by B, B by C
    expect(wouldCreateCycle(s, "card0000003", "card0000001")).toBe(true); // C by A closes it

    s = edge(edge(edge(edge(board(),
      "card0000001", "card0000002"), "card0000001", "card0000003"),
      "card0000002", "card0000004"), "card0000003", "card0000004"); // diamond
    expect(wouldCreateCycle(s, "card0000004", "card0000001")).toBe(true); // D by A closes the loop
    expect(wouldCreateCycle(s, "card0000002", "card0000003")).toBe(false); // B by C does not
  });

  it("archived cards count; unknown cards have no edges", () => {
    const s0 = edge(board(), "card0000002", "card0000001");
    const s = { ...s0, cards: { ...s0.cards, card0000002: { ...s0.cards["card0000002"]!, archived: true } } };
    expect(wouldCreateCycle(s, "card0000001", "card0000002")).toBe(true);
    expect(wouldCreateCycle(board(), "card0000001", "card0009999")).toBe(false);
  });

  it("a 1000-card chain closing the loop is detected without a stack overflow", () => {
    let s = initialState();
    s = apply(s, env(1), payload("room.created", {
      name: "R",
      columns: [{ columnId: "colTodo0001", title: "To do", done: false }],
    })).state;
    const cards: typeof s.cards = {};
    for (let i = 1; i <= 1000; i++) {
      const id = `card${String(i).padStart(7, "0")}`;
      cards[id] = {
        title: `C${i}`,
        description: "",
        columnId: "colTodo0001",
        archived: false,
        priority: "none",
        startDate: null,
        dueDate: null,
        assignees: [],
        labels: [],
        checklist: [],
        comments: [],
        links: [],
        blockedBy: i < 1000 ? [`card${String(i + 1).padStart(7, "0")}`] : [],
        createdBy: ana,
        createdAt: 1,
        history: [],
      };
    }
    s = { ...s, cards };
    expect(wouldCreateCycle(s, "card0001000", "card0000001")).toBe(true);
    expect(wouldCreateCycle(s, "card0000001", "card0001000")).toBe(false);
  });
});

describe("blockers / blocking", () => {
  it("blockers keeps blockedBy order and flags done, archived and deleted blockers inactive", () => {
    // c1 blocked by c2 (open), c5 (Done column), c3 (archived) and a deleted card.
    let s = board();
    s = { ...s, cards: { ...s.cards, card0000003: { ...s.cards["card0000003"]!, archived: true } } };
    s = {
      ...s,
      cards: {
        ...s.cards,
        card0000001: { ...s.cards["card0000001"]!, blockedBy: ["card0000002", "card0000005", "card0000003", "card0009999"] },
      },
    };
    expect(blockers(s, "card0000001")).toEqual([
      { cardId: "card0000002", active: true },
      { cardId: "card0000005", active: false }, // Done column
      { cardId: "card0000003", active: false }, // archived
      { cardId: "card0009999", active: false }, // deleted
    ]);
    expect(blockers(s, "card0009999")).toEqual([]); // unknown card
  });

  it("blocking lists the cards this card blocks, in board order", () => {
    // Cards created with after: null stack newest first, so the To do order is c4, c3, c2, c1;
    // c5 is alone in Done.
    let s = edge(board(), "card0000002", "card0000001"); // c2 blocked by c1
    s = edge(s, "card0000003", "card0000001");
    s = edge(s, "card0000005", "card0000001");
    expect(blocking(s, "card0000001")).toEqual(["card0000003", "card0000002", "card0000005"]);
    expect(blocking(s, "card0000004")).toEqual([]);
  });
});
