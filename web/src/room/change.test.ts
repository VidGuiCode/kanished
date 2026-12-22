import { describe, expect, it } from "vitest";
import { makeCard, makeState } from "../testutil/fakes";
import { replacedTexts, seenTexts } from "./change";
import type { Change } from "./change";

function board() {
  const state = makeState();
  state.cards.c1 = makeCard({
    title: "Card one",
    description: "about",
    comments: [{ commentId: "k1", by: "m", at: 1, text: "old comment", edited: false }],
    checklist: [{ itemId: "i1", text: "old item", done: false }],
  });
  return state;
}

describe("what the author of a change knew of the texts it replaces", () => {
  it.each<[string, Record<string, unknown>, Record<string, string>]>([
    ["card.updated", { cardId: "c1", title: "new" }, { title: "Card one" }],
    ["card.updated", { cardId: "c1", description: "new" }, { description: "about" }],
    ["card.updated", { cardId: "c1", dueDate: "2026-12-24" }, {}],
    ["comment.edited", { cardId: "c1", commentId: "k1", text: "new" }, { text: "old comment" }],
    ["checklist.updated", { cardId: "c1", itemId: "i1", text: "new" }, { text: "old item" }],
    ["checklist.updated", { cardId: "c1", itemId: "i1", done: true }, {}],
    ["column.renamed", { columnId: "colA", title: "new" }, { title: "To do" }],
    ["comment.added", { cardId: "c1", commentId: "n", text: "new" }, {}],
    ["card.updated", { cardId: "gone", title: "new" }, {}],
    ["card.updated", { cardId: "constructor", title: "new" }, {}],
    ["comment.edited", { cardId: "c1", commentId: "gone", text: "new" }, {}],
  ])("%s %j replaces %j", (type, data, replaced) => {
    expect(replacedTexts(board(), { type, data })).toEqual(replaced);
  });

  it("own changes of the same field that still wait add what they wrote and what they replaced", () => {
    const own = (title: string, seen: string[], cardId = "c1"): Change => ({ type: "card.updated", data: { cardId, title }, seen: { title: seen } });
    const earlier = [own("first", ["Card one"]), own("other card", ["x"], "c2"), { type: "card.updated", data: { cardId: "c1", description: "text" }, seen: { description: ["about"] } }];
    expect(seenTexts({ title: "first" }, own("second", []), earlier)).toEqual({ title: ["first", "first", "Card one"] });
    expect(seenTexts({}, { type: "card.moved", data: { cardId: "c1" } }, earlier)).toBeUndefined();
  });
});
