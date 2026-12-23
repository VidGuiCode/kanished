// The labels section of the card panel (P2-09, FR-CARD-06): the card's label chips in card order,
// an "Edit labels" picker (checkbox list of the room's labels in sortedLabels order) and a link to
// the label manager. Read-only sessions see the chips only.
import { sortedLabels } from "../../model/labels";
import { T_CARD_LABELED, T_CARD_UNLABELED } from "../../model/types";
import { h } from "../../ui/dom";
import { renderLabelChip } from "../../ui/label-chip";
import type { CardSectionContext } from "./context";
import { renderSection, withAction } from "./context";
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
  let action: HTMLElement | null = null;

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
      class: "label-edit quiet-button",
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
    action = toggle;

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

  const section = withAction(renderSection("Labels", ...body), action);
  syncOutsideListener();
  return section;
}

// A click outside the section closes the open picker (one listener while any picker is open).
let outsideListener: (() => void) | null = null;

function syncOutsideListener(): void {
  if (pickerOpen && outsideListener === null) {
    // Capture: the picker goes before the clicked control answers, so it still closes when that
    // control rebuilds the card. The click that opened the picker is past this phase already.
    const listener = (ev: Event) => {
      const target = ev.target;
      if (!(target instanceof Element) || sectionRoot()?.contains(target) !== false) return;
      // A layer above the card (the Labels panel, a question, a toast) leaves the picker open.
      if (target.closest(".side-panel, .drawer-backdrop, .dialog-backdrop, .toast") !== null) return;
      closePicker();
    };
    outsideListener = () => document.removeEventListener("click", listener, true);
    document.addEventListener("click", listener, true);
  } else if (!pickerOpen && outsideListener !== null) {
    outsideListener();
    outsideListener = null;
  }
}

// closePicker takes the picker out of the card and leaves the rest of the card as it is. A rebuild
// here would replace the control under the click, and a tick or a press on it would be lost
// (P2-FIX-53). The focus stays where the click put it; it goes to the toggle only when nothing has it.
function closePicker(): void {
  pickerOpen = false;
  for (const el of sectionRoot()?.querySelectorAll(".label-picker, .label-picker-empty, .label-manage") ?? []) el.remove();
  const toggle = toggleInDom();
  toggle?.setAttribute("aria-expanded", "false");
  if (document.activeElement === null || document.activeElement === document.body) toggle?.focus({ preventScroll: true });
  syncOutsideListener();
}

function toggleInDom(): HTMLElement | null {
  const el = sectionRoot()?.querySelector<HTMLElement>('[data-focus-key="labels:toggle"]');
  return el instanceof HTMLElement ? el : null;
}

function sectionRoot(): HTMLElement | null {
  return document.querySelector('.card-panel section[aria-labelledby="card-section-labels"]');
}
