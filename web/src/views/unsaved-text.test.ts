import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCard, makeFakeSession, makeState } from "../testutil/fakes";
import type { Change } from "../room/change";
import { getDraft, getDraftBase, giveUpDrafts, setDraft } from "./card/drafts";
import { changeTexts, placeBack, renderUnsavedTexts, takeLostDrafts } from "./unsaved-text";

const noForms = { open: () => false };

function room() {
  const state = makeState();
  state.cards.c1 = makeCard({
    title: "Card one",
    description: "stored",
    comments: [{ commentId: "k1", by: "m", at: 1, text: "old comment", edited: false }],
    checklist: [{ itemId: "i1", text: "old item", done: false }],
  });
  return { state, session: makeFakeSession(state) };
}

describe("text typed into a card that the person deletes (P2-FIX-58)", () => {
  // deleting removes the card from the board as it is seen; the server has not answered yet.
  function deleting() {
    const { state, session } = room();
    setDraft(session, "c1", "comment-add", "typed");
    giveUpDrafts(session, "c1", true);
    expect(takeLostDrafts(session, state)).toEqual({ gone: "", texts: [] }); // the deletion is not on the board yet: the mark stays
    const without = { ...state, cards: { ...state.cards } };
    delete without.cards.c1;
    const now = session as unknown as { state: typeof state; confirmedState: typeof state };
    now.state = without;
    expect(takeLostDrafts(session, state)).toEqual({ gone: "", texts: [] });
    return { state, without, session, now };
  }

  it("is still there when the server refuses the deletion, and is shown when someone else deletes the card later", () => {
    const { state, without, session, now } = deleting();
    expect(getDraft(session, "c1", "comment-add")).toBe("typed");
    now.state = state; // refused: the card is back
    expect(takeLostDrafts(session, state)).toEqual({ gone: "", texts: [] });
    expect(getDraft(session, "c1", "comment-add")).toBe("typed");
    now.state = now.confirmedState = without;
    expect(takeLostDrafts(session, state)).toEqual({ gone: "“Card one” is no longer on the board.", texts: [{ label: "Comment: “Card one”", text: "typed" }] });
  });

  it("goes with the card once the server has deleted it, and a card that a backup brings back is like every other", () => {
    const { state, without, session, now } = deleting();
    now.confirmedState = without;
    expect(takeLostDrafts(session, state)).toEqual({ gone: "", texts: [] });
    expect(getDraft(session, "c1", "comment-add")).toBeUndefined();
    now.state = now.confirmedState = state;
    setDraft(session, "c1", "comment-add", "again");
    now.state = now.confirmedState = without;
    // Not even the board before knew the card.
    expect(takeLostDrafts(session, without)).toEqual({ gone: "The card is no longer on the board.", texts: [{ label: "Comment: a card that is gone", text: "again" }] });
  });
});

describe("text typed into a comment or a checklist item that goes", () => {
  // without returns the board with a card that has lost its comment and its checklist item.
  const without = (state: ReturnType<typeof makeState>): typeof state => ({
    ...state,
    cards: { ...state.cards, c1: { ...(state.cards.c1 as NonNullable<typeof state.cards.c1>), comments: [], checklist: [] } },
  });

  it.each([
    ["comment-edit:k1", "The comment", "Comment"],
    ["checklist-edit:i1", "The checklist item", "Checklist item"],
  ])("%s is handed out once when someone else deleted the entry; what still has its field stays", (field, gone, name) => {
    const { state, session } = room();
    setDraft(session, "c1", field, "a long text", "old");
    setDraft(session, "c1", "comment-add", "another");
    expect(takeLostDrafts(session, state).texts).toEqual([]);
    const now = session as unknown as { state: typeof state; confirmedState: typeof state };
    now.state = now.confirmedState = without(state);
    expect(takeLostDrafts(session, state)).toEqual({ gone: `${gone} is no longer on the board.`, texts: [{ label: `${name}: “Card one”`, text: "a long text" }] });
    expect(takeLostDrafts(session, now.state).texts).toEqual([]);
    expect(getDraft(session, "c1", "comment-add")).toBe("another");
  });

  it("who deletes the entry gives the text up, but not before the server has deleted it", () => {
    const { state, session } = room();
    const now = session as unknown as { state: typeof state; confirmedState: typeof state };
    const remove = (): void => {
      now.state = without(state);
      expect(takeLostDrafts(session, state).texts).toEqual([]);
      expect(getDraft(session, "c1", "comment-edit:k1")).toBe("typed");
    };
    setDraft(session, "c1", "comment-edit:k1", "typed", "old comment");
    remove();
    now.state = state; // refused: the comment is back, and the text with it
    expect(takeLostDrafts(session, now.state).texts).toEqual([]);
    remove();
    now.confirmedState = now.state;
    expect(takeLostDrafts(session, now.state).texts).toEqual([]);
    expect(getDraft(session, "c1", "comment-edit:k1")).toBeUndefined();
  });
});

describe("text of a change that is not on the board", () => {
  it.each<[string, Change, string, string]>([
    ["a description", { type: "card.updated", data: { cardId: "c1", description: "typed" } }, "description", "typed"],
    ["a title", { type: "card.updated", data: { cardId: "c1", title: "typed" } }, "title", "typed"],
    ["a comment", { type: "comment.added", data: { cardId: "c1", commentId: "n", text: "typed" } }, "comment-add", "typed"],
    ["an edited comment", { type: "comment.edited", data: { cardId: "c1", commentId: "k1", text: "typed" } }, "comment-edit:k1", "typed"],
    ["a checklist item", { type: "checklist.added", data: { cardId: "c1", itemId: "n", text: "typed", after: null } }, "checklist-add", "typed"],
    ["an edited checklist item", { type: "checklist.updated", data: { cardId: "c1", itemId: "i1", text: "typed" } }, "checklist-edit:i1", "typed"],
    ["a link", { type: "link.added", data: { cardId: "c1", linkId: "n", url: "https://example.com", title: "" } }, "link-url", "https://example.com"],
  ])("%s goes back into its field", (_name, change, field, text) => {
    const { session } = room();
    expect(placeBack(session, change, noForms)).toEqual({ kept: "c1", left: [] });
    expect(getDraft(session, "c1", field)).toBe(text);
  });

  it("a field with newer unsaved text keeps it, and the refused text is handed out", () => {
    const { session } = room();
    setDraft(session, "c1", "comment-add", "the next one");
    const change = { type: "comment.added", data: { cardId: "c1", commentId: "n", text: "typed" } };
    expect(placeBack(session, change, noForms)).toEqual({ kept: null, left: [{ label: "Comment on “Card one”", text: "typed" }] });
    expect(getDraft(session, "c1", "comment-add")).toBe("the next one");
  });

  it("text without a field is handed out: the card, the comment or the column is gone", () => {
    const { session } = room();
    const left = (change: Change): string[] => placeBack(session, change, noForms).left.map((t) => t.text);
    expect(left({ type: "comment.added", data: { cardId: "gone", commentId: "n", text: "a" } })).toEqual(["a"]);
    expect(left({ type: "comment.edited", data: { cardId: "c1", commentId: "gone", text: "b" } })).toEqual(["b"]);
    expect(left({ type: "card.created", data: { cardId: "n", columnId: "gone", title: "c", after: null } })).toEqual(["c"]);
    expect(left({ type: "room.renamed", data: { name: "d" } })).toEqual(["d"]);

  });

  it("a stored text that someone else wrote while the change waited is not the one it was typed over", () => {
    const refuse = (seen: string[]): string | undefined => {
      const { session } = room(); // the board holds "stored"
      placeBack(session, { type: "card.updated", data: { cardId: "c1", description: "typed" }, seen: { description: seen } }, noForms);
      return getDraftBase(session, "c1", "description");
    };
    expect(refuse(["stored"])).toBe("stored"); // nobody else changed it
    expect(refuse(["before"])).toBe("before"); // the editor says so, and Save asks
    expect(refuse(["own first text", "own first text", "stored"])).toBe("stored"); // an own waiting change stood over it
    // Typed back to a text it had replaced before: the base is never the typed text itself.
    expect(refuse(["typed", "before"])).toBe("before");

    const open = vi.fn(() => true);
    const { session } = room();
    placeBack(session, { type: "column.renamed", data: { columnId: "colA", title: "typed" }, seen: { title: ["before"] } }, { open });
    expect(open).toHaveBeenCalledWith("rename:colA", "typed", "before");
  });

  it("a text the person replaced since is not brought back, and a change without text has none", () => {
    const { state, session } = room();
    if (state.cards.c1) state.cards.c1.description = "second"; // shown already, as the board does
    const first = { type: "card.updated", data: { cardId: "c1", description: "first" } };
    (session as unknown as { unsentChanges: Change[] }).unsentChanges = [{ type: "card.updated", data: { cardId: "c1", description: "second" } }];
    expect(placeBack(session, first, noForms)).toEqual({ kept: null, left: [] });
    expect(getDraft(session, "c1", "description")).toBeUndefined();
    expect(changeTexts(state, { type: "card.moved", data: { cardId: "c1", columnId: "colB", after: null } })).toEqual([]);
    expect(changeTexts(state, { type: "card.updated", data: { cardId: "c1", dueDate: "2026-12-24" } })).toEqual([]);
  });
});

describe("renderUnsavedTexts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("shows each text in full with its own Copy button", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = renderUnsavedTexts([{ label: "Comment on “A”", text: "line 1\nline 2" }, { label: "New card", text: "B" }], "Not saved");
    expect(el.querySelector("p")?.textContent).toBe("Not saved");
    document.body.append(el);
    const fields = Array.from(el.querySelectorAll("textarea"));
    expect(fields.map((f) => f.value)).toEqual(["line 1\nline 2", "B"]);
    expect(fields.every((f) => f.readOnly)).toBe(true);
    const copy = el.querySelector<HTMLButtonElement>(".unsaved-text-copy");
    expect(copy?.getAttribute("aria-label")).toBe("Copy: Comment on “A”");
    copy?.click();
    await vi.waitFor(() => expect(el.querySelector(".unsaved-text-note")?.textContent).toBe("Copied."));
    expect(writeText).toHaveBeenCalledWith("line 1\nline 2");
  });

  it("selects the text when the page may not use the clipboard", () => {
    vi.stubGlobal("navigator", {});
    const el = renderUnsavedTexts([{ label: "New card", text: "B" }]);
    expect(el.querySelector("p")).toBeNull();
    document.body.append(el);
    el.querySelector<HTMLButtonElement>(".unsaved-text-copy")?.click();
    expect(document.activeElement).toBe(el.querySelector("textarea"));
    expect(el.querySelector(".unsaved-text-note")?.textContent).toBe("Press Ctrl+C to copy.");
  });
});
