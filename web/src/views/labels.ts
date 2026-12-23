// The label manager panel (P2-09, FR-CARD-06): the room's label set — create, rename, recolour,
// delete — with the number of cards using each label. Non-modal; Escape or the close button closes
// it and returns the focus to the opener. Live: label changes appear at once.
import { labelKey, sortedLabels } from "../model/labels";
import { getOwn } from "../model/records";
import { newId } from "../crypto/secrets";
import { codePoints, trimAscii } from "../model/validate";
import { LABEL_COLORS, MAX_LABEL_NAME, T_LABEL_CREATED, T_LABEL_DELETED, T_LABEL_UPDATED } from "../model/types";
import type { Label, LabelColor } from "../model/types";
import type { RoomSession } from "../room/session";
import { canEdit } from "../room/session";
import { confirmDialog, promptDialog } from "../ui/dialog";
import { h } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { focusKeySelector } from "../ui/focus-keep";
import { renderLabelChip } from "../ui/label-chip";
import { hasTouchKeyboard } from "../ui/media";
import { openMenu } from "../ui/menu";
import { renderSidePanel } from "../ui/side-panel";

const DEFAULT_COLOR: LabelColor = "gray";

// cardsUsing counts the cards that carry the label (archived ones too — they still have it).
function cardsUsing(session: RoomSession, labelId: string): number {
  let n = 0;
  for (const c of Object.values(session.state.cards)) {
    if (c.labels.includes(labelId)) n += 1;
  }
  return n;
}

// renderLabelManager opens the Labels side panel and returns its element. The caller keeps it in
// the DOM and calls onClose when it should be gone. The frame is ui/side-panel.ts; this file builds
// only the label rows and the new-label form.
export function renderLabelManager(session: RoomSession, o: { onClose: () => void }): HTMLElement {
  const editable = canEdit(session);
  // The new-label form's draft, kept across a re-render (P2-REVIEW): a remote change must not drop
  // a typed name or the colour picked. The name's error message is kept with it (P2-FIX-21): the
  // panel rebuilds on every session change, and the message must outlive that.
  const draft: NewLabelDraft = { name: "", color: DEFAULT_COLOR, message: "" };
  // The label whose colour dots are open, or null. Kept across a re-render like the draft.
  let colourOpen: string | null = null;
  const sp = renderSidePanel({
    name: "labels",
    label: "Labels",
    title: "Labels",
    session,
    body: ({ refresh, error }) => {
      const list = h("ul", { class: "labels-list" });
      const labels = sortedLabels(session.state);
      for (const l of labels) {
        const using = cardsUsing(session, l.labelId);
        const row = h("li", { class: "label-row" });
        row.append(renderLabelChip(l), h("span", { class: "label-count" }, `${using} card${using === 1 ? "" : "s"}`));
        if (editable) {
          // One button opens the row's menu (P2-FIX-54), so a label is one line on every screen.
          // The panel can be built again while the menu is open (another person's change), so an
          // entry reads the label as it is when it is pressed; a label that is gone does nothing.
          const open = colourOpen === l.labelId;
          const now = (): Label | undefined => getOwn(session.state.labels, l.labelId);
          const menuKey = focusKeySelector(`label:menu:${l.labelId}`);
          const rename = (): void => {
            const label = now();
            if (label !== undefined) void renameLabel(session, l.labelId, label.name, refresh, error);
          };
          // "Colour" opens the same dots the new-label form has, under this row (P2-FIX-36). One
          // row's dots are open at a time; the entry closes them again.
          const recolour = (): void => {
            const opens = colourOpen !== l.labelId;
            colourOpen = opens ? l.labelId : null;
            refresh();
            // Opened: the chosen dot takes the focus, so the arrow keys work at once. Closed: the
            // menu's button keeps it.
            sp.panel.querySelector<HTMLElement>(opens ? ".label-row-colours input:checked" : menuKey)?.focus();
          };
          const remove = (): void => {
            const label = now();
            if (label === undefined) return;
            const count = cardsUsing(session, l.labelId);
            void confirmDialog({
              title: `Delete label “${label.name}”?`,
              message: `It is removed from ${count} card${count === 1 ? "" : "s"}. This cannot be undone.`,
              confirmLabel: "Delete label",
              danger: true,
            }).then((ok) => {
              if (!ok) return;
              void session.send(T_LABEL_DELETED, { labelId: l.labelId }).then((res) => {
                error(res.ok ? "" : res.message);
                // The row took its button, and with it the focus, away.
                if (sp.panel.isConnected && document.activeElement === document.body) sp.panel.querySelector<HTMLElement>(".labels-close")?.focus();
              });
            });
          };
          const name = `Actions for: ${l.name}`;
          const more = h(
            "button",
            {
              type: "button",
              class: "label-menu-button icon-button",
              "aria-haspopup": "menu",
              "aria-expanded": "false",
              "aria-label": name,
              "data-focus-key": `label:menu:${l.labelId}`,
            },
            "⋯",
          );
          more.addEventListener("click", () => {
            openMenu(
              more,
              [
                { label: "Rename", icon: "pencil", className: "label-menu-rename", onSelect: rename },
                { label: "Colour", icon: "label", className: "label-menu-colour", onSelect: recolour },
                { label: "Delete", icon: "trash", className: "label-menu-delete", danger: true, separator: true, onSelect: remove },
              ],
              // The menu lies on the drawer's glass: it is a solid surface, not glass on glass.
              { label: name, className: "menu-solid", align: "end" },
            );
          });
          row.append(more);
          if (open) {
            const dots = colourDots({
              group: `label-colour-${l.labelId}`,
              label: `Colour of ${l.name}`,
              current: l.color,
              focusKey: `label:dot:${l.labelId}`,
              onPick: (color) => {
                void session.send(T_LABEL_UPDATED, { labelId: l.labelId, color }).then((res) => {
                  error(res.ok ? "" : res.message);
                  refresh(); // a refusal leaves the old colour: the re-render shows the real one
                });
              },
            });
            dots.classList.add("label-row-colours");
            row.append(dots);
          }
        }
        list.append(row);
      }
      if (labels.length === 0) list.append(h("li", { class: "hint" }, "No labels yet."));
      const nodes: Node[] = [list];
      if (editable) nodes.push(newLabelForm(session, refresh, draft, error));
      return nodes;
    },
    // Not the name field on a phone: its focus opens the keyboard and scrolls the heading, with
    // Close and the labels, off the screen (P2-FIX-54).
    initialFocus: (panel) => panel.querySelector<HTMLElement>(editable && !hasTouchKeyboard() ? ".label-name-input" : ".labels-close"),
    onClose: o.onClose,
  });
  return sp.panel;
}

// colourName is a colour value as a word: "gray" → "Gray".
function colourName(c: LabelColor): string {
  return (c[0] ?? c).toUpperCase() + c.slice(1);
}

// colourDots is the one colour control of this panel (P2-FIX-36): a radio group of nine dots, for
// a new label and for an existing one. Each dot has the two colours of the chip it gives
// (app.css .swatch-*), and the name of the chosen colour stands after the row, so the choice
// never rests on the colour alone. group is the radios' name (one per group in the page), label
// the group's accessible name, focusKey the prefix that keeps the focus on a dot over a rebuild.
function colourDots(o: {
  group: string;
  label: string;
  current: LabelColor;
  focusKey: string;
  onPick: (color: LabelColor) => void;
}): HTMLElement {
  const chosen = h("span", { class: "label-colour-name" }, colourName(o.current));
  const radios = h("div", { class: "label-colour-group", role: "radiogroup", "aria-label": o.label });
  for (const c of LABEL_COLORS) {
    const radio = h("input", {
      type: "radio",
      name: o.group,
      value: c,
      class: "label-colour-radio",
      "data-focus-key": `${o.focusKey}:${c}`,
    });
    radio.checked = c === o.current;
    radio.addEventListener("change", () => {
      chosen.textContent = colourName(c);
      o.onPick(c);
    });
    radio.setAttribute("aria-label", colourName(c));
    radio.setAttribute("title", colourName(c));
    // The label is the target (44 px on a touch screen), the dot in it is what one sees.
    radios.append(h("label", { class: "label-swatch" }, radio, h("span", { class: `label-dot swatch-${c}` })));
  }
  radios.append(chosen);
  return radios;
}

// NewLabelDraft is the unsaved state of the create form: the typed name, the colour picked and the
// name field's error message ("" for none).
type NewLabelDraft = { name: string; color: LabelColor; message: string };

// newLabelForm is the create form: name input, colour radio group, Create button.
function newLabelForm(
  session: RoomSession,
  refresh: () => void,
  draft: NewLabelDraft,
  report: (message: string) => void,
): HTMLElement {
  const input = h("input", {
    type: "text",
    class: "label-name-input",
    "aria-label": "Label name",
    "data-focus-key": "label:new-name",
  });
  (input as HTMLInputElement).value = draft.name;
  input.addEventListener("input", () => {
    draft.name = (input as HTMLInputElement).value;
  });
  // Built from the draft on every render; typing in the name field clears it.
  const err = fieldError(draft, input);
  const radios = colourDots({
    group: "label-colour",
    label: "Colour",
    current: draft.color,
    focusKey: "label:new-dot",
    onPick: (color) => {
      draft.color = color;
    },
  });
  const create = h("button", { type: "button", class: "label-create", "data-focus-key": "label:create" }, "Create");
  const submit = () => {
    const name = trimAscii(input.value);
    if (name === "") {
      err.show("Enter a name.");
      input.focus();
      return;
    }
    if (codePoints(name) > MAX_LABEL_NAME) {
      err.show("Use at most 40 characters.");
      input.focus();
      return;
    }
    const key = labelKey(name);
    for (const l of Object.values(session.state.labels)) {
      if (labelKey(l.name) === key) {
        err.show("A label with this name already exists.");
        input.focus();
        return;
      }
    }
    err.clear();
    void session.send(T_LABEL_CREATED, { labelId: newId(8), name, color: draft.color }).then((res) => {
      if (!res.ok) {
        report(res.message); // offline or refused: one line above the body, the draft stays
        return;
      }
      report("");
      draft.name = "";
      draft.color = DEFAULT_COLOR;
      input.value = "";
      refresh();
    });
  };
  create.addEventListener("click", submit);
  input.addEventListener("keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === "Enter") {
      ke.preventDefault();
      submit();
    }
  });
  const form = h("div", { class: "label-new panel-form" }, h("label", { class: "field-label", for: input.id || undefined }, "Label name"), input, err.el, radios, create);
  if (input.id === "") input.id = "label-name-input";
  const label = form.querySelector("label");
  if (label !== null) label.setAttribute("for", input.id);
  return form;
}

// renameLabel asks for the new name and sends label.updated; the client checks the uniqueness the
// same way the reducer does.
async function renameLabel(
  session: RoomSession,
  labelId: string,
  current: string,
  refresh: () => void,
  report: (message: string) => void,
): Promise<void> {
  const name = await promptDialog({
    title: "Rename label",
    label: "Label name",
    initial: current,
    maxCodePoints: MAX_LABEL_NAME,
    confirmLabel: "Save",
  });
  if (name === null) return;
  const t = trimAscii(name);
  if (t === "" || codePoints(t) > MAX_LABEL_NAME || t === current) return;
  const key = labelKey(t);
  for (const [id, l] of Object.entries(session.state.labels)) {
    if (id !== labelId && labelKey(l.name) === key) return; // the reducer ignores it too
  }
  const res = await session.send(T_LABEL_UPDATED, { labelId, name: t });
  if (!res.ok) {
    report(res.message);
    return;
  }
  report("");
  refresh();
}
