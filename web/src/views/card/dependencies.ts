// The dependencies section of the card panel (P2-12, FR-CARD-11/FR-CARD-14): the cards this card is
// blocked by (with a note when a blocker no longer blocks), an "Add blocker" picker that filters
// by title and refuses cycle candidates, and the read-only "Blocks" list. Read-only sessions see
// the lists without controls.
import { wellFormed } from "../../model/json";
import { announceAlert } from "../../ui/announce";
import { h } from "../../ui/dom";
import { blockers, blocking, wouldCreateCycle } from "../../model/dependencies";
import { T_DEPENDENCY_ADDED, T_DEPENDENCY_REMOVED } from "../../model/types";
import type { BoardState } from "../../model/types";
import { openRelatedCard } from "../card-panel";
import type { CardSectionContext } from "./context";
import { renderSection, withAction } from "./context";
import { onPanelClose, rerenderPanel } from "./panel-host";

// The panel is the only place dependencies are edited and there is at most one panel
// (card-panel.ts), so the section keeps its unsaved state here: the picker's open flag and the
// Find-a-card filter. Both reset when another card's section renders or the panel closes.
let pickerOpen = false;
let filter = "";
let stateCardId = "";
// activeId is the card whose option the arrow keys moved to (null: none). It is the card and not
// its place, because the list changes with the board: when that card leaves the list, nothing is
// chosen, and Enter never adds the card that took its place. The focus stays in the filter
// field, so the active option is only announced through aria-activedescendant (P2-FIX-05).
let activeId: string | null = null;
// optionsTop is how far the option list is scrolled: every rebuild of the panel makes a new list.
let optionsTop = 0;
// sectionError is the last refusal of a blocker event; the section shows it as an error line
// (P2-FIX-06, AGENTS.md hard rule 4: every refused save is visible).
let sectionError: string | null = null;

// Closing the panel closes the picker and drops its filter (P2-FIX-04a).
onPanelClose(() => {
  pickerOpen = false;
  filter = "";
  activeId = null;
  sectionError = null;
});

// renderDependenciesSection renders the blocker list, the picker (editable) and the Blocks list.
export function renderDependenciesSection(ctx: CardSectionContext): HTMLElement {
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    pickerOpen = false;
    filter = "";
    activeId = null;
    sectionError = null;
  }
  const body: Node[] = [];
  let action: HTMLElement | null = null;

  if (ctx.card.blockedBy.length === 0) {
    body.push(h("p", { class: "hint" }, "Not blocked by any card."));
  }
  const list = h("ul", { class: "dep-list" });
  for (const b of blockers(ctx.state, ctx.cardId)) {
    list.append(renderBlockerRow(ctx, b));
  }
  body.push(list);

  if (ctx.editable) {
    const toggle = h("button", {
      type: "button",
      class: "dep-add quiet-button",
      "aria-expanded": String(pickerOpen),
      "data-focus-key": "deps:toggle",
    }, "Add blocker");
    toggle.addEventListener("click", () => {
      pickerOpen = !pickerOpen;
      filter = "";
      activeId = null;
      optionsTop = 0;
      rerenderPanel();
      if (pickerOpen) {
        sectionRoot()?.querySelector<HTMLInputElement>(".dep-filter")?.focus();
      } else {
        toggleInDom()?.focus();
      }
    });
    action = toggle;

    if (pickerOpen) body.push(renderPicker(ctx));
  }

  // "Blocks": the cards this card blocks, read-only, hidden when empty.
  const blocks = blocking(ctx.state, ctx.cardId);
  if (blocks.length > 0) {
    body.push(h("h4", { class: "dep-blocks-heading" }, "Blocks"));
    const blocksList = h("ul", { class: "dep-list" });
    for (const id of blocks) {
      blocksList.append(h("li", { class: "dep-item" }, cardButton(ctx, id, "dep-blocked-by")));
    }
    body.push(blocksList);
  }

  if (sectionError !== null) {
    body.push(h("p", { class: "field-error" }, sectionError));
  }
  return withAction(renderSection("Blocked by", ...body), action);
}

// renderBlockerRow renders one blocker: a button with its title (opens that card's panel), its
// column, and the note when it no longer blocks; editable sessions get a Remove button.
function renderBlockerRow(ctx: CardSectionContext, b: { cardId: string; active: boolean }): HTMLElement {
  const li = h("li", { class: "dep-item" });
  const card = ctx.state.cards[b.cardId];
  if (card === undefined) {
    // A deleted blocker cannot be in state (card.deleted removes it), but be safe.
    li.append(h("span", { class: "dep-text" }, "Unknown card"));
    return li;
  }
  const btn = cardButton(ctx, b.cardId, "dep-blocker");
  li.append(btn);
  li.append(h("span", { class: "dep-column" }, columnTitle(ctx.state, card.columnId)));
  if (!b.active) {
    li.append(
      h("span", { class: "dep-inactive" }, card.archived ? "(archived — no longer blocks)" : "(done — no longer blocks)"),
    );
  }
  if (ctx.editable) {
    const remove = h("button", {
      type: "button",
      class: "dep-remove remove-button",
      "aria-label": `Remove blocker ${card.title}`,
      "data-focus-key": `deps:remove:${b.cardId}`,
    }, "Remove");
    remove.addEventListener("click", () => {
      void send(ctx, T_DEPENDENCY_REMOVED, { cardId: ctx.cardId, blockedBy: b.cardId });
    });
    li.append(remove);
  }
  return li;
}

// cardButton renders the button that opens another card's panel; focus returns to it.
function cardButton(ctx: CardSectionContext, cardId: string, cls: string): HTMLButtonElement {
  const card = ctx.state.cards[cardId];
  const btn = h("button", {
    type: "button",
    class: `dep-card ${cls}`,
    "data-focus-key": `deps:card:${cardId}`,
  }, card?.title ?? "Unknown card");
  btn.addEventListener("click", () => {
    // The related card opens with this panel's callbacks, so a deleted card is still reported and
    // "Manage labels" still works (P2-FIX-06). The focus target is resolved at close (P2-FIX-04a).
    openRelatedCard(ctx.session, cardId);
  });
  return btn as HTMLButtonElement;
}

// renderPicker renders the Add-blocker picker as one listbox controlled by the filter field: the
// field is a combobox that keeps the focus, the arrow keys move the active option (announced with
// aria-activedescendant), Enter adds it and Escape closes. A card that would create a cycle is
// listed, disabled and skipped by the arrows (P2-FIX-05).
// Typing and the arrow keys rebuild the option list only: the field is never replaced under the
// text a person (or an input method) is writing.
function renderPicker(ctx: CardSectionContext): HTMLElement {
  const box = h("div", { class: "dep-picker" });
  const input = h("input", {
    type: "text",
    class: "dep-filter",
    role: "combobox",
    "aria-label": "Find a card",
    placeholder: "Find a card",
    "aria-expanded": "true",
    "aria-controls": "dep-options",
    "aria-autocomplete": "list",
    "data-focus-key": "deps:filter",
  });
  const listbox = h(
    "ul",
    { class: "dep-options", role: "listbox", "aria-label": "Cards", id: "dep-options" },
  );
  let matches: string[] = [];
  const paint = (): void => {
    matches = matchingCards(ctx);
    if (activeId !== null && (!matches.includes(activeId) || wouldCreateCycle(ctx.state, ctx.cardId, activeId))) activeId = null;
    const active = activeId === null ? -1 : matches.indexOf(activeId);
    if (active >= 0) input.setAttribute("aria-activedescendant", `dep-option-${active}`);
    else input.removeAttribute("aria-activedescendant");
    listbox.replaceChildren(...renderOptions(ctx, matches, active));
  };
  // The focus stays in the field, so the browser does not bring the active option into view.
  const reveal = (): void => {
    const option = listbox.querySelector<HTMLElement>('[aria-selected="true"]');
    if (option !== null && typeof option.scrollIntoView === "function") option.scrollIntoView({ block: "nearest" });
  };
  listbox.addEventListener("scroll", () => {
    optionsTop = listbox.scrollTop;
  });
  const top = optionsTop;
  queueMicrotask(() => {
    listbox.scrollTop = top; // once the list is on the page
  });
  input.value = filter;
  paint();
  input.addEventListener("input", () => {
    filter = input.value;
    activeId = null; // another filter starts without an active option
    paint();
    listbox.scrollTop = 0; // and shows its first match
  });
  input.addEventListener("keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === "ArrowDown" || ke.key === "ArrowUp") {
      ke.preventDefault();
      stepActive(ctx, matches, ke.key === "ArrowDown" ? 1 : -1);
      paint();
      reveal();
    } else if (ke.key === "Enter") {
      ke.preventDefault();
      if (activeId !== null) addBlocker(ctx, activeId);
    } else if (ke.key === "Escape") {
      ke.preventDefault(); // the panel must not close too (card-panel respects defaultPrevented)
      closePicker();
    }
  });
  box.append(input, listbox);
  return box;
}

// renderOptions builds the options of the picker's list, or the line that nothing matches.
function renderOptions(ctx: CardSectionContext, matches: string[], active: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  matches.forEach((id, i) => {
    const card = ctx.state.cards[id];
    if (card === undefined) return;
    const cycle = wouldCreateCycle(ctx.state, ctx.cardId, id);
    const opt = h(
      "li",
      {
        class: cycle ? "dep-option is-cycle" : "dep-option",
        role: "option",
        id: `dep-option-${i}`,
        "aria-selected": String(i === active),
      },
      h("span", { class: "dep-title" }, card.title),
      h("span", { class: "dep-column" }, columnTitle(ctx.state, card.columnId)),
      cycle ? h("span", { class: "dep-cycle-note" }, "would create a cycle") : null,
    );
    if (cycle) {
      opt.setAttribute("aria-disabled", "true");
    } else {
      opt.addEventListener("click", () => addBlocker(ctx, id));
    }
    out.push(opt);
  });
  if (matches.length === 0) out.push(h("li", { class: "dep-no-match" }, "No matching card."));
  return out;
}

// send posts one blocker event and keeps a refusal message for the section's error line (P2-FIX-06),
// the same way the links section does.
async function send(ctx: CardSectionContext, type: string, data: Record<string, unknown>): Promise<boolean> {
  sectionError = null;
  const res = await ctx.session.send(type, data);
  if (!res.ok) {
    sectionError = res.message;
    announceAlert(res.message); // spoken once here; the line itself is plain text (P2-FIX-27)
    rerenderPanel();
    return false;
  }
  return true;
}

// addBlocker adds the card as a blocker and closes the picker; a cycle candidate is refused here
// too, so a click or an Enter can never send one.
function addBlocker(ctx: CardSectionContext, id: string): void {
  if (id === "" || wouldCreateCycle(ctx.state, ctx.cardId, id)) return;
  void send(ctx, T_DEPENDENCY_ADDED, { cardId: ctx.cardId, blockedBy: id });
  closePicker();
}

// matchingCards lists up to 20 candidate blockers in board order: not this card, not already a
// blocker, not archived, and the title contains the filter (case-insensitive substring).
function matchingCards(ctx: CardSectionContext): string[] {
  const needle = wellFormed(filter).trim().toLowerCase();
  const out: string[] = [];
  for (const col of ctx.state.columns) {
    for (const id of col.cards) {
      if (out.length >= 20) return out;
      const card = ctx.state.cards[id];
      if (card === undefined || card.archived || id === ctx.cardId) continue;
      if (ctx.card.blockedBy.includes(id)) continue;
      if (needle !== "" && !card.title.toLowerCase().includes(needle)) continue;
      out.push(id);
    }
  }
  return out;
}

// closePicker closes the picker and returns the focus to its toggle.
function closePicker(): void {
  pickerOpen = false;
  activeId = null;
  rerenderPanel();
  toggleInDom()?.focus();
}

// stepActive moves the active option delta steps among the enabled ones (cycling); the caller paints
// the list again. The focus never leaves the filter field.
function stepActive(ctx: CardSectionContext, matches: string[], delta: number): void {
  const enabled = matches.filter((id) => !wouldCreateCycle(ctx.state, ctx.cardId, id));
  if (enabled.length === 0) return;
  const at = activeId === null ? -1 : enabled.indexOf(activeId);
  const next =
    at < 0 ? (delta > 0 ? 0 : enabled.length - 1) : (at + delta + enabled.length) % enabled.length;
  activeId = enabled[next] ?? null;
}

function toggleInDom(): HTMLElement | null {
  return sectionRoot()?.querySelector<HTMLElement>('[data-focus-key="deps:toggle"]') ?? null;
}

function sectionRoot(): HTMLElement | null {
  return document.querySelector('.card-panel section[aria-labelledby="card-section-blocked-by"]');
}

// columnTitle returns the column's title, "" when the column no longer exists.
function columnTitle(state: BoardState, columnId: string): string {
  return state.columns.find((c) => c.columnId === columnId)?.title ?? "";
}
