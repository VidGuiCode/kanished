// The dependencies section of the card panel (P2-12, FR-CARD-11/FR-CARD-14): the cards this card is
// blocked by (with a note when a blocker no longer blocks), an "Add blocker" picker that filters
// by title and refuses cycle candidates, and the read-only "Blocks" list. Read-only sessions see
// the lists without controls.
import { columnOf, getOwn } from "../../model/records";
import { wellFormed } from "../../model/json";
import { h, textButton } from "../../ui/dom";
import { refocus } from "../../ui/focus-keep";
import { blockers, blocking, wouldCreateCycle } from "../../model/dependencies";
import { T_DEPENDENCY_ADDED, T_DEPENDENCY_REMOVED } from "../../model/types";
import type { BoardState, Card } from "../../model/types";
import { openRelatedCard } from "../card-panel";
import type { CardSectionContext } from "./context";
import { cardSection, renderSection, withAction } from "./context";
import { sectionSender } from "./send";
import { onPanelClose, rerenderPanel } from "./panel-host";

// The open picker, null while it is closed. There is at most one panel (card-panel.ts), so it is kept here.
// active is the card whose option the arrow keys moved to (null: none). It is the card and not its
// place, because the list changes with the board: when that card leaves the list, nothing is chosen, and
// Enter never adds the card that took its place. The focus stays in the filter field, so the active
// option is only announced through aria-activedescendant (P2-FIX-05). top is how far the option list is
// scrolled: every rebuild of the panel makes a new list.
let picker: { filter: string; active: string | null; top: number } | null = null;
const changes = sectionSender();

// Closing the panel closes the picker and drops its filter (P2-FIX-04a).
onPanelClose(() => {
  picker = null;
});

// renderDependenciesSection renders the blocker list, the picker (editable) and the Blocks list.
export function renderDependenciesSection(ctx: CardSectionContext): HTMLElement {
  const body: Node[] = [];
  let action: HTMLElement | null = null;

  if (ctx.card.blockedBy.length === 0) {
    body.push(h("p", "hint", "Not blocked by any card."));
  }
  const list = h("ul", "dep-list");
  for (const b of blockers(ctx.state, ctx.cardId)) {
    const card = ctx.state.cards[b.cardId];
    if (card !== undefined) list.append(renderBlockerRow(ctx, card, b));
  }
  body.push(list);

  if (ctx.editable) {
    const click = (): void => {
      if (picker !== null) {
        closePicker();
        return;
      }
      picker = { filter: "", active: null, top: 0 };
      rerenderPanel();
      cardSection("blocked-by")?.querySelector<HTMLInputElement>(".dep-filter")?.focus();
    };
    const attrs = { class: "dep-add quiet-button", "aria-expanded": String(picker !== null), "data-focus-key": "deps:toggle", on: { click } };
    action = h("button", attrs, "Add blocker");
    if (picker !== null) body.push(renderPicker(ctx, picker));
  }

  // "Blocks": the cards this card blocks, read-only, hidden when empty.
  const blocks = blocking(ctx.state, ctx.cardId).map((id) => h("li", "dep-item", cardButton(ctx, id, "dep-blocked-by")));
  if (blocks.length > 0) body.push(h("h4", "dep-blocks-heading", "Blocks"), h("ul", "dep-list", ...blocks));

  return withAction(renderSection("Blocked by", ...body, changes.errorLine()), action);
}

// renderBlockerRow renders one blocker: a button with its title (opens that card's panel), its
// column, and the note when it no longer blocks; editable sessions get a Remove button.
function renderBlockerRow(ctx: CardSectionContext, card: Card, b: { cardId: string; active: boolean }): HTMLElement {
  const li = h(
    "li",
    "dep-item",
    cardButton(ctx, b.cardId, "dep-blocker"),
    h("span", "dep-column", columnTitle(ctx.state, card.columnId)),
    !b.active && h("span", "dep-inactive", `(${card.archived ? "archived" : "done"} — no longer blocks)`),
  );
  if (ctx.editable) {
    const remove = textButton("Remove", "dep-remove remove-button", () => {
      void changes.send(ctx, T_DEPENDENCY_REMOVED, { blockedBy: b.cardId });
    }, `deps:remove:${b.cardId}`, `Remove blocker ${card.title}`);
    li.append(remove);
  }
  return li;
}

// cardButton renders the button that opens another card's panel; focus returns to it.
function cardButton(ctx: CardSectionContext, cardId: string, cls: string): HTMLButtonElement {
  const card = ctx.state.cards[cardId];
  return textButton(card?.title ?? "Unknown card", `dep-card ${cls}`, () => {
    // The related card opens with this panel's callbacks, so a deleted card is still reported and
    // "Manage labels" still works (P2-FIX-06). The focus target is resolved at close (P2-FIX-04a).
    openRelatedCard(ctx.session, cardId);
  }, `deps:card:${cardId}`);
}

// renderPicker renders the Add-blocker picker as one listbox controlled by the filter field: the
// field is a combobox that keeps the focus, the arrow keys move the active option (announced with
// aria-activedescendant), Enter adds it and Escape closes. A card that would create a cycle is
// listed, disabled and skipped by the arrows (P2-FIX-05).
// Typing and the arrow keys rebuild the option list only: the field is never replaced under the
// text a person (or an input method) is writing.
function renderPicker(ctx: CardSectionContext, open: NonNullable<typeof picker>): HTMLElement {
  const refused = (id: string): boolean => wouldCreateCycle(ctx.state, ctx.cardId, id);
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
  // A card that would create a cycle is refused here too, so no click and no Enter can send one.
  const add = (id: string): void => {
    if (refused(id)) return;
    void changes.send(ctx, T_DEPENDENCY_ADDED, { blockedBy: id });
    closePicker();
  };
  const paint = (): void => {
    matches = matchingCards(ctx, open.filter);
    if (open.active !== null && (!matches.includes(open.active) || refused(open.active))) open.active = null;
    const active = matches.indexOf(open.active ?? "");
    if (active >= 0) input.setAttribute("aria-activedescendant", `dep-option-${active}`);
    else input.removeAttribute("aria-activedescendant");
    const options = matches.map((id, i) => {
      const card = getOwn(ctx.state.cards, id);
      const cycle = refused(id);
      return h(
        "li",
        {
          class: cycle ? "dep-option is-cycle" : "dep-option",
          role: "option",
          id: `dep-option-${i}`,
          "aria-selected": String(i === active),
          "aria-disabled": cycle ? "true" : null,
          on: { click: () => add(id) },
        },
        h("span", "dep-title", card?.title),
        h("span", "dep-column", columnTitle(ctx.state, card?.columnId)),
        cycle && h("span", "dep-cycle-note", "would create a cycle"),
      );
    });
    listbox.replaceChildren(...(options.length > 0 ? options : [h("li", "dep-no-match", "No matching card.")]));
  };
  // The focus stays in the field, so the browser does not bring the active option into view.
  const reveal = (): void => listbox.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  listbox.addEventListener("scroll", () => {
    open.top = listbox.scrollTop;
  });
  const { top } = open;
  queueMicrotask(() => {
    listbox.scrollTop = top; // once the list is on the page
  });
  input.value = open.filter;
  paint();
  input.addEventListener("input", () => {
    open.filter = input.value;
    open.active = null; // another filter starts without an active option
    paint();
    listbox.scrollTop = 0; // and shows its first match
  });
  input.addEventListener("keydown", (ke: KeyboardEvent) => {
    if (ke.key === "ArrowDown" || ke.key === "ArrowUp") {
      ke.preventDefault();
      // The arrows go round the cards that can be added. The last one stands before the first one,
      // also when none is active yet.
      const enabled = matches.filter((id) => !refused(id));
      const at = enabled.indexOf(open.active ?? "");
      open.active = enabled.at(ke.key === "ArrowDown" ? (at + 1) % enabled.length : Math.max(at, 0) - 1) ?? null;
      paint();
      reveal();
    } else if (ke.key === "Enter") {
      ke.preventDefault();
      if (open.active !== null) add(open.active);
    } else if (ke.key === "Escape") {
      ke.preventDefault(); // the panel must not close too (card-panel respects defaultPrevented)
      closePicker();
    }
  });
  return h("div", "dep-picker", input, listbox);
}

// matchingCards lists up to 20 candidate blockers in board order: not this card, not already a
// blocker, not archived, and the title contains the filter (case-insensitive substring).
function matchingCards(ctx: CardSectionContext, filter: string): string[] {
  const needle = wellFormed(filter).trim().toLowerCase();
  return ctx.state.columns.flatMap((col) => col.cards).filter((id) => {
    const card = ctx.state.cards[id];
    return card !== undefined && !card.archived && id !== ctx.cardId && !ctx.card.blockedBy.includes(id) && card.title.toLowerCase().includes(needle);
  }).slice(0, 20);
}

// closePicker closes the picker and returns the focus to its toggle.
function closePicker(): void {
  picker = null;
  rerenderPanel();
  refocus(null, "deps:toggle");
}

// columnTitle returns the column's title, "" when the column no longer exists.
function columnTitle(state: BoardState, columnId: string | undefined): string {
  return columnOf(state, columnId)?.title ?? "";
}
