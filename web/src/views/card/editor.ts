// The text editors of the open card: its title, its description, a checklist item and a comment. They
// share one set of rules. What is typed is kept as a draft of the card (drafts.ts) until it is saved
// or dropped. A text that someone else changed meanwhile is shown and never replaced without a question
// (overwrite.ts). A refused save gives the editor back with the typed text (P2-FIX-04a). The focus
// goes back to the control that opened the editor (P2-FIX-31).
import { getOwn } from "../../model/records";
import type { Card } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { h, textButton } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { onEnter, onEscape } from "../../ui/keys";
import type { TextCheck } from "../../ui/text";
import type { CardSectionContext } from "./context";
import { clearDraft, draftFields, getDraft, getDraftBase, renderDraftNote, setDraft } from "./drafts";
import { askOverwrite, followStored, missesDraft, renderChangedNote, wouldOverwrite } from "./overwrite";
import type { TextEdit } from "./overwrite";
import { focusAfterRender, isShownCard, onPanelClose, rerenderPanel } from "./panel-host";

// CardEdit is an open editor. field names its draft. message is its error, which stays through a
// re-render (P2-FIX-21). restored is true while it shows a draft from an earlier visit; it then carries
// the note that says so.
export type CardEdit = TextEdit & { field: string; message: string; restored: boolean };

// openEdit is the editor of a field with its draft, or with the stored text.
export function openEdit(session: RoomSession, cardId: string, field: string, stored: string): CardEdit {
  const draft = getDraft(session, cardId, field);
  const base = getDraftBase(session, cardId, field) ?? stored;
  return { field, value: draft ?? base, base, told: null, message: "", restored: draft !== undefined };
}

export interface TextEditorOpts {
  session: RoomSession;
  cardId: string;
  what: string; // the word for the text in a note: "title", "comment"
  shown: string; // the stored text in this render
  // The stored text when a handler runs: the panel can be older while a rebuild waits.
  stored: () => string;
  check: (value: string) => TextCheck;
  keepFocus?: boolean; // a refused text puts the focus into the field
  openers: string[]; // the focus keys of the control that opened it
  isOpen: () => boolean; // it is still the open editor
  put: (next: CardEdit | null, focus?: boolean) => void; // the open editor from now on, with the focus or not
  render: () => void;
  save: (value: string, giveBack: () => void) => void; // giveBack opens the editor again after a refusal
}

export interface TextEditor {
  error: HTMLElement;
  note: HTMLElement | null; // the text changed meanwhile, or a draft is back
  // byKey is for a field that also saves when it is left: true when Enter saved it, false when the person
  // went somewhere else, where nothing asks them or moves the focus.
  commit: (byKey?: boolean) => void;
  leave: (discard: boolean) => void; // Cancel drops the typed text, Escape keeps it as a draft
}

// textEditor makes input the field of edit.
export function textEditor(edit: CardEdit, input: HTMLInputElement | HTMLTextAreaElement, o: TextEditorOpts): TextEditor {
  const { session, cardId, what, put, render } = o;
  const { field } = edit;
  const changed = followStored(edit, o.shown, what);
  // A field does not give every text back as it was stored: a textarea makes "\n" of "\r\n", an input
  // drops the line ends. So typed compares with what the field makes of the stored text, or a text that
  // nobody changed would be sent and named in the history.
  input.value = edit.base;
  const untouched = input.value;
  input.value = edit.value;
  const typed = (): string => (input.value === untouched ? edit.base : input.value);
  const keepDraft = (): void => {
    edit.value = typed();
    setDraft(session, cardId, field, edit.value, edit.base);
  };
  const error = fieldError(edit, input);
  input.addEventListener("input", keepDraft);
  const takeStored = (): void => {
    clearDraft(session, cardId, field);
    put(openEdit(session, cardId, field, o.stored()), true);
    render();
  };
  const commit = (byKey?: boolean): void => {
    edit.value = typed();
    const c: TextCheck = edit.value === edit.base ? { ok: true, value: edit.base } : o.check(edit.value);
    if (!c.ok) {
      error.show(c.message);
      if (o.keepFocus) input.focus();
      return;
    }
    const stored = o.stored();
    if (wouldOverwrite(c.value, edit.base, stored)) {
      // A field that was left saves nothing then: the editor stays with the note.
      if (byKey !== undefined) render();
      if (byKey === false) return;
      void askOverwrite(edit, stored, what).then((ok) => {
        if (ok && o.isOpen()) commit(byKey);
      });
      return;
    }
    const again: CardEdit = { ...edit, message: "", restored: false };
    put(null);
    clearDraft(session, cardId, field);
    if (byKey !== false) focusAfterRender(...o.openers);
    if (c.value === stored || c.value === edit.base) {
      render(); // unchanged: nothing is sent
      return;
    }
    o.save(c.value, () => {
      setDraft(session, cardId, field, again.value, again.base);
      if (isShownCard(cardId)) put(again, true);
    });
  };
  return {
    error: error.el,
    note: changed ? renderChangedNote(field, what, o.shown, takeStored) : edit.restored ? renderDraftNote(field, takeStored) : null,
    commit,
    leave: (discard) => {
      if (discard) clearDraft(session, cardId, field);
      else keepDraft();
      put(null);
      focusAfterRender(...o.openers);
      render();
    },
  };
}

export interface EntryEditorOpts {
  name: string; // the start of its class names and of its drafts
  what: string;
  label: string;
  rows?: number;
  key: string; // the start of the focus keys of its fields
  actions: string; // the class of the row with Save and Cancel
  opener: (id: string) => string;
  entries: (card: Card) => { id: string; text: string }[];
  save: (ctx: CardSectionContext, id: string, text: string, giveBack: () => void) => void;
  check: (value: string) => TextCheck;
  saves: (ev: KeyboardEvent) => boolean; // the Enter that saves
}

export interface EntryEditor {
  start(ctx: CardSectionContext): void;
  isOpen(id?: string): boolean;
  open(ctx: CardSectionContext, id: string): void; // nothing happens when the entry is gone by now
  // fill puts the editor of an entry into its list item.
  fill(li: HTMLElement, ctx: CardSectionContext, id: string): void;
}

// entryEditor is the editor of a section whose entries have a text each. There is at most one panel
// (card-panel.ts), so one editor is open at most, and it is kept here. The typed text outlives the panel as
// a draft.
export function entryEditor(o: EntryEditorOpts): EntryEditor {
  const prefix = `${o.name}-edit:`;
  let edit: CardEdit | null = null;
  // Set when the editor opens (or opens again after a refusal): only that render moves the focus in, so
  // a remote change never pulls it back while the person edits another field (P2-REVIEW).
  let focusEdit = false;
  const put = (next: CardEdit | null, focus = false): void => {
    edit = next;
    focusEdit = focus;
  };
  let started = false;
  onPanelClose(() => {
    put(null);
    started = false;
  });
  const textOf = (card: Card | undefined, id: string): string | undefined =>
    card && o.entries(card).find((entry) => entry.id === id)?.text;
  const storedNow = (ctx: CardSectionContext, id: string): string | undefined => textOf(getOwn(ctx.session.state.cards, ctx.cardId), id);
  return {
    // start belongs to the first render of a card: an entry that still holds unsaved text opens in its editor
    // again (the first one; the others give their text back when "Edit" is chosen). The text of an
    // entry that is gone is for the board to give back (views/unsaved-text.ts).
    start: (ctx) => {
      if (started) return;
      started = true;
      for (const field of ctx.editable ? draftFields(ctx.session, ctx.cardId, prefix) : []) {
        const text = textOf(ctx.card, field.slice(prefix.length));
        if (text !== undefined) edit ??= openEdit(ctx.session, ctx.cardId, field, text);
      }
    },
    isOpen: (id) => edit !== null && (id === undefined || edit.field === prefix + id),
    open: (ctx, id) => {
      const stored = storedNow(ctx, id);
      if (stored === undefined) return;
      put(openEdit(ctx.session, ctx.cardId, prefix + id, stored), true);
      rerenderPanel();
    },
    fill: (li, ctx, id) => {
      const { session, cardId, card } = ctx;
      const field = prefix + id;
      const shown = textOf(card, id) ?? "";
      // A refused text came back into the field of this open editor.
      if (edit === null || missesDraft(edit, getDraft(session, cardId, field))) edit = openEdit(session, cardId, field, shown);
      const mine = edit;
      const input = h("textarea", { class: `${o.name}-edit-input`, rows: o.rows, "aria-label": o.label, "data-focus-key": o.key + id });
      const { error, note, commit, leave } = textEditor(mine, input, {
        session, cardId, what: o.what, shown, stored: () => storedNow(ctx, id) ?? shown, check: o.check, keepFocus: true, openers: [o.opener(id)],
        isOpen: () => edit === mine, put, render: rerenderPanel,
        save: (text, giveBack) => o.save(ctx, id, text, giveBack),
      });
      onEnter(input, () => commit(), o.saves);
      // Escape anywhere in the editor (the text box, Save, Cancel) only leaves the editor.
      onEscape(li, () => leave(false));
      li.append(input, error);
      if (note) li.append(note);
      li.append(
        h(
          "div",
          o.actions,
          textButton("Save", `${o.name}-edit-save compact-button`, () => commit()),
          textButton("Cancel", `${o.name}-edit-cancel secondary-button compact-button`, () => leave(true)),
        ),
      );
      if (!focusEdit) return;
      focusEdit = false;
      queueMicrotask(() => input.focus());
    },
  };
}
