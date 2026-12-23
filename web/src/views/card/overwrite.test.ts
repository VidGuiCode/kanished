import { afterEach, describe, expect, it, vi } from "vitest";
import { askOverwrite, followStored, inEditorNote, missesDraft, renderChangedNote, wouldOverwrite } from "./overwrite";
import type { TextEdit } from "./overwrite";
import * as announcer from "../../ui/announce";

const edit = (over: Partial<TextEdit> = {}): TextEdit => ({ value: "old", base: "old", told: null, ...over });

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("a text that changed while it was being edited", () => {
  it("only a typed text over an older one would overwrite", () => {
    expect(wouldOverwrite("mine", "old", "theirs")).toBe(true);
    expect(wouldOverwrite("mine", "old", "old")).toBe(false); // nobody else changed it
    expect(wouldOverwrite("old", "old", "theirs")).toBe(false); // nothing typed
    expect(wouldOverwrite("same", "old", "same")).toBe(false); // both wrote the same
  });

  it("an untouched editor takes the new text over; a typed one keeps its own and says so once", () => {
    const said = vi.spyOn(announcer, "announce");
    const untouched = edit();
    expect(followStored(untouched, "theirs", "title")).toBe(false);
    expect(untouched).toMatchObject({ value: "theirs", base: "theirs" });
    expect(said).not.toHaveBeenCalled();

    const typed = edit({ value: "mine" });
    expect(followStored(typed, "theirs", "title")).toBe(true);
    expect(followStored(typed, "theirs", "title")).toBe(true);
    expect(typed).toMatchObject({ value: "mine", base: "old" });
    expect(said).toHaveBeenCalledTimes(1);
    expect(followStored(typed, "theirs again", "title")).toBe(true);
    expect(said).toHaveBeenCalledTimes(2);
  });

  it("an open editor misses a refused text that came back as the draft of its field", () => {
    expect(missesDraft(edit(), "refused")).toBe(true);
    expect(missesDraft(edit(), undefined)).toBe(false);
    expect(missesDraft(edit({ value: "" }), "refused")).toBe(true); // emptied: an empty field is no draft
    expect(missesDraft(edit({ value: "mine" }), "mine")).toBe(false); // the draft is its own text
    // The render that waited for the end of a press: the editor still shows the refused text as the
    // stored one, and followStored would replace it.
    expect(missesDraft(edit({ value: "refused", base: "refused" }), "refused")).toBe(true);
  });

  it("a field that saves on blur saves nothing when the focus goes into a dialog", () => {
    const dialog = document.createElement("div");
    dialog.className = "dialog";
    const stay = document.createElement("button");
    dialog.append(stay);
    expect(inEditorNote(stay)).toBe(true);
    expect(inEditorNote(document.createElement("button"))).toBe(false);
    expect(inEditorNote(null)).toBe(false);
  });

  it("the note shows the other text as text, and its button does not take the focus on a press", () => {
    const take = vi.fn();
    const note = renderChangedNote("title", "title", "<b>theirs</b>", take);
    document.body.append(note);
    expect(note.querySelector("b")).toBeNull();
    expect(note.querySelector(".changed-note-text")?.textContent).toBe("<b>theirs</b>");
    const button = note.querySelector("button")!;
    expect(button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
    expect(inEditorNote(button)).toBe(true);
    expect(inEditorNote(document.body)).toBe(false);
    button.click();
    expect(take).toHaveBeenCalledTimes(1);
    expect(renderChangedNote("d", "description", "", take).textContent).toContain("It is empty now.");
  });

  it("after a yes the editor counts as started from the new text; a no changes nothing", async () => {
    const e = edit({ value: "mine" });
    const no = askOverwrite(e, "theirs", "title");
    document.querySelector<HTMLElement>(".dialog-cancel")!.click();
    expect(await no).toBe(false);
    expect(e.base).toBe("old");
    const yes = askOverwrite(e, "theirs", "title");
    document.querySelector<HTMLElement>(".dialog-confirm")!.click();
    expect(await yes).toBe(true);
    expect(wouldOverwrite(e.value, e.base, "theirs")).toBe(false);
  });
});
