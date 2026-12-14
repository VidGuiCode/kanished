// @vitest-environment node
import { describe, expect, it } from "vitest";
import { makeCard, makeState } from "../testutil/fakes";
import { cardCount, checkCanCreate, columnCount, nearLimit } from "./limits";
import { apply, initialState, limitsOf } from "./reducer";

describe("board limits", () => {
  it("counts archived cards until deleted and checks both limits independently", () => {
    const state = makeState();
    state.cards.card2 = makeCard({ archived: true });
    state.columns[0]!.cards = ["card1"];
    expect(cardCount(state)).toBe(2);
    expect(columnCount(state)).toBe(2);
    for (const max of [2, 1]) {
      const limits = { maxCardsPerRoom: max, maxColumnsPerBoard: max };
      expect(checkCanCreate(state, limits, "card")).toBe(
        `This board has reached its limit of ${max} cards (archived cards count too). Delete cards you no longer need to add new ones.`,
      );
      expect(checkCanCreate(state, limits, "column")).toBe(
        `This board has reached its limit of ${max} columns. Delete a column to add a new one.`,
      );
    }
    const limits = { maxCardsPerRoom: 2, maxColumnsPerBoard: 3 };
    expect(checkCanCreate(state, limits, "column")).toBeNull();
    delete state.cards.card2;
    expect(cardCount(state)).toBe(1);
    expect(checkCanCreate(state, limits, "card")).toBeNull();
  });

  it.each([89, 90, 100, 101])("shows the usage hint at 90%% or more (%i of 100)", (count) => {
    const state = initialState();
    const limits = { maxCardsPerRoom: 100, maxColumnsPerBoard: 100 };
    for (let i = 0; i < count; i++) {
      state.cards[i] = makeCard();
      state.columns.push({ columnId: String(i), title: "Work", limit: null, done: false, cards: [] });
    }
    expect(nearLimit(state, limits, "card")).toBe(count >= 90);
    expect(nearLimit(state, limits, "column")).toBe(count >= 90);
  });

  it("replays all 800 existing cards at a lowered limit of 500 and refuses card 801", () => {
    let state = initialState({ maxCardsPerRoom: 500 });
    const columnId = "colTodo0001";
    function replay(type: string, data: Record<string, unknown>) {
      const seq = state.lastSeq + 1;
      const env = { seq, id: `evt${String(seq).padStart(19, "0")}`, actor: "link:owner", ts: seq, blob: "" };
      state = apply(state, env, { type, data, v: 1, by: "memberAna01", at: seq }).state;
    }
    replay("room.created", { name: "R", columns: [{ columnId, title: "Todo", done: false }] });
    for (let i = 1; i <= 800; i++) {
      replay("card.created", { cardId: `card${String(i).padStart(7, "0")}`, columnId, title: "C", after: null });
    }
    expect(cardCount(state)).toBe(800);
    expect(state.columns[0]?.cards).toHaveLength(800);
    expect(checkCanCreate(state, limitsOf(state), "card")).toBe(
      "This board has reached its limit of 500 cards (archived cards count too). Delete cards you no longer need to add new ones.",
    );
  });
});
