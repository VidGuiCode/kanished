import { describe, expect, it, vi } from "vitest";
import { clearCardDrafts, clearDraft, draftFields, getDraft, renderDraftNote, setDraft } from "./drafts";

describe("card drafts (P2-FIX-31)", () => {
  it("keeps a text per card and field and gives it back", () => {
    const session = {};
    setDraft(session, "cardA", "description", "half a sentence");
    setDraft(session, "cardA", "comment-add", "a comment");
    setDraft(session, "cardB", "description", "another card");
    expect(getDraft(session, "cardA", "description")).toBe("half a sentence");
    expect(getDraft(session, "cardA", "comment-add")).toBe("a comment");
    expect(getDraft(session, "cardB", "description")).toBe("another card");
    expect(getDraft(session, "cardB", "comment-add")).toBeUndefined();
  });

  it("text equal to the saved text is no draft, and neither is a field without text", () => {
    const session = {};
    setDraft(session, "cardA", "title", "Fix login", "Fix login");
    expect(getDraft(session, "cardA", "title")).toBeUndefined();
    setDraft(session, "cardA", "title", "Fix the login", "Fix login");
    expect(getDraft(session, "cardA", "title")).toBe("Fix the login");
    // Typing back to the saved text, or emptying the field, drops the draft again.
    setDraft(session, "cardA", "title", "Fix login", "Fix login");
    expect(getDraft(session, "cardA", "title")).toBeUndefined();
    setDraft(session, "cardA", "description", "text", "saved");
    setDraft(session, "cardA", "description", "  \n ", "saved");
    expect(getDraft(session, "cardA", "description")).toBeUndefined();
  });

  it("clearDraft forgets one field; clearCardDrafts every field of one card", () => {
    const session = {};
    setDraft(session, "cardA", "description", "one");
    setDraft(session, "cardA", "link-url", "https://example.com");
    setDraft(session, "cardB", "description", "two");
    clearDraft(session, "cardA", "description");
    expect(getDraft(session, "cardA", "description")).toBeUndefined();
    expect(getDraft(session, "cardA", "link-url")).toBe("https://example.com");
    clearCardDrafts(session, "cardA");
    expect(getDraft(session, "cardA", "link-url")).toBeUndefined();
    expect(getDraft(session, "cardB", "description")).toBe("two");
    clearDraft({}, "cardA", "description"); // a session without drafts: nothing happens
    clearCardDrafts({}, "cardA");
  });

  it("the drafts of one room's session are not seen from another session", () => {
    const first = {};
    const second = {};
    setDraft(first, "cardA", "description", "private");
    expect(getDraft(second, "cardA", "description")).toBeUndefined();
    expect(draftFields(second, "cardA", "")).toEqual([]);
  });

  it("draftFields lists the fields of a card under a prefix, in the order they were typed", () => {
    const session = {};
    setDraft(session, "cardA", "checklist-edit:item2", "b");
    setDraft(session, "cardA", "comment-edit:c1", "x");
    setDraft(session, "cardA", "checklist-edit:item1", "a");
    setDraft(session, "cardB", "checklist-edit:item9", "z");
    expect(draftFields(session, "cardA", "checklist-edit:")).toEqual(["checklist-edit:item2", "checklist-edit:item1"]);
    expect(draftFields(session, "cardA", "comment-edit:")).toEqual(["comment-edit:c1"]);
  });

  it("never writes a draft to the browser's storage or a cookie (rule 10)", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const session = {};
    setDraft(session, "cardA", "description", "secret words");
    setDraft(session, "cardA", "comment-add", "more secret words");
    clearDraft(session, "cardA", "comment-add");
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
    setItem.mockRestore();
  });

  it("renderDraftNote says where the text comes from and Discard calls back; it is no live region", () => {
    const onDiscard = vi.fn();
    const note = renderDraftNote("description", onDiscard);
    expect(note.textContent).toContain("Your unsaved text is back.");
    expect(note.getAttribute("role")).toBeNull();
    expect(note.getAttribute("aria-live")).toBeNull();
    const button = note.querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Discard");
    expect(button.getAttribute("data-focus-key")).toBe("draft:discard:description");
    // The press keeps the focus in the field (a title saves on blur).
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    button.click();
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});
