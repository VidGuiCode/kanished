// The filter bar (P2-14, FR-BOARD-06/FR-BOARD-07): a debounced text search, dropdown menus for
// assignee, label, priority, due date and blocked state, a sort select, "Clear filters" and a
// status line. Everything runs locally on the decrypted board; the bar never mutates the
// session's state and hands every change to onChange as fresh values. On a phone the bar has no
// row of its own (P2-FIX-39): the header's menu opens the filter sheet and sets the sort, and the
// bar shows only its status line, with "Edit" and "Clear", while a filter is on.
import { listen } from "../listen";
import { memberIdsSorted } from "./members";
import { sortedLabels } from "../model/labels";
import { memberLabel, PRIORITY_ORDER } from "../model/derived";
import { activeFilterCount, emptyFilter } from "../model/filter";
import type { CardFilter, CardSort } from "../model/filter";
import type { BoardState, LabelColor } from "../model/types";
import type { RoomSession } from "../room/session";
import { announce } from "../ui/announce";
import { clear, h, textButton } from "../ui/dom";
import { openDrawer } from "../ui/drawer";
import { captureFocus, focusOr, nothingFocused, restoreFocus } from "../ui/focus-keep";
import { placeMenu, watchMenu } from "../ui/menu";
import { layerAbove, registerPanel } from "../ui/panels";
import { renderLabelChip } from "../ui/label-chip";
import { isPhoneLayout, onLayoutChange } from "../ui/media";
import { capital, countWords } from "../ui/text";

const DEBOUNCE_MS = 150;
export const SORT_LABELS: Record<CardSort, string> = { manual: "Manual order", priority: "Priority", due: "Due date" };

// Option is one choice of a menu: its value, its name and, for a label, its colour.
type Option = [value: string, name: string, color?: LabelColor];
// Menu is one filter: a list of values, of which several can be on, or one value ("any": the filter is off).
type Menu = { kind: string; label: string; field: Exclude<keyof CardFilter, "text">; options: () => Option[]; empty?: string };

// One filter menu at a time, like ui/menu.ts. `rebuild` lets update(state) refresh an open
// menu's member or label list without closing it.
let open: { close: () => void; rebuild: () => void } | null = null;

// id is used for the aria-controls of the bar's menu buttons.
let barSeq = 0;

// renderFilterBar renders the filter bar. onChange receives a fresh {filter, sort} on every
// change; visibleCount feeds the "Showing N of M cards" status.
export function renderFilterBar(
  session: RoomSession,
  o: {
    initial: { filter: CardFilter; sort: CardSort };
    onChange: (s: { filter: CardFilter; sort: CardSort }) => void;
    visibleCount: () => { shown: number; total: number };
    // What takes the focus when the control that had it is gone (the board's menu button).
    fallbackFocus?: () => HTMLElement;
  },
): {
  el: HTMLElement;
  update: (state: BoardState) => void;
  clear: () => void; // takes every filter off and keeps the sort
  // openSheet opens the phone's filter sheet; returnFocus gets the focus when the sheet closes.
  openSheet: (returnFocus: HTMLElement) => void;
  activeCount: () => number; // how many filters are on
  setSort: (sort: CardSort) => void;
  destroy: () => void;
} {
  const barId = `filter-bar-${String(++barSeq)}`;
  let state = session.state;
  const filter = structuredClone(o.initial.filter); // changed in place; the board gets copies
  let sort: CardSort = o.initial.sort;
  const fallbackFocus = o.fallbackFocus ?? ((): HTMLElement => search);
  // The open filter sheet of the phone layout, or null.
  let sheet: { close: () => void; refresh: () => void; rebuild: () => void } | null = null;

  const el = h("div", { class: "filter-bar", role: "search" });
  let debounce = 0;
  const onSearchInput = (field: HTMLInputElement): void => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      filter.text = field.value;
      search.value = field.value; // the sheet has a field of its own
      commit();
    }, DEBOUNCE_MS);
  };
  const searchField = (): HTMLInputElement => {
    const field = h("input", {
      type: "search",
      class: "filter-search",
      "aria-label": "Filter cards",
      placeholder: "Filter cards…",
      on: { input: () => onSearchInput(field) },
    });
    field.value = filter.text;
    return field;
  };
  const search = searchField();

  const members = (): Option[] => memberIdsSorted(session).map((id) => [id, memberLabel(state, id, session.isRevoked)]);
  const menus: Menu[] = [
    { kind: "assignee", label: "Assignee", field: "assignees", options: () => [["none", "Unassigned"], ["ai", "Any agent (@ai)"], ...members()] },
    { kind: "label", label: "Label", field: "labels", options: () => sortedLabels(state).map((l) => [l.labelId, l.name, l.color]), empty: "No labels yet." },
    { kind: "priority", label: "Priority", field: "priorities", options: () => PRIORITY_ORDER.map((p) => [p, capital(p)]) },
    { kind: "due", label: "Due", field: "due", options: () => [["any", "Any"], ["overdue", "Overdue"], ["week", "This week"], ["none", "No due date"]] },
    { kind: "blocked", label: "Blocked", field: "blocked", options: () => [["any", "Any"], ["blocked", "Blocked"], ["unblocked", "Not blocked"]] },
  ];
  const several = ({ field }: Menu): boolean => Array.isArray(filter[field]);
  const isOn = ({ field }: Menu, value: string): boolean => {
    const now: string | string[] = filter[field];
    return Array.isArray(now) ? now.includes(value) : now === value;
  };
  const pick = ({ field }: Menu, value: string): void => {
    const now: string | string[] = filter[field];
    const next = !Array.isArray(now) ? value : now.includes(value) ? now.filter((v) => v !== value) : [...now, value];
    Object.assign(filter, { [field]: next });
  };
  const face = ([, name, color]: Option): HTMLElement | string => (color === undefined ? name : renderLabelChip({ name, color }));

  const buttons = menus.map((menu) => {
    const b = h("button", {
      class: "filter-menu-button",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-controls": `${barId}-menu-${menu.kind}`,
      on: { click: () => openMenuFor(menu, b) },
    }, menu.label);
    return b;
  });
  // The controls of the desktop layout. A phone hides them and has the filter sheet (openSheet).
  const groups = h("div", "filter-groups", search, ...buttons);
  el.append(groups);

  const sortSelect = h("select", { class: "filter-sort-select", "aria-label": "Sort cards" });
  for (const [value, label] of Object.entries(SORT_LABELS)) sortSelect.append(h("option", { value }, label));
  sortSelect.value = sort;
  sortSelect.addEventListener("change", () => {
    sort = sortSelect.value as CardSort;
    commit();
  });
  const sortLabel = h("label", "filter-sort", "Sort", sortSelect);

  const clearBtn = textButton("Clear filters", "filter-clear", () => resetFilter());
  // resetFilter empties the filter but keeps the sort (OQ-04 decision).
  const resetFilter = (): void => {
    Object.assign(filter, emptyFilter());
    search.value = "";
    window.clearTimeout(debounce);
    commit();
  };
  groups.append(clearBtn);

  const status = h("span", { class: "filter-status", role: "status" });
  el.append(status, sortLabel);

  // The phone's line under the header while a filter is on: the status with "Edit" and "Clear"
  // (P2-FIX-53). Both buttons go with the last filter, so the focus moves on to the menu button.
  const edit = textButton("Edit", "filter-edit secondary-button compact-button", () => openSheet(edit), undefined, "Edit filters");
  const lineClear = textButton("Clear", "filter-line-clear secondary-button compact-button", () => {
    resetFilter();
    focusOr(null, fallbackFocus);
  }, undefined, "Clear filters");
  el.append(edit, lineClear);

  // applyLayout follows the phone layout: the stylesheet hides the desktop controls on a phone. A
  // sheet or a menu of the other layout closes.
  const applyLayout = (): void => {
    el.classList.toggle("is-phone", isPhoneLayout());
    closeMenu();
    sheet?.close();
    refresh();
  };
  const stopLayout = onLayoutChange(applyLayout);

  function openMenuFor(menu: Menu, anchor: HTMLButtonElement): void {
    closeMenu();
    anchor.setAttribute("aria-expanded", "true");
    const popup = h(
      "div",
      { class: "menu filter-menu", role: "menu", id: `${barId}-menu-${menu.kind}` },
    );
    const itemButtons: HTMLButtonElement[] = [];
    let placed = false;
    let built = "";

    // fill makes the options again when a member or a label changed, and only then: an option that
    // is being pressed must stay, or a change by someone else takes the click away (P2-FIX-57).
    const fill = (): void => {
      const options = menu.options();
      const next = JSON.stringify(options);
      if (next === built) return;
      built = next;
      const focused = itemButtons.indexOf(document.activeElement as HTMLButtonElement);
      const focus = captureFocus(popup);
      const at = popup.scrollTop;
      const multi = several(menu);
      itemButtons.splice(0, Infinity, ...options.map((option) => {
        const [value] = option;
        const text = face(option);
        const click = (): void => {
          pick(menu, value);
          if (multi) b.setAttribute("aria-checked", String(isOn(menu, value)));
          else closeMenu();
          commit();
        };
        const b = h(
          "button",
          { role: multi ? "menuitemcheckbox" : "menuitemradio", class: "menu-item", "aria-checked": String(isOn(menu, value)), "data-focus-key": `filter-menu:${value}`, on: { click } },
          typeof text === "string" ? h("span", "menu-label", text) : text,
        );
        return b;
      }));
      popup.replaceChildren(...(options.length > 0 ? itemButtons : [h("p", "menu-empty", menu.empty)]));
      // Its rows make its size. A menu that is open stays where the person points at it, unless its
      // new rows run out of the window (P2-FIX-50).
      const box = popup.getBoundingClientRect();
      if (!placed || box.bottom > window.innerHeight - 8 || box.right > window.innerWidth - 8) placeMenu(popup, anchor);
      placed = true;
      // The focus stays on its option, also when another one came before it. When it is gone, the one
      // in its place takes the focus.
      restoreFocus(popup, focus);
      if (focused >= 0 && nothingFocused()) itemButtons.at(Math.min(focused, itemButtons.length - 1))?.focus({ preventScroll: true });
      popup.scrollTop = at;
    };

    document.body.append(popup);

    const stopWatch = watchMenu(popup, itemButtons, [anchor], closeMenu);

    // The popup lives on document.body like every panel: register it so leaving the room closes
    // it too (P2-FIX-05).
    const unregister = registerPanel(closeMenu);
    open = {
      close: () => {
        unregister();
        anchor.setAttribute("aria-expanded", "false");
        popup.remove();
        stopWatch();
        focusOr(anchor, fallbackFocus);
      },
      rebuild: fill,
    };
    fill();
    itemButtons[0]?.focus();
  }

  // openSheet opens the phone's filter sheet (P2-19b, P2-FIX-53): a full-screen drawer with the
  // search field and every choice as a chip, so nothing opens over it. The drawer (ui/drawer.ts)
  // keeps Tab inside, makes the board inert and closes the sheet with the page. The sheet is built
  // for each opening; opener gets the focus back.
  function openSheet(opener: HTMLElement): void {
    if (!isPhoneLayout() || sheet !== null) return;
    const id = `${barId}-sheet`;
    const title = h("h2", { id: `${id}-title`, class: "filter-sheet-title" }, "Filters");
    const clearAll = textButton("Clear all", "filter-sheet-clear secondary-button", () => {
      field.value = "";
      closeBtn.focus(); // the pressed button is disabled with the last filter
      resetFilter();
    });
    const closeBtn = textButton("×", "filter-sheet-close icon-button", () => close(), undefined, "Close");
    const field = searchField();
    const choices = h("div", "filter-choices");
    const show = h("button", "filter-sheet-done");
    const panel = h(
      "div",
      { class: "filter-sheet", role: "dialog", "aria-labelledby": title.id },
      h("div", "filter-sheet-head", title, clearAll, closeBtn),
      field,
      choices,
      h("div", "filter-sheet-foot", show),
    );

    let chips: (() => void)[] = []; // each shows whether it is on
    let built = "";
    let counted = "";
    const refreshSheet = (): void => {
      for (const refreshChip of chips) refreshChip();
      const active = activeFilterCount(filter) > 0;
      clearAll.disabled = !active;
      const { shown } = o.visibleCount();
      const text = `Show ${countWords(shown, "card")}`;
      if (show.textContent !== text) show.textContent = text;
      // The status line of the bar is inert under the sheet, so the count is spoken here.
      const count = active ? showing() : "";
      if (count !== "" && count !== counted) announce(count);
      counted = count;
    };
    // rebuild makes the chips again when a member or a label changed, and only then: a chip that is
    // being pressed must stay.
    const rebuild = (): void => {
      const all = menus.map((menu) => menu.options());
      const next = JSON.stringify(all);
      if (next !== built) {
        built = next;
        const focus = captureFocus(choices);
        clear(choices);
        chips = [];
        menus.forEach((menu, i) => {
          const row = h("div", "filter-chips");
          for (const option of all[i] ?? []) {
            const [value] = option;
            if (value === "any") continue; // no chip pressed means "Any"
            const b = textButton(face(option), "filter-chip secondary-button", () => {
              // A pressed chip of one value goes back to "Any".
              pick(menu, !several(menu) && isOn(menu, value) ? "any" : value);
              commit();
            }, `filter:${menu.kind}:${value}`);
            chips.push(() => b.setAttribute("aria-pressed", String(isOn(menu, value))));
            row.append(b);
          }
          if (all[i]?.length === 0) row.append(h("p", "hint", menu.empty));
          const heading = h("h3", { id: `${id}-${menu.kind}`, class: "filter-choice-title" }, menu.label);
          choices.append(h("div", { role: "group", "aria-labelledby": heading.id }, heading, row));
        });
        restoreFocus(choices, focus);
      }
      refreshSheet();
    };

    const onKeyDown = (ev: KeyboardEvent): void => {
      // A question over the sheet ("Leave this room?") answers Escape itself.
      if (ev.key !== "Escape" || layerAbove()) return;
      ev.preventDefault();
      close();
    };
    const close = (): void => {
      if (sheet === null) return;
      sheet = null;
      stopKeys();
      closeDrawer();
      focusOr(opener, fallbackFocus);
    };
    show.addEventListener("click", close);
    const stopKeys = listen(document, "keydown", onKeyDown, true);
    sheet = { close, refresh: refreshSheet, rebuild };
    rebuild();
    const closeDrawer = openDrawer(panel, close);
    // Not the search field: it would bring the keyboard up over the choices.
    closeBtn.focus();
  }

  function closeMenu(): void {
    const c = open;
    if (c === null) return;
    open = null;
    c.close();
  }

  // commit tells the board about the new state and refreshes the bar's own labels.
  function commit(): void {
    o.onChange({ filter: structuredClone(filter), sort });
    refresh();
  }

  function showing(): string {
    const { shown, total } = o.visibleCount();
    return shown === 0 ? "No cards match" : `Showing ${shown} of ${total} cards`;
  }

  function refresh(): void {
    menus.forEach(({ field, label }, i) => {
      const now = filter[field];
      const n = Array.isArray(now) ? now.length : Number(now !== "any");
      const b = buttons[i];
      if (b !== undefined) b.textContent = n > 0 ? `${label} (${n})` : label;
      b?.classList.toggle("is-active", n > 0);
    });
    const count = activeFilterCount(filter);
    const active = count > 0;
    clearBtn.style.display = active ? "" : "none";
    // The status line is a live region and refresh runs with every board change: the text is
    // written only when it differs, because writing the same words again makes a screen reader read
    // them again (P2-FIX-28).
    const text = active ? showing() : "";
    if (status.textContent !== text) status.textContent = text;
    edit.hidden = lineClear.hidden = !active || !isPhoneLayout();
    sheet?.refresh();
  }

  // update refreshes the member and label lists (new or renamed members, new labels) without
  // closing an open menu.
  function update(next: BoardState): void {
    state = next;
    refresh();
    if (open !== null) open.rebuild();
    sheet?.rebuild();
  }

  applyLayout();
  return {
    el,
    update,
    clear: resetFilter,
    openSheet,
    activeCount: () => activeFilterCount(filter),
    setSort: (next) => {
      if (next === sort) return;
      sort = next;
      sortSelect.value = next;
      commit();
    },
    // destroy detaches the layout listener and an open menu when the board goes away (P2-19b).
    destroy: () => {
      stopLayout();
      closeMenu();
      sheet?.close();
    },
  };
}
