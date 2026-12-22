// @vitest-environment node
import { describe, expect, it } from "vitest";
import { advanceSeq, apply, applyToDraft, DEFAULT_LIMITS, draftOf, initialState, insertAfter, limitsOf, MAX_AUDIT, MAX_HISTORY_PER_CARD } from "./reducer";
import { getOwn } from "./records";
import type { BoardState, Envelope, Payload } from "./types";

const ana = "memberAna01";
const roomData = {
  name: "R",
  columns: [
    { columnId: "colTodo0001", title: "To do", done: false },
    { columnId: "colDone0001", title: "Done", done: true },
  ],
};

function payload(type: string, data: Record<string, unknown>): Payload {
  return { v: 1, type, by: ana, at: 1795770000000, data };
}

function env(seq: number, actor = "link:owner"): Envelope {
  return { seq, id: `evt${String(seq).padStart(19, "0")}`, actor, ts: 1795770000000 + seq * 1000, blob: "" };
}

// stateWithRoom returns a state with the two-column room created at seq 1.
function stateWithRoom(limits?: { maxCardsPerRoom?: number; maxColumnsPerBoard?: number }): BoardState {
  const s = initialState(limits);
  const r = apply(s, env(1), payload("room.created", roomData));
  if (!r.applied) throw new Error("room.created was ignored");
  return r.state;
}

function applyOK(s: BoardState, seq: number, p: Payload, actor = "link:owner"): BoardState {
  const r = apply(s, env(seq, actor), p);
  if (!r.applied) throw new Error(`seq ${seq} (${p.type}) was ignored`);
  return r.state;
}

describe("initialState", () => {
  it("serialises to the empty §5 shape", () => {
    expect(JSON.parse(JSON.stringify(initialState()))).toEqual({
      name: "",
      members: {},
      columns: [],
      cards: {},
      labels: {},
      audit: [],
      lastSeq: 0,
      ignored: 0,
    });
  });

  it("uses the defaults for zero, negative or missing limits", () => {
    expect(limitsOf(initialState())).toEqual(DEFAULT_LIMITS);
    expect(limitsOf(initialState({}))).toEqual(DEFAULT_LIMITS);
    expect(limitsOf(initialState({ maxCardsPerRoom: 0, maxColumnsPerBoard: -3 }))).toEqual(DEFAULT_LIMITS);
    expect(limitsOf(initialState({ maxCardsPerRoom: 3, maxColumnsPerBoard: 4 }))).toEqual({
      maxCardsPerRoom: 3,
      maxColumnsPerBoard: 4,
    });
  });
});

describe("apply", () => {
  it("duplicate seq returns the same object and ignored unchanged", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null }));
    const before = s;
    const r = apply(s, env(2), payload("card.created", { cardId: "card0000002", columnId: "colTodo0001", title: "Two", after: null }));
    expect(r.applied).toBe(false);
    expect(r.state).toBe(before);
    expect(r.state.ignored).toBe(0);
    // A lower seq is skipped the same way.
    const r2 = apply(s, env(1), payload("room.created", roomData));
    expect(r2.applied).toBe(false);
    expect(r2.state).toBe(before);
  });

  it("room.created only at seq 1, never limited by the column count", () => {
    const five = {
      name: "R",
      columns: [0, 1, 2, 3, 4].map((i) => ({ columnId: `colExtra00${i}`, title: `C${i}`, done: false })),
    };
    const four = { name: "R", columns: five.columns.slice(0, 4) };
    // seq != 1 → ignored (a fresh state each time: a failed attempt still advances lastSeq).
    expect(apply(initialState({ maxColumnsPerBoard: 4 }), env(5), payload("room.created", five)).applied).toBe(false);
    // 5 columns over the limit of 4 → applied anyway (OQ-21, PROTOCOL.md §4.4).
    const over = apply(initialState({ maxColumnsPerBoard: 4 }), env(1), payload("room.created", five));
    expect(over.applied).toBe(true);
    expect(over.state.columns.length).toBe(5);
    // 4 columns at seq 1 → applied.
    const r = apply(initialState({ maxColumnsPerBoard: 4 }), env(1), payload("room.created", four));
    expect(r.applied).toBe(true);
    // A second room.created at seq 2 is ignored.
    expect(apply(r.state, env(2), payload("room.created", four)).applied).toBe(false);
  });

  it("orders cards: after null / found / missing / same after twice", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null }));
    s = applyOK(s, 3, payload("card.created", { cardId: "card0000002", columnId: "colTodo0001", title: "Two", after: "card0000001" }));
    s = applyOK(s, 4, payload("card.created", { cardId: "card0000003", columnId: "colTodo0001", title: "Three", after: "card0000001" }));
    expect(s.columns[0]?.cards).toEqual(["card0000001", "card0000003", "card0000002"]);
    s = applyOK(s, 5, payload("card.created", { cardId: "card0000004", columnId: "colTodo0001", title: "Four", after: "card0009999" }));
    expect(s.columns[0]?.cards).toEqual(["card0000001", "card0000003", "card0000002", "card0000004"]);
  });

  it("insertAfter helper", () => {
    expect(insertAfter(["a", "b"], "x", null)).toEqual(["x", "a", "b"]);
    expect(insertAfter(["a", "b"], "x", "a")).toEqual(["a", "x", "b"]);
    expect(insertAfter(["a", "b"], "x", "zz")).toEqual(["a", "b", "x"]);
  });

  it("column.deleted archives its cards with history and refuses the last column", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null }));
    s = applyOK(s, 3, payload("column.deleted", { columnId: "colTodo0001" }));
    expect(s.columns.map((c) => c.columnId)).toEqual(["colDone0001"]);
    const card = s.cards["card0000001"];
    expect(card?.archived).toBe(true);
    expect(card?.columnId).toBe("colTodo0001");
    expect(card?.history.map((h) => h.type)).toEqual(["card.created", "column.deleted"]);
    expect(card?.history[1]?.cardId).toBe("card0000001");
    expect(card?.history[1]?.columnId).toBe("colTodo0001");

    let single = initialState();
    single = applyOK(single, 1, payload("room.created", { name: "R", columns: [{ columnId: "colTodo0001", title: "To do", done: false }] }));
    expect(apply(single, env(2), payload("column.deleted", { columnId: "colTodo0001" })).applied).toBe(false);
  });

  it("card.restored with no column at all is ignored (PROTOCOL.md §4.5 rule 10)", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null }));
    s = applyOK(s, 3, payload("card.archived", { cardId: "card0000001" }));
    // No event sequence reaches this state (room.created needs a column and the last column is
    // never deleted), so the board is emptied here.
    s = { ...s, columns: [] };
    const r = apply(s, env(4), payload("card.restored", { cardId: "card0000001" }));
    expect(r.applied).toBe(false);
    expect(r.state.ignored).toBe(1);
    expect(r.state.cards["card0000001"]?.archived).toBe(true);
    expect(r.state.cards["card0000001"]?.history.map((h) => h.type)).toEqual(["card.created", "card.archived"]);
  });

  it("card.deleted removes blockedBy entries", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null }));
    s = applyOK(s, 3, payload("card.created", { cardId: "card0000002", columnId: "colTodo0001", title: "Two", after: null }));
    // Dependencies are a Phase 2 type; set blockedBy directly.
    s = { ...s, cards: { ...s.cards, card0000002: { ...s.cards["card0000002"]!, blockedBy: ["card0000001"] } } };
    s = applyOK(s, 4, payload("card.deleted", { cardId: "card0000001" }));
    expect(s.cards["card0000001"]).toBeUndefined();
    expect(s.cards["card0000002"]?.blockedBy).toEqual([]);
  });

  it("caps audit at 2000 and history at 100", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "T", after: null }));
    for (let i = 3; i <= 2003; i++) {
      s = applyOK(s, i, payload("card.updated", { cardId: "card0000001", title: `T${i}` }));
    }
    expect(s.audit.length).toBe(MAX_AUDIT);
    expect(s.audit[0]?.seq).toBe(4);
    expect(s.cards["card0000001"]?.history.length).toBe(MAX_HISTORY_PER_CARD);
  });

  it("a lowered limit keeps every card", () => {
    // The owner's example (OQ-21 option C, PROTOCOL.md §4.4): a board built while the limit was
    // 1 000 keeps its 800 cards when the limit drops to 500.
    let s = initialState({ maxCardsPerRoom: 500, maxColumnsPerBoard: 20 });
    s = applyOK(s, 1, payload("room.created", roomData));
    for (let i = 1; i <= 800; i++) {
      s = applyOK(s, i + 1, payload("card.created", {
        cardId: `card${String(i).padStart(7, "0")}`,
        columnId: "colTodo0001",
        title: "C",
        after: null,
      }));
    }
    expect(Object.keys(s.cards).length).toBe(800);
    expect(s.ignored).toBe(0);
    // The limits still ride on the state: the sending app reads them to refuse a new card.
    expect(limitsOf(s)).toEqual({ maxCardsPerRoom: 500, maxColumnsPerBoard: 20 });
  });

  it("columns past the limit: room.created and column.created apply", () => {
    let s = initialState({ maxCardsPerRoom: 10, maxColumnsPerBoard: 1 });
    s = applyOK(s, 1, payload("room.created", {
      name: "R",
      columns: [0, 1, 2].map((i) => ({ columnId: `colExtra00${i}`, title: `C${i}`, done: false })),
    }));
    expect(s.columns.length).toBe(3);
    s = applyOK(s, 2, payload("column.created", { columnId: "colExtra003", title: "C3", after: null }));
    expect(s.columns.length).toBe(4);
    expect(s.ignored).toBe(0);
  });

  it("limitsOf survives 10 applies", () => {
    let s = initialState({ maxCardsPerRoom: 3, maxColumnsPerBoard: 4 });
    s = applyOK(s, 1, payload("room.created", roomData));
    for (let i = 2; i <= 11; i++) {
      s = apply(s, env(i), payload("card.updated", { cardId: "card0000001", title: "x" })).state;
    }
    expect(limitsOf(s)).toEqual({ maxCardsPerRoom: 3, maxColumnsPerBoard: 4 });
  });

  it("never throws on 1000 random payload-shaped objects", () => {
    let s = stateWithRoom();
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const garbage = (depth: number): unknown => {
      const r = rand();
      if (depth > 2 || r < 0.3) return r < 0.1 ? null : r < 0.5 ? "x".repeat(Math.floor(rand() * 300)) : Math.floor(rand() * 100) - 50;
      if (r < 0.6) return [garbage(depth + 1), garbage(depth + 1)];
      const o: Record<string, unknown> = {};
      const n = Math.floor(rand() * 5);
      for (let i = 0; i < n; i++) o[`k${i}`] = garbage(depth + 1);
      return o;
    };
    for (let i = 0; i < 1000; i++) {
      const payload = { v: rand() < 0.5 ? 2 : 1, type: rand() < 0.5 ? "garbage.type" : "card.created", by: rand() < 0.5 ? "ai" : ana, at: rand() * 1e6 - 1, data: garbage(0) };
      const r = apply(s, env(2 + i), payload);
      expect(r.applied).toBe(false);
      s = r.state;
    }
  });

  it("room.renamed applies only for link:owner", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("room.renamed", { name: "Owner name" }), "link:owner");
    expect(s.name).toBe("Owner name");
    const r = apply(s, env(3, "link:edit"), payload("room.renamed", { name: "Editor name" }));
    expect(r.applied).toBe(false);
    expect(r.state.name).toBe("Owner name");
    expect(r.state.ignored).toBe(1);
  });

  it("member.joined upserts (re-join = rename and kind update)", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("member.joined", { memberId: "memberAna01", name: "Ana", kind: "human" }));
    s = applyOK(s, 3, payload("member.joined", { memberId: "memberAna01", name: "Ana C", kind: "agent" }));
    expect(s.members["memberAna01"]).toEqual({ name: "Ana C", kind: "agent" });
    // member.renamed of an unknown member is ignored.
    expect(apply(s, env(4), payload("member.renamed", { memberId: "memberBob01", name: "Bob" })).applied).toBe(false);
  });
});

describe("ids that are JavaScript prototype names (P2-FIX-02)", () => {
  it("ids named constructor behave like other ids", () => {
    // The same eleven events as testdata/vectors/events/ids.json.
    let s = stateWithRoom(); // seq 1: room.created
    s = applyOK(s, 2, payload("member.joined", { memberId: ana, name: "Ana", kind: "human" }));
    // seq 3: "constructor" is not a member yet, so the rename is ignored — not read from
    // Object.prototype (which would store a member without a kind).
    const r3 = apply(s, env(3), payload("member.renamed", { memberId: "constructor", name: "Eve" }));
    expect(r3.applied).toBe(false);
    s = r3.state;
    s = applyOK(s, 4, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "A", after: null }));
    // seq 5: the unknown member "constructor" cannot be assigned.
    const r5 = apply(s, env(5), payload("card.assigned", { cardId: "card0000001", memberId: "constructor" }));
    expect(r5.applied).toBe(false);
    s = r5.state;
    s = applyOK(s, 6, payload("card.created", { cardId: "constructor", columnId: "colTodo0001", title: "B", after: null }));
    s = applyOK(s, 7, payload("label.created", { labelId: "constructor", name: "bug", color: "red" }));
    s = applyOK(s, 8, payload("card.labeled", { cardId: "constructor", labelId: "constructor" }));
    s = applyOK(s, 9, payload("member.joined", { memberId: "constructor", name: "Eve", kind: "human" }));
    s = applyOK(s, 10, payload("card.assigned", { cardId: "card0000001", memberId: "constructor" }));
    s = applyOK(s, 11, payload("dependency.added", { cardId: "card0000001", blockedBy: "constructor" }));

    expect(s.ignored).toBe(2);
    expect(getOwn(s.members, "constructor")).toEqual({ name: "Eve", kind: "human" });
    expect(getOwn(s.cards, "constructor")?.labels).toEqual(["constructor"]);
    expect(getOwn(s.labels, "constructor")).toEqual({ name: "bug", color: "red" });
    expect(getOwn(s.cards, "card0000001")?.assignees).toEqual(["constructor"]);
    expect(getOwn(s.cards, "card0000001")?.blockedBy).toEqual(["constructor"]);
  });

  it("board records have no prototype", () => {
    const noPrototype = (s: BoardState): void => {
      expect(Object.getPrototypeOf(s.members)).toBeNull();
      expect(Object.getPrototypeOf(s.cards)).toBeNull();
      expect(Object.getPrototypeOf(s.labels)).toBeNull();
    };
    noPrototype(initialState());
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "A", after: null }));
    noPrototype(s);
    s = applyOK(s, 3, payload("card.deleted", { cardId: "card0000001" }));
    noPrototype(s);
    s = applyOK(s, 4, payload("label.created", { labelId: "lab00000001", name: "bug", color: "red" }));
    noPrototype(s);
    s = applyOK(s, 5, payload("label.updated", { labelId: "lab00000001", color: "blue" }));
    noPrototype(s);
    s = applyOK(s, 6, payload("label.deleted", { labelId: "lab00000001" }));
    noPrototype(s);
  });

  it("advanceSeq keeps the limits and never goes back", () => {
    const s = initialState({ maxCardsPerRoom: 5000 });
    const next = advanceSeq(s, 3);
    expect(limitsOf(next).maxCardsPerRoom).toBe(5000);
    expect(next.lastSeq).toBe(3);
    expect(advanceSeq(next, 2)).toBe(next);
  });
});

// Token authorship (PROTOCOL.md §4.5 rule 18, OQ-20, P3-13): the same table as Go TestActorAllowed,
// through apply on a one-column room. A refused event is ignored and adds no audit entry.
describe("token authorship rule", () => {
  const tokA = "tok_AAAAAAAAAAA";
  const tokB = "tok_BBBBBBBBBBB";
  const actorTokA = "token:AAAAAAAAAAA";
  const card = { cardId: "card0000001", columnId: "colTodo0001", title: "One", after: null };
  const joinA = { memberId: tokA, name: "Agent A", kind: "agent" };
  const joinB = { memberId: tokB, name: "Agent B", kind: "agent" };
  const cases: Array<[string, string, string, string, Record<string, unknown>, boolean]> = [
    ["forged token by from link:edit", "link:edit", "card.created", tokA, card, false],
    ["forged token by from link:owner", "link:owner", "card.created", tokA, card, false],
    ["forged token by from link:view", "link:view", "card.created", tokA, card, false],
    ["token with a person's by", actorTokA, "card.created", ana, card, false],
    ["token with another token's by", actorTokA, "card.created", tokB, card, false],
    ["announcement from link:edit", "link:edit", "member.joined", tokA, joinA, true],
    ["announcement from link:owner", "link:owner", "member.joined", tokA, joinA, true],
    ["announcement from link:view refused", "link:view", "member.joined", tokA, joinA, false],
    ["announcement with another memberId refused", "link:edit", "member.joined", tokA, joinB, false],
    ["announcement by a person", "link:edit", "member.joined", ana, joinA, true],
    ["token acts as itself", actorTokA, "card.created", tokA, card, true],
    ["token joins itself", actorTokA, "member.joined", tokA, joinA, true],
    ["token posts member.joined for another token (its own by)", actorTokA, "member.joined", tokA, joinB, true],
    ["person under a link", "link:edit", "card.created", ana, card, true],
    ["11-character id starting with tok_ is a person", "link:edit", "card.created", "tok_AAAAAAA", card, true],
    ["token: actor with a 10-character id is no token", "token:AAAAAAAAAA", "card.created", ana, card, true],
    ["token: actor with a 12-character id is no token", "token:AAAAAAAAAAAA", "card.created", ana, card, true],
    ["token: actor with a wrong length cannot vouch for tok_", "token:AAAAAAAAAA", "card.created", tokA, card, false],
  ];
  for (const [name, actor, type, by, data, want] of cases) {
    it(name, () => {
      let s = initialState();
      const room = apply(s, env(1), payload("room.created", {
        name: "R",
        columns: [{ columnId: "colTodo0001", title: "To do", done: false }],
      }));
      expect(room.applied).toBe(true);
      s = room.state;
      const r = apply(s, env(2, actor), { v: 1, type, by, at: 1795770000000, data });
      expect(r.applied).toBe(want);
      expect(r.state.ignored).toBe(want ? 0 : 1);
      expect(r.state.audit.length).toBe(want ? 2 : 1);
      expect(r.state.lastSeq).toBe(2);
    });
  }
});

describe("replay into a draft", () => {
  // Loading a room applies every event of the log (reducer-10): the cost must follow the number of
  // events, not the events times the cards.
  it("7000 events on 5000 cards take no copy of the board per event", () => {
    const cardId = (i: number): string => `card${String(i).padStart(7, "0")}`;
    const events = [payload("room.created", roomData), payload("label.created", { labelId: "lab00000001", name: "bug", color: "red" })];
    for (let i = 0; i < 5000; i++) {
      events.push(payload("card.created", { cardId: cardId(i), columnId: "colTodo0001", title: `Card ${i}`, after: null }));
    }
    for (let i = 0; i < 1000; i++) {
      events.push(payload("card.labeled", { cardId: cardId(i), labelId: "lab00000001" }));
      events.push(payload("card.moved", { cardId: cardId(i), columnId: "colDone0001", after: null }));
    }
    // The best of up to 3 runs: a busy machine only adds time.
    let draft = initialState();
    let elapsed = Infinity;
    for (let k = 0; k < 3 && elapsed >= 4000; k++) {
      const start = performance.now();
      draft = draftOf(initialState());
      for (const [i, p] of events.entries()) applyToDraft(draft, env(i + 1), p);
      elapsed = Math.min(elapsed, performance.now() - start);
    }
    expect(Object.keys(draft.cards)).toHaveLength(5000);
    expect(draft.ignored).toBe(0);
    expect(draft.audit).toHaveLength(MAX_AUDIT);
    expect(elapsed).toBeLessThan(4000); // under 1 s; one copy per event takes many seconds
  }, 60_000);

  it("changes only the draft, also when it deletes cards and labels", () => {
    let s = stateWithRoom();
    s = applyOK(s, 2, payload("label.created", { labelId: "lab00000001", name: "bug", color: "red" }));
    s = applyOK(s, 3, payload("card.created", { cardId: "card0000001", columnId: "colTodo0001", title: "A", after: null }));
    s = applyOK(s, 4, payload("card.created", { cardId: "card0000002", columnId: "colTodo0001", title: "B", after: null }));
    s = applyOK(s, 5, payload("card.labeled", { cardId: "card0000001", labelId: "lab00000001" }));
    s = applyOK(s, 6, payload("dependency.added", { cardId: "card0000001", blockedBy: "card0000002" }));
    const text = JSON.stringify(s);
    const draft = draftOf(s);
    expect(limitsOf(draft)).toEqual(limitsOf(s));
    expect(applyToDraft(draft, env(7), payload("label.deleted", { labelId: "lab00000001" }))).toBe(true);
    expect(applyToDraft(draft, env(8), payload("card.deleted", { cardId: "card0000002" }))).toBe(true);
    expect(applyToDraft(draft, env(9), payload("card.deleted", { cardId: "card0000002" }))).toBe(false);
    expect(applyToDraft(draft, env(9), payload("room.renamed", { name: "skipped: seq 9 is used" }))).toBe(false);
    expect(draft.ignored).toBe(1);
    expect(draft.name).toBe("R");
    expect(draft.cards["card0000001"]).toMatchObject({ labels: [], blockedBy: [] });
    expect(JSON.stringify(s)).toBe(text);
  });
});
