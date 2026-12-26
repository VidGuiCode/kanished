// The checklist section of the card panel (P2-06, FR-CARD-02/FR-CARD-13): add, tick, edit, reorder
// and delete items, each rendered as inline Markdown. An item shows its tick box, its text and one
// button; Edit, Move up, Move down and Delete are in that button's menu (P2-FIX-40). Read-only
// sessions (view links) see the items with disabled checkboxes and no controls; while offline the
// section is read-only too.
import { renderInline } from "../../markdown/render";
import { afterForIndex } from "../../model/order";
import { checklistProgress } from "../../model/derived";
import { trimAscii } from "../../model/validate";
import { T_CHECKLIST_ADDED, T_CHECKLIST_DELETED, T_CHECKLIST_MOVED, T_CHECKLIST_UPDATED } from "../../model/types";
import type { ChecklistItem } from "../../model/types";
import { newId } from "../../crypto/secrets";
import { h, textButton } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import { refocus } from "../../ui/focus-keep";
import { onEnter, withoutShift } from "../../ui/keys";
import { moreButton, openMenu } from "../../ui/menu";
import { checkText } from "../../ui/text";
import type { TextCheck } from "../../ui/text";
import { getOwn } from "../../model/records";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { draftField, sectionSender } from "./send";
import { entryEditor } from "./editor";

const MAX_TEXT = 500; // code points (PROTOCOL.md §4.3)

// The refusal messages and the typed text live in send.ts and drafts.ts.
const changes = sectionSender();

const checkItem = (value: string): TextCheck => checkText(value, MAX_TEXT, true, "Enter some text.", "Use at most 500 characters.");

const menuButtonKey = (itemId: string): string => `checklist:menu:${itemId}`;

// The focus goes back to the item's menu button once its editor is gone (P2-FIX-40: "Edit" is an
// entry of that button's menu). The editor stacks: the text box over the whole width, the error and
// Save / Cancel below it (P2-FIX-24).
const editor = entryEditor({
  name: "checklist",
  what: "item",
  label: "Edit checklist item",
  key: "checklist:edit:",
  actions: "checklist-item-actions",
  opener: menuButtonKey,
  entries: (card) => card.checklist.map((it) => ({ id: it.itemId, text: it.text })),
  save: (ctx, itemId, text, giveBack) => void changes.send(ctx, T_CHECKLIST_UPDATED, { itemId, text }, giveBack),
  check: checkItem,
  saves: withoutShift,
});

// renderChecklistSection renders the checklist of the card in ctx.
export function renderChecklistSection(ctx: CardSectionContext): HTMLElement {
  const items = ctx.card.checklist;
  editor.start(ctx);
  const body: Node[] = [];

  if (items.length > 0) {
    const p = checklistProgress(ctx.card);
    body.push(
      h(
        "p",
        "checklist-progress",
        `${p.done} of ${p.total} done`,
        h("progress", { class: "checklist-bar", max: String(p.total), value: String(p.done), "aria-label": "Checklist progress" }),
      ),
    );
  }

  const list = h("ul", "checklist-items");
  items.forEach((item, i) => list.append(renderItem(ctx, item, i, items)));
  body.push(list);

  if (items.length === 0 && !editor.isOpen()) {
    body.push(h("p", "hint", "No items yet."));
  }

  // Add field (editable sessions only).
  if (ctx.editable) {
    const input = draftField(ctx, "checklist-add", "input", {
      type: "text",
      class: "checklist-add-input",
      "aria-label": "Add a checklist item",
      placeholder: "Add an item",
      "data-focus-key": "checklist:add",
    });
    const err = fieldError(changes.form, input);
    const submit = (): void => {
      if (add.disabled || trimAscii(input.value) === "") return;
      const c = checkItem(input.value);
      if (!c.ok) {
        err.show(c.message);
        row.after(err.el);
        input.focus();
        // The line can be under the panel's sticky footer when the field is just above it.
        err.el.scrollIntoView?.({ block: "nearest" });
        return;
      }
      const after = items.at(-1)?.itemId ?? null;
      void changes.sendForm(ctx, add, { "checklist-add": input }, T_CHECKLIST_ADDED, { itemId: newId(8), text: c.value, after });
    };
    const add = textButton("Add", "checklist-add-button", submit);
    onEnter(input, submit);
    const row = h("div", "checklist-add-row", input, add);
    body.push(row);
    if (changes.form.message !== "") body.push(err.el); // the line is on the page only while it says something
  }

  return renderSection("Checklist", ...body, changes.errorLine());
}

// renderItem renders one checklist item: checkbox, inline-Markdown text, and when editable one
// button that opens the item's menu (or the edit textarea while being edited), P2-FIX-40.
function renderItem(ctx: CardSectionContext, item: ChecklistItem, index: number, items: ChecklistItem[]): HTMLElement {
  const li = h("li", { class: "checklist-item", "data-item-id": item.itemId });

  if (ctx.editable && editor.isOpen(item.itemId)) {
    li.classList.add("is-editing");
    editor.fill(li, ctx, item.itemId);
    return li;
  }

  const label80 = [...item.text].slice(0, 80).join("");
  const checkbox = h("input", {
    type: "checkbox",
    class: "checklist-toggle",
    "aria-label": label80,
    "data-focus-key": `checklist:item:${item.itemId}`,
  });
  checkbox.checked = item.done;
  if (!ctx.editable) {
    checkbox.disabled = true; // view link or offline: visible but read-only
  } else {
    checkbox.addEventListener("change", () => {
      void changes.send(ctx, T_CHECKLIST_UPDATED, { itemId: item.itemId, done: checkbox.checked });
    });
  }
  // The box itself is its tap area: on a phone the stylesheet draws it inside 44 px (P2-FIX-33,
  // PRD §7). No label goes around it: Chrome on Android gives a tap on such a label to the nearest
  // control, which can be the wrong one.
  li.append(checkbox);

  // The Markdown text sits OUTSIDE any label, so clicking a link does not toggle the checkbox.
  const text = h("span", "checklist-text");
  text.append(renderInline(item.text));
  li.append(text);

  if (ctx.editable) {
    // One button opens the item's menu (P2-FIX-40): Edit, Move up, Move down and Delete. Move up
    // is disabled on the first item and Move down on the last, so an entry of the menu never
    // changes its place. The button is always there and is a normal tab stop.
    const more = moreButton("checklist-item-menu", `Actions for: ${label80}`, menuButtonKey(item.itemId));
    // The panel can be built again while the menu is open (another person's change), so an entry
    // reads the list as it is when it is pressed. An item that is gone by then does nothing.
    const place = (): { ids: string[]; index: number } | null => {
      const ids = (getOwn(ctx.session.state.cards, ctx.cardId)?.checklist ?? []).map((it) => it.itemId);
      const at = ids.indexOf(item.itemId);
      return at < 0 ? null : { ids, index: at };
    };
    const move = (by: -1 | 1): void => {
      const now = place();
      if (now === null) return;
      const to = now.index + by;
      if (to < 0 || to >= now.ids.length) return;
      // The menu gave the focus back to its button; the item moves and its button keeps it.
      void changes.send(ctx, T_CHECKLIST_MOVED, { itemId: item.itemId, after: afterForIndex(now.ids, item.itemId, to) }).then(() => refocus(null, menuButtonKey(item.itemId)));
    };
    const remove = (): void => {
      const now = place();
      if (now === null) return;
      const next = now.ids[now.index + 1];
      void changes.send(ctx, T_CHECKLIST_DELETED, { itemId: item.itemId }).then((ok) => {
        if (!ok) return;
        // The item and its button are gone: the focus goes to the next item's tick box, else to
        // the add field.
        if (next === undefined || !refocus(null, `checklist:item:${next}`)) refocus(null, "checklist:add");
      });
    };
    more.addEventListener("click", () => {
      openMenu(
        more,
        [
          { label: "Edit", icon: "pencil", className: "checklist-menu-edit", onSelect: () => editor.open(ctx, item.itemId) },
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
