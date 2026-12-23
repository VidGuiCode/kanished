// The assignees section of the card panel (P2-08, FR-CARD-04): the assigned members with their
// avatars, a Remove button on each, and an "Assign" picker with checkboxes — "Any agent" (@ai)
// first, then the members in the People order. Read-only sessions see the list without controls.
import { memberLabel } from "../../model/derived";
import { T_CARD_ASSIGNED, T_CARD_UNASSIGNED } from "../../model/types";
import { memberIdsSorted } from "../members";
import { renderAvatar } from "../../ui/avatar";
import { h } from "../../ui/dom";
import type { CardSectionContext } from "./context";
import { renderSection, withAction } from "./context";
import { onPanelClose, rerenderPanel } from "./panel-host";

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

// renderAssigneesSection renders the card's assignees and the Assign picker.
export function renderAssigneesSection(ctx: CardSectionContext): HTMLElement {
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    pickerOpen = false;
  }
  const body: Node[] = [];
  let action: HTMLElement | null = null;

  const list = h("ul", { class: "assignee-list" });
  for (const id of ctx.card.assignees) {
    // An agent whose token was revoked stays on the card until someone removes it, and says so.
    const name = memberLabel(ctx.state, id, ctx.session.isRevoked);
    const row = h("li", { class: "assignee-row" });
    row.append(renderAvatar(memberLabel(ctx.state, id), id), h("span", { class: "assignee-name" }, name));
    if (ctx.editable) {
      const rm = h("button", { type: "button", class: "assignee-remove remove-button", "aria-label": `Unassign ${name}` }, "Remove");
      rm.addEventListener("click", () => {
        void ctx.session.send(T_CARD_UNASSIGNED, { cardId: ctx.cardId, memberId: id });
      });
      row.append(rm);
    }
    list.append(row);
  }
  if (ctx.card.assignees.length === 0) body.push(h("p", { class: "hint" }, "Nobody assigned."));
  body.push(list);

  if (ctx.editable) {
    const toggle = h("button", {
      type: "button",
      class: "assignee-assign quiet-button",
      "aria-expanded": String(pickerOpen),
      "data-focus-key": "assignees:toggle",
    }, "Assign");
    toggle.addEventListener("click", () => {
      pickerOpen = !pickerOpen;
      if (pickerOpen) void ctx.session.checkTokens(); // a revoked agent leaves the list
      rerenderPanel();
      if (pickerOpen) {
        (sectionRoot()?.querySelector<HTMLInputElement>(".assignee-check"))?.focus();
      } else {
        toggleInDom()?.focus();
      }
    });
    action = toggle;

    if (pickerOpen) {
      const box = h("div", { class: "assignee-picker", role: "group", "aria-label": "Assign to" });
      // People order, @ai first. An agent whose API token was revoked can do no work: it is not
      // offered (P2-FIX-36). One that is on the card already is taken off with its Remove button.
      const candidates = ["ai", ...memberIdsSorted(ctx.session).filter((id) => !ctx.session.isRevoked(id))];
      for (const id of candidates) {
        const label = id === "ai" ? "Any agent (@ai)" : memberLabel(ctx.state, id);
        const check = h("input", {
          type: "checkbox",
          class: "assignee-check",
          "data-focus-key": `assignees:check:${id}`,
        });
        check.checked = ctx.card.assignees.includes(id);
        const row = h("label", { class: "assignee-option" }, check, h("span", {}, label));
        check.addEventListener("change", () => {
          const type = check.checked ? T_CARD_ASSIGNED : T_CARD_UNASSIGNED;
          void ctx.session.send(type, { cardId: ctx.cardId, memberId: id });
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
      body.push(box);
    }
  }

  const section = withAction(renderSection("Assignees", ...body), action);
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
  for (const el of sectionRoot()?.querySelectorAll(".assignee-picker") ?? []) el.remove();
  const toggle = toggleInDom();
  toggle?.setAttribute("aria-expanded", "false");
  if (document.activeElement === null || document.activeElement === document.body) toggle?.focus({ preventScroll: true });
  syncOutsideListener();
}

function toggleInDom(): HTMLElement | null {
  const el = sectionRoot()?.querySelector<HTMLElement>('[data-focus-key="assignees:toggle"]');
  return el instanceof HTMLElement ? el : null;
}

function sectionRoot(): HTMLElement | null {
  return document.querySelector('.card-panel section[aria-labelledby="card-section-assignees"]');
}
