// A text that someone else changed while it is open in an editor (card title, description, comment,
// checklist item, column name). The room keeps the last text it gets and no older one, so an editor
// must never replace a change nobody told the person about:
// - an editor in which nothing was typed follows the stored text and sends nothing when it closes;
// - an editor with typed text shows the stored text under the field, and saving asks first.
import { announce } from "../../ui/announce";
import { confirmDialog } from "../../ui/dialog";
import { h } from "../../ui/dom";

// TextEdit is the open editor of one stored text.
export interface TextEdit {
  value: string; // the text in the field
  base: string; // the stored text the editor started from
  told: string | null; // the stored text the person was told about
}

// wouldOverwrite reports whether saving value replaces a text the editor did not start from.
export function wouldOverwrite(value: string, base: string, stored: string): boolean {
  return stored !== base && value !== base && value !== stored;
}

// followStored is called by every render of an open editor with the text the room holds now. An
// untouched editor takes it over. It returns true when the person typed over an older text, and
// says so once for a screen reader; the view then shows renderChangedNote. what names the text
// ("title", "description", …).
export function followStored(edit: TextEdit, stored: string, what: string): boolean {
  if (edit.value === edit.base && stored !== edit.base) {
    edit.value = stored;
    edit.base = stored;
  }
  if (!wouldOverwrite(edit.value, edit.base, stored)) return false;
  if (edit.told !== stored) {
    edit.told = stored;
    announce(changedText(what));
  }
  return true;
}

// missesDraft reports whether an open editor does not show the unsaved text its field holds. What is
// typed is always kept as the draft, so another text there is a refused one that came back while the
// editor was open with nothing typed in it (views/unsaved-text.ts). Every render of an open editor
// asks before followStored and then opens the editor again, with that text.
export function missesDraft(edit: TextEdit, draft: string | undefined): boolean {
  return draft !== undefined && (edit.value === edit.base || edit.value !== draft);
}

function changedText(what: string): string {
  return `This ${what} changed while you were editing.`;
}

// renderChangedNote is the note under such an editor: the text the room holds now and the button
// that takes it over. It is plain text, because a rebuild builds it again. field keeps the
// button's focus apart from the ones of other editors.
export function renderChangedNote(field: string, what: string, stored: string, onTake: () => void): HTMLElement {
  const take = h(
    "button",
    { type: "button", class: "changed-note-take secondary-button compact-button", "data-focus-key": `changed:take:${field}` },
    `Use this ${what}`,
  );
  // As in the draft note: a press must not take the focus out of a field that saves on blur.
  take.addEventListener("mousedown", (ev) => ev.preventDefault());
  take.addEventListener("click", onTake);
  return h(
    "div",
    { class: "changed-note" },
    h("span", {}, `${changedText(what)} ${stored.trim() === "" ? "It is empty now." : "It is now:"}`),
    stored.trim() === "" ? null : h("div", { class: "changed-note-text" }, stored),
    take,
  );
}

// inEditorNote reports whether the focus goes to a button of the editor's own notes or into a dialog:
// a field that saves on blur must not save then. A dialog is a question, and "Leave this room?" says
// that the typed text is lost; the focus comes back to the field when the dialog closes.
export function inEditorNote(to: EventTarget | null): boolean {
  return to instanceof Element && to.closest(".draft-note, .changed-note, .dialog") !== null;
}

// askOverwrite asks before edit replaces stored. After a yes the editor counts as started from
// stored, so the caller saves again and is asked again only when the text changed once more.
export async function askOverwrite(edit: TextEdit, stored: string, what: string): Promise<boolean> {
  const ok = await confirmDialog({
    title: `Replace the changed ${what}?`,
    message: `${changedText(what)} Your text would replace the new one for everyone.`,
    confirmLabel: "Replace",
    danger: true,
  });
  if (ok) edit.base = stored;
  return ok;
}
