// The labels section of the card panel (P2-09, FR-CARD-06): the card's label chips in card order,
// an "Edit labels" picker (checkbox list of the room's labels in sortedLabels order) and a link to
// the label manager. Read-only sessions see the chips only.
import { sortedLabels } from "../../model/labels";
import { T_CARD_LABELED, T_CARD_UNLABELED } from "../../model/types";
import { h } from "../../ui/dom";
import { renderLabelChip } from "../../ui/label-chip";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { onPanelClose, openLabelManager, rerenderPanel } from "./panel-host";

// The picker is open for at most one section (one panel), kept here between re-renders.
let pickerOpen = false;
let stateCardId = "";

// Closing the panel discards the picker state and its outside-click listener.
onPanelClose(() => {
  pickerOpen = false;
  stateCardId = "";
  if (outsideListener !== null) {
    outsideListener();
    outsideListener = null;
  }
});

// renderLabelsSection renders the card's labels and the picker.
export function renderLabelsSection(ctx: CardSectionContext): HTMLElement {
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    pickerOpen = false;
  }
  const body: Node[] = [];

  const chips = h("div", { class: "label-chips" });
  for (const id of ctx.card.labels) {
    const l = ctx.state.labels[id];
    if (l !== undefined) chips.append(renderLabelChip(l));
  }
  if (ctx.card.labels.length === 0) body.push(h("p", { class: "hint" }, "No labels."));
  body.push(chips);

  if (ctx.editable) {
    const toggle = h("button", {
      type: "button",
      class: "label-edit secondary-button compact-button",
      "aria-expanded": String(pickerOpen),
      "data-focus-key": "labels:toggle",
    }, "Edit labels");
    toggle.addEventListener("click", () => {
      pickerOpen = !pickerOpen;
      rerenderPanel();
      if (pickerOpen) {
        // The first label, or "Create a label" in a room without labels.
        (sectionRoot()?.querySelector<HTMLElement>(".label-check, .label-manage"))?.focus();
      } else {
        toggleInDom()?.focus();
      }
    });
    body.push(toggle);

    if (pickerOpen) {
      const labels = sortedLabels(ctx.state);
      const box = h("div", { class: "label-picker", role: "group", "aria-label": "Labels" });
      for (const l of labels) {
        const check = h("input", { type: "checkbox", class: "label-check", "data-focus-key": `labels:check:${l.labelId}` });
        check.checked = ctx.card.labels.includes(l.labelId);
        const row = h("label", { class: "label-option" }, check, renderLabelChip(l));
        check.addEventListener("change", () => {
          const type = check.checked ? T_CARD_LABELED : T_CARD_UNLABELED;
          void ctx.session.send(type, { cardId: ctx.cardId, labelId: l.labelId });
        });
        check.addEventListener("keydown", (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.key === "Escape") {
            ke.preventDefault(); // the panel must not close too (card-panel respects defaultPrevented)
            pickerOpen = false;
            rerenderPanel();
            toggleInDom()?.focus();
          }
        });
        box.append(row);
      }
      // A room without labels has nothing to tick (P2-FIX-35): the picker says so and the button
      // names the next step. Both open the same label manager.
      if (labels.length === 0) body.push(h("p", { class: "hint label-picker-empty" }, "No labels yet."));
      else body.push(box);

      const manage = h(
        "button",
        { type: "button", class: "label-manage secondary-button compact-button", "data-focus-key": "labels:manage" },
        labels.length === 0 ? "Create a label" : "Manage labels",
      );
      manage.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key !== "Escape") return;
        ke.preventDefault(); // Escape closes the picker, not the card
        pickerOpen = false;
        rerenderPanel();
        toggleInDom()?.focus();
      });
      manage.addEventListener("click", () => openLabelManager());
      body.push(manage);
    }
  }

  const section = renderSection("Labels", ...body);
  syncOutsideListener();
  return section;
}

// A click outside the section closes the open picker (one listener while any picker is open).
let outsideListener: (() => void) | null = null;

function syncOutsideListener(): void {
  if (pickerOpen && outsideListener === null) {
    const listener = (ev: Event) => {
      const target = ev.target;
      // isConnected: the click that opened the picker keeps bubbling after the re-render
      // detached its button — that click must not close the picker it just opened.
      if (target instanceof Node && target.isConnected && sectionRoot()?.contains(target) === false) {
        pickerOpen = false;
        rerenderPanel();
        toggleInDom()?.focus();
      }
    };
    outsideListener = () => document.removeEventListener("click", listener);
    document.addEventListener("click", listener);
  } else if (!pickerOpen && outsideListener !== null) {
    outsideListener();
    outsideListener = null;
  }
}

function toggleInDom(): HTMLElement | null {
  const el = sectionRoot()?.querySelector<HTMLElement>('[data-focus-key="labels:toggle"]');
  return el instanceof HTMLElement ? el : null;
}

function sectionRoot(): HTMLElement | null {
  return document.querySelector('.card-panel section[aria-labelledby="card-section-labels"]');
}
