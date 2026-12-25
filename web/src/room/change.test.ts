import { describe, expect, it } from "vitest";
import { makeCard, makeState } from "../testutil/fakes";
import { isRelated, replacedTexts, seenTexts, unseenTexts } from "./change";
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

  it("a text that a stored change replaced counts only when its author did not know it", () => {
    const mine = { type: "card.updated", data: { cardId: "c1", title: "new" } };
    expect(unseenTexts({ title: "theirs" }, { title: ["Card one"] }, [mine])).toEqual({ title: "theirs" });
    expect(unseenTexts({ title: "Card one" }, { title: ["Card one"] }, [mine])).toBeUndefined();
    expect(unseenTexts({ title: " " }, { title: ["Card one"] }, [mine])).toBeUndefined();
    // An own newer title that stands in the log already, before this one that was sent again.
    expect(unseenTexts({ title: "newer" }, { title: ["Card one"] }, [mine, { ...mine, data: { cardId: "c1", title: "newer" } }])).toBeUndefined();
  });

  it("own changes of the same field that still wait add what they wrote and what they replaced", () => {
    const own = (title: string, seen: string[], cardId = "c1"): Change => ({ type: "card.updated", data: { cardId, title }, seen: { title: seen } });
    const earlier = [own("first", ["Card one"]), own("other card", ["x"], "c2"), { type: "card.updated", data: { cardId: "c1", description: "text" }, seen: { description: ["about"] } }];
    expect(seenTexts({ title: "first" }, own("second", []), earlier)).toEqual({ title: ["first", "Card one"] });
    expect(seenTexts({}, { type: "card.moved", data: { cardId: "c1" } }, earlier)).toBeUndefined();
  });

  it("many own changes that wait: each text is kept once, the one on the board first", () => {
    const earlier: Change[] = [];
    for (let i = 1; i <= 40; i++) {
      const change: Change = { type: "card.updated", data: { cardId: "c1", title: `Title ${i}` } };
      const shown = i === 1 ? "Card one" : `Title ${i - 1}`;
      earlier.push({ ...change, seen: seenTexts({ title: shown }, change, earlier) });
    }
    const last = earlier[39]!.seen!.title!;
    expect(last[0]).toBe("Title 39");
    expect([...last].sort()).toEqual(["Card one", ...Array.from({ length: 39 }, (_, i) => `Title ${i + 1}`)].sort());
  });
});

describe("isRelated", () => {
  it.each<[boolean, string, Record<string, unknown>, string, Record<string, unknown>]>([
    [true, "card.updated", { cardId: "c1", title: "a" }, "card.updated", { cardId: "c1", title: "b" }],
    [false, "card.updated", { cardId: "c1", title: "a" }, "card.updated", { cardId: "c2", title: "a" }],
    [true, "column.created", { columnId: "k", title: "a", after: null }, "card.created", { cardId: "c1", columnId: "k", title: "a", after: null }],
    [true, "label.created", { labelId: "l" }, "card.labeled", { cardId: "c1", labelId: "l" }],
    [true, "card.created", { cardId: "c1", columnId: "k" }, "dependency.added", { cardId: "c2", blockedBy: "c1" }],
    [true, "member.joined", { memberId: "m" }, "card.assigned", { cardId: "c1", memberId: "m" }],
    [false, "column.created", { columnId: "k", after: null }, "column.created", { columnId: "l", after: null }],
    [true, "room.renamed", { name: "a" }, "room.renamed", { name: "b" }],
    [false, "room.renamed", { name: "a" }, "card.updated", { cardId: "c1" }],
    [false, "card.updated", { cardId: "c1" }, "room.renamed", { name: "a" }],
  ])("%s: %s %j and %s %j", (related, type, data, type2, data2) => {
    expect(isRelated({ type, data }, { type: type2, data: data2 })).toBe(related);
  });
});
