// The checklist section of the card panel (P2-06, FR-CARD-02/FR-CARD-13): add, tick, edit, reorder
// and delete items, each rendered as inline Markdown. An item shows its tick box, its text and one
// button; Edit, Move up, Move down and Delete are in that button's menu (P2-FIX-40). Read-only
// sessions (view links) see the items with disabled checkboxes and no controls; while offline the
// section is read-only too.
import { renderInline } from "../../markdown/render";
import { afterForIndex } from "../../model/order";
import { checklistProgress } from "../../model/derived";
import { codePoints, trimAscii } from "../../model/validate";
import { T_CHECKLIST_ADDED, T_CHECKLIST_DELETED, T_CHECKLIST_MOVED, T_CHECKLIST_UPDATED } from "../../model/types";
import type { ChecklistItem } from "../../model/types";
import { newId } from "../../crypto/secrets";
import { announceAlert } from "../../ui/announce";
import { h } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import type { FieldErrorSlot } from "../../ui/field-error";
import { focusKeySelector } from "../../ui/focus-keep";
import { openMenu } from "../../ui/menu";
import { getOwn } from "../../model/records";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { focusAfterRender, onPanelClose, rerenderPanel } from "./panel-host";
import { clearDraft, draftFields, getDraft, getDraftBase, renderDraftNote, setDraft } from "./drafts";
import { askOverwrite, followStored, missesDraft, renderChangedNote, wouldOverwrite } from "./overwrite";
import type { TextEdit } from "./overwrite";

const MAX_TEXT = 500; // code points (PROTOCOL.md §4.3)

// The panel is the only place a checklist is edited and there is at most one panel (card-panel.ts),
// so the section keeps its open edit and the last refusal message here. Both are reset when
// another card's section renders. The typed text itself (the add field, an item being edited) is
// a draft of the card in card/drafts.ts and outlives the panel (P2-FIX-31).
// The editor's error message lives in the edit too (P2-FIX-21), so a re-render keeps it; `restored`
// is true while the editor shows a draft from an earlier visit.
type ItemEdit = TextEdit & { itemId: string; message: string; restored: boolean };
let edit: ItemEdit | null = null;
// Set when the editor opens (or re-opens after a refusal): only that render moves the focus in,
// so a remote change never pulls it back while the user edits another field (P2-REVIEW).
let focusEdit = false;
let sectionError: string | null = null;
// The message under the add field; it leaves when the person types in it again.
const addError: FieldErrorSlot = { message: "" };
let stateCardId = "";

const ADD_FIELD = "checklist-add";
const EDIT_FIELD = "checklist-edit:";
// openEdit is the editor of an item with its draft, or with the stored text.
function openEdit(ctx: CardSectionContext, itemId: string, text: string): ItemEdit {
  const field = `${EDIT_FIELD}${itemId}`;
  const draft = getDraft(ctx.session, ctx.cardId, field);
  const base = getDraftBase(ctx.session, ctx.cardId, field) ?? text;
  return { itemId, value: draft ?? base, base, told: null, message: "", restored: draft !== undefined };
}

const menuButtonKey = (itemId: string): string => `checklist:menu:${itemId}`;

// Closing the panel closes the open edit (P2-FIX-04a: the panel host resets it). The text typed
// into it stays as a draft, and the next panel of this card opens the editor again.
onPanelClose(() => {
  edit = null;
  focusEdit = false;
  sectionError = null;
  addError.message = "";
  stateCardId = "";
});

// renderChecklistSection renders the checklist of the card in ctx.
export function renderChecklistSection(ctx: CardSectionContext): HTMLElement {
  const items = ctx.card.checklist;
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    edit = null;
    sectionError = null;
    addError.message = "";
    // The first render of a card: an item that still holds unsaved text opens in its editor again
    // (the first one; the others give their text back when "Edit" is chosen). The draft of an
    // item that is gone has no field to come back to.
    for (const field of draftFields(ctx.session, ctx.cardId, EDIT_FIELD)) {
      const itemId = field.slice(EDIT_FIELD.length);
      const item = items.find((it) => it.itemId === itemId);
      if (item === undefined) clearDraft(ctx.session, ctx.cardId, field);
      else if (edit === null && ctx.editable) edit = openEdit(ctx, itemId, item.text);
    }
  }
  const body: Node[] = [];

  if (items.length > 0) {
    const p = checklistProgress(ctx.card);
    body.push(
      h(
        "p",
        { class: "checklist-progress" },
        `${p.done} of ${p.total} done`,
        h("progress", { class: "checklist-bar", max: String(p.total), value: String(p.done), "aria-label": "Checklist progress" }),
      ),
    );
  }

  const list = h("ul", { class: "checklist-items" });
  items.forEach((item, i) => list.append(renderItem(ctx, item, i, items)));
  body.push(list);

  if (items.length === 0 && edit === null) {
    body.push(h("p", { class: "hint" }, "No items yet."));
  }

  // Add field (editable sessions only).
  if (ctx.editable) {
    const input = h("input", {
      type: "text",
      class: "checklist-add-input",
      "aria-label": "Add a checklist item",
      placeholder: "Add an item",
      "data-focus-key": "checklist:add",
    });
    input.value = getDraft(ctx.session, ctx.cardId, ADD_FIELD) ?? "";
    input.addEventListener("input", () => {
      setDraft(ctx.session, ctx.cardId, ADD_FIELD, input.value);
    });
    const row = h("div", { class: "checklist-add-row" });
    const err = fieldError(addError, input);
    const add = h("button", { type: "button", class: "checklist-add-button" }, "Add");
    const submitAdd = () => {
      if (add.disabled) return;
      const text = trimAscii(input.value);
      if (text === "") return;
      if (codePoints(text) > MAX_TEXT) {
        err.show("Use at most 500 characters.");
        row.after(err.el);
        input.focus();
        // The line can be under the panel's sticky footer when the field is just above it.
        if (typeof err.el.scrollIntoView === "function") err.el.scrollIntoView({ block: "nearest" });
        return;
      }
      const after = items.length > 0 ? (items[items.length - 1]?.itemId ?? null) : null;
      const raw = input.value;
      add.disabled = true;
      input.value = "";
      clearDraft(ctx.session, ctx.cardId, ADD_FIELD);
      void send(ctx, T_CHECKLIST_ADDED, { cardId: ctx.cardId, itemId: newId(8), text, after }, () => {
        // A refused save gives the draft back to the field (P2-FIX-04a).
        if (getDraft(ctx.session, ctx.cardId, ADD_FIELD) === undefined) setDraft(ctx.session, ctx.cardId, ADD_FIELD, raw);
      }).then((ok) => {
        add.disabled = false;
        if (!ok) return;
        const again = sectionRoot()?.querySelector<HTMLInputElement>(".checklist-add-input");
        again?.focus(); // keeps focus on the add field
      });
    };
    add.addEventListener("click", submitAdd);
    input.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Enter") {
        ke.preventDefault();
        submitAdd();
      }
    });
    row.append(input, add);
    body.push(row);
    if (addError.message !== "") body.push(err.el); // the line is on the page only while it says something
  }

  const section = renderSection("Checklist", ...body);
  if (sectionError !== null) {
    section.append(h("p", { class: "field-error" }, sectionError));
  }
  return section;
}

// renderItem renders one checklist item: checkbox, inline-Markdown text, and when editable one
// button that opens the item's menu (or the edit textarea while being edited), P2-FIX-40.
function renderItem(ctx: CardSectionContext, item: ChecklistItem, index: number, items: ChecklistItem[]): HTMLElement {
  const li = h("li", { class: "checklist-item", "data-item-id": item.itemId });

  // The stored text when a handler runs: the panel can be older while a rebuild waits.
  const storedNow = (): string =>
    getOwn(ctx.session.state.cards, ctx.cardId)?.checklist.find((it) => it.itemId === item.itemId)?.text ?? item.text;

  if (edit?.itemId === item.itemId && ctx.editable) {
    // A refused text came back into the field of this open editor.
    if (missesDraft(edit, getDraft(ctx.session, ctx.cardId, `${EDIT_FIELD}${item.itemId}`))) edit = openEdit(ctx, item.itemId, item.text);
    const mine = edit;
    const changed = followStored(mine, item.text, "item");
    const ta = h("textarea", {
      class: "checklist-edit-input",
      "aria-label": "Edit checklist item",
      "data-focus-key": `checklist:edit:${item.itemId}`,
    });
    const field = `${EDIT_FIELD}${item.itemId}`;
    ta.value = edit.value;
    ta.addEventListener("input", () => {
      mine.value = ta.value;
      setDraft(ctx.session, ctx.cardId, field, ta.value, mine.base);
    });
    const err = fieldError(edit, ta);
    const save = h("button", { type: "button", class: "checklist-edit-save compact-button" }, "Save");
    const cancel = h("button", { type: "button", class: "checklist-edit-cancel secondary-button compact-button" }, "Cancel");
    const commit = () => {
      const value = trimAscii(mine.value);
      if (value === "") {
        err.show("Enter some text.");
        ta.focus();
        return;
      }
      if (codePoints(value) > MAX_TEXT) {
        err.show("Use at most 500 characters.");
        ta.focus();
        return;
      }
      const stored = storedNow();
      if (wouldOverwrite(value, mine.base, stored)) {
        void askOverwrite(mine, stored, "item").then((ok) => {
          if (ok && edit === mine) commit();
        });
        return;
      }
      clearDraft(ctx.session, ctx.cardId, field);
      // The focus goes back to the item's menu button once the editor is gone (P2-FIX-31,
      // P2-FIX-40: "Edit" is an entry of that button's menu).
      focusAfterRender(menuButtonKey(item.itemId));
      if (value === stored || value === mine.base) {
        edit = null; // unchanged → nothing sent
        rerenderPanel();
        return;
      }
      const draft: ItemEdit = { ...mine, message: "", restored: false };
      edit = null;
      void send(ctx, T_CHECKLIST_UPDATED, { cardId: ctx.cardId, itemId: item.itemId, text: value }, () => {
        // A refused save gives the editor back with the typed text (P2-FIX-04a), and the focus,
        // since the Save button that had it is gone.
        setDraft(ctx.session, ctx.cardId, field, draft.value, draft.base);
        edit = draft;
        focusEdit = true;
      });
    };
    // leave closes the editor. Cancel drops the typed text; Escape keeps it as a draft, as in
    // every editor of the panel (P2-FIX-31).
    const leave = (discard: boolean) => {
      if (discard) clearDraft(ctx.session, ctx.cardId, field);
      else setDraft(ctx.session, ctx.cardId, field, ta.value, mine.base);
      edit = null;
      focusAfterRender(menuButtonKey(item.itemId));
      rerenderPanel();
    };
    save.addEventListener("click", commit);
    cancel.addEventListener("click", () => leave(true));
    ta.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Enter" && !ke.shiftKey) {
        ke.preventDefault(); // Enter saves, Shift+Enter inserts a newline
        commit();
      }
    });
    // Escape anywhere in the editor (the text box, Save, Cancel) only leaves the editor.
    li.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key !== "Escape" || ke.defaultPrevented) return;
      ke.preventDefault();
      leave(false);
    });
    // The editor stacks: the text box over the whole width, the error and Save / Cancel below it
    // (P2-FIX-24).
    li.classList.add("is-editing");
    li.append(ta, err.el);
    const takeStored = (): void => {
      clearDraft(ctx.session, ctx.cardId, field);
      edit = openEdit(ctx, item.itemId, storedNow());
      focusEdit = true;
      rerenderPanel();
    };
    if (changed) li.append(renderChangedNote(field, "item", item.text, takeStored));
    else if (mine.restored) li.append(renderDraftNote(field, takeStored));
    li.append(h("div", { class: "checklist-item-actions" }, save, cancel));
    if (focusEdit) {
      focusEdit = false;
      queueMicrotask(() => ta.focus());
    }
    return li;
  }

  const label80 = [...item.text].slice(0, 80).join("");
  const checkbox = h("input", {
    type: "checkbox",
    class: "checklist-toggle",
    "aria-label": label80,
    "data-focus-key": `checklist:item:${item.itemId}`,
  });
  (checkbox as HTMLInputElement).checked = item.done;
  if (!ctx.editable) {
    (checkbox as HTMLInputElement).disabled = true; // view link or offline: visible but read-only
  } else {
    checkbox.addEventListener("change", () => {
      void send(ctx, T_CHECKLIST_UPDATED, { cardId: ctx.cardId, itemId: item.itemId, done: (checkbox as HTMLInputElement).checked });
    });
  }
  // The box itself is its tap area: on a phone the stylesheet draws it inside 44 px (P2-FIX-33,
  // PRD §7). No label goes around it: Chrome on Android gives a tap on such a label to the nearest
  // control, which can be the wrong one.
  li.append(checkbox);

  // The Markdown text sits OUTSIDE any label, so clicking a link does not toggle the checkbox.
  const text = h("span", { class: "checklist-text" });
  text.append(renderInline(item.text));
  li.append(text);

  if (ctx.editable) {
    // One button opens the item's menu (P2-FIX-40): Edit, Move up, Move down and Delete. Move up
    // is disabled on the first item and Move down on the last, so an entry of the menu never
    // changes its place. The button is always there and is a normal tab stop.
    const more = h(
      "button",
      {
        type: "button",
        class: "checklist-item-menu icon-button",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-label": `Actions for: ${label80}`,
        "data-focus-key": menuButtonKey(item.itemId),
      },
      "⋯",
    );
    // The panel can be built again while the menu is open (another person's change), so an entry
    // reads the list as it is when it is pressed. An item that is gone by then does nothing.
    const place = (): { ids: string[]; index: number } | null => {
      const ids = (getOwn(ctx.session.state.cards, ctx.cardId)?.checklist ?? []).map((it) => it.itemId);
      const at = ids.indexOf(item.itemId);
      return at < 0 ? null : { ids, index: at };
    };
    const startEdit = (): void => {
      if (place() === null) return;
      edit = openEdit(ctx, item.itemId, storedNow());
      focusEdit = true;
      rerenderPanel();
    };
    const move = (by: -1 | 1): void => {
      const now = place();
      if (now === null) return;
      const to = now.index + by;
      if (to < 0 || to >= now.ids.length) return;
      // The menu gave the focus back to its button; the item moves and its button keeps it.
      void send(ctx, T_CHECKLIST_MOVED, { cardId: ctx.cardId, itemId: item.itemId, after: afterForIndex(now.ids, item.itemId, to) }).then(() =>
        focusMenuButton(item.itemId),
      );
    };
    const remove = (): void => {
      const now = place();
      if (now === null) return;
      const next = now.ids[now.index + 1];
      void send(ctx, T_CHECKLIST_DELETED, { cardId: ctx.cardId, itemId: item.itemId }).then((ok) => {
        if (!ok) return;
        // The item and its button are gone: the focus goes to the next item's tick box, else to
        // the add field.
        const root = sectionRoot();
        if (root === null) return;
        const target = next !== undefined ? root.querySelector<HTMLElement>(focusKeySelector(`checklist:item:${next}`)) : null;
        (target ?? root.querySelector<HTMLElement>(".checklist-add-input"))?.focus();
      });
    };
    more.addEventListener("click", () => {
      openMenu(
        more,
        [
          { label: "Edit", icon: "pencil", className: "checklist-menu-edit", onSelect: startEdit },
          { label: "Move up", icon: "up", className: "checklist-menu-up", disabled: index === 0, onSelect: () => move(-1) },
          { label: "Move down", icon: "down", className: "checklist-menu-down", disabled: index === items.length - 1, onSelect: () => move(1) },
          { label: "Delete", icon: "trash", className: "checklist-menu-delete", danger: true, separator: true, onSelect: remove },
        ],
        // The menu lies on the drawer's glass: it is a solid surface, not glass on glass.
        { label: `Actions for: ${label80}`, className: "menu-solid checklist-menu", align: "end" },
      );
    });
    li.append(more);
  }
  return li;
}

// send posts one checklist event and keeps a refusal message for the section's error line. onRefused
// runs first on a local refusal, so the section can put the draft back before the re-render.
async function send(
  ctx: CardSectionContext,
  type: string,
  data: Record<string, unknown>,
  onRefused?: () => void,
): Promise<boolean> {
  sectionError = null;
  const res = await ctx.session.send(type, data);
  if (!res.ok) {
    onRefused?.();
    sectionError = res.message;
    announceAlert(res.message); // spoken once here; the line itself is plain text (P2-FIX-27)
    rerenderPanel();
    return false;
  }
  return true;
}

// sectionRoot returns the checklist section currently in the DOM, if any.
function sectionRoot(): HTMLElement | null {
  return document.querySelector('.card-panel section[aria-labelledby="card-section-checklist"]');
}

// focusMenuButton gives the focus to the menu button of an item, in the section as it is now.
function focusMenuButton(itemId: string): void {
  sectionRoot()?.querySelector<HTMLElement>(focusKeySelector(menuButtonKey(itemId)))?.focus();
}
