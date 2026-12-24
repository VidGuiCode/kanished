// The filter bar (P2-14, FR-BOARD-06/FR-BOARD-07): a debounced text search, dropdown menus for
// assignee, label, priority, due date and blocked state, a sort select, "Clear filters" and a
// status line. Everything runs locally on the decrypted board; the bar never mutates the
// session's state and hands every change to onChange as fresh values. On a phone the bar has no
// row of its own (P2-FIX-39): the header's menu opens the filter sheet and sets the sort, and the
// bar shows only its status line, with "Edit" and "Clear", while a filter is on.
import { memberIdsSorted } from "./members";
import { sortedLabels } from "../model/labels";
import { memberLabel } from "../model/derived";
import { activeFilterCount, emptyFilter } from "../model/filter";
import type { BlockedFilter, CardFilter, CardSort, DueFilter } from "../model/filter";
import type { BoardState, LabelColor, Priority } from "../model/types";
import type { RoomSession } from "../room/session";
import { announce } from "../ui/announce";
import { clear, h } from "../ui/dom";
import { openDrawer } from "../ui/drawer";
import { captureFocus, focusOr, restoreFocus } from "../ui/focus-keep";
import { moveInMenu, placeMenu } from "../ui/menu";
import { layerAbove, registerPanel } from "../ui/panels";
import { renderLabelChip } from "../ui/label-chip";
import { isPhoneLayout, onLayoutChange } from "../ui/media";

const DEBOUNCE_MS = 150;
const PRIORITY_ORDER: Priority[] = ["urgent", "high", "medium", "low", "none"];
const DUE_OPTIONS: { value: DueFilter; label: string }[] = [
  { value: "any", label: "Any" },
  { value: "overdue", label: "Overdue" },
  { value: "week", label: "This week" },
  { value: "none", label: "No due date" },
];
const BLOCKED_OPTIONS: { value: BlockedFilter; label: string }[] = [
  { value: "any", label: "Any" },
  { value: "blocked", label: "Blocked" },
  { value: "unblocked", label: "Not blocked" },
];

export const SORT_LABELS: Record<CardSort, string> = { manual: "Manual order", priority: "Priority", due: "Due date" };

type MenuKind = "assignee" | "label" | "priority" | "due" | "blocked";
const KINDS: [MenuKind, string][] = [
  ["assignee", "Assignee"],
  ["label", "Label"],
  ["priority", "Priority"],
  ["due", "Due"],
  ["blocked", "Blocked"],
];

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
  const search = h("input", {
    type: "search",
    class: "filter-search",
    "aria-label": "Filter cards",
    placeholder: "Filter cards…",
  });
  search.value = filter.text;
  let debounce = 0;
  const onSearchInput = (field: HTMLInputElement): void => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      filter.text = field.value;
      search.value = field.value; // the sheet has a field of its own
      commit();
    }, DEBOUNCE_MS);
  };
  search.addEventListener("input", () => onSearchInput(search));

  const buttons = new Map<MenuKind, HTMLButtonElement>();
  const mkButton = (kind: MenuKind, label: string): HTMLButtonElement => {
    const b = h(
      "button",
      {
        type: "button",
        class: "filter-menu-button",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-controls": `${barId}-menu-${kind}`,
      },
      label,
    );
    b.addEventListener("click", () => openMenuFor(kind, b));
    buttons.set(kind, b);
    return b;
  };
  // The controls of the desktop layout. A phone hides them and has the filter sheet (openSheet).
  const groups = h("div", { class: "filter-groups" });
  groups.append(
    search,
    ...KINDS.map(([kind, label]) => mkButton(kind, label)),
  );
  el.append(groups);

  const sortSelect = h("select", { class: "filter-sort-select", "aria-label": "Sort cards" });
  for (const [value, label] of Object.entries(SORT_LABELS)) sortSelect.append(h("option", { value }, label));
  sortSelect.value = sort;
  sortSelect.addEventListener("change", () => {
    sort = sortSelect.value as CardSort;
    commit();
  });
  const sortLabel = h("label", { class: "filter-sort" }, "Sort", sortSelect);
  el.append(sortLabel);

  const clearBtn = h("button", { type: "button", class: "filter-clear" }, "Clear filters");
  // resetFilter empties the filter but keeps the sort (OQ-04 decision).
  const resetFilter = (): void => {
    Object.assign(filter, emptyFilter());
    search.value = "";
    window.clearTimeout(debounce);
    commit();
  };
  clearBtn.addEventListener("click", resetFilter);
  groups.append(clearBtn);

  const status = h("span", { class: "filter-status", role: "status" });
  el.append(status);

  // The phone's line under the header while a filter is on: the status with "Edit" and "Clear"
  // (P2-FIX-53). Both buttons go with the last filter, so the focus moves on to the menu button.
  const edit = h(
    "button",
    { type: "button", class: "filter-edit secondary-button compact-button", "aria-label": "Edit filters" },
    "Edit",
  );
  edit.addEventListener("click", () => openSheet(edit));
  const lineClear = h(
    "button",
    { type: "button", class: "filter-line-clear secondary-button compact-button", "aria-label": "Clear filters" },
    "Clear",
  );
  lineClear.addEventListener("click", () => {
    resetFilter();
    focusOr(null, fallbackFocus);
  });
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

  // One entry of a menu: value is the assignee/label/priority id or the due/blocked value.
  type Entry = {
    value: string;
    label: string;
    chip?: boolean; // label entries render a chip next to the name
    checked: () => boolean;
    pick: () => void; // a checkbox entry toggles its value, a radio entry sets it
  };

  // anyOf makes the checkbox entries of a filter that holds a list: values are pairs of value and label.
  function anyOf(field: "assignees" | "labels" | "priorities", values: [string, string][], chip = false): Entry[] {
    const list = (): string[] => filter[field];
    return values.map(([value, label]) => ({
      value,
      label,
      chip,
      checked: () => list().includes(value),
      pick: () => {
        const i = list().indexOf(value);
        if (i >= 0) list().splice(i, 1);
        else list().push(value);
      },
    }));
  }

  // oneOf makes the radio entries of a filter that holds one value.
  function oneOf<K extends "due" | "blocked">(field: K, options: { value: CardFilter[K]; label: string }[]): Entry[] {
    return options.map(({ value, label }) => ({
      value,
      label,
      checked: () => filter[field] === value,
      pick: () => {
        filter[field] = value;
      },
    }));
  }

  function entries(kind: MenuKind): { multi: boolean; list: Entry[]; empty?: string } {
    switch (kind) {
      case "assignee": {
        const members = memberIdsSorted(session).map((id): [string, string] => [id, memberLabel(state, id, session.isRevoked)]);
        return { multi: true, list: anyOf("assignees", [["none", "Unassigned"], ["ai", "Any agent (@ai)"], ...members]) };
      }
      case "label":
        return { multi: true, list: anyOf("labels", sortedLabels(state).map((l) => [l.labelId, l.name]), true), empty: "No labels yet." };
      case "priority":
        return { multi: true, list: anyOf("priorities", PRIORITY_ORDER.map((p) => [p, p[0]!.toUpperCase() + p.slice(1)])) };
      case "due":
        return { multi: false, list: oneOf("due", DUE_OPTIONS) };
      case "blocked":
        return { multi: false, list: oneOf("blocked", BLOCKED_OPTIONS) };
    }
  }

  // entriesKey changes when an option would look different: its value, its name or its colour.
  function entriesKey(list: Entry[]): string {
    return JSON.stringify(list.map((e) => [e.value, e.label, e.chip === true ? labelColorOf(e.value) : ""]));
  }

  function openMenuFor(kind: MenuKind, anchor: HTMLButtonElement): void {
    closeMenu();
    anchor.setAttribute("aria-expanded", "true");
    const popup = h(
      "div",
      { class: "menu filter-menu", role: "menu", id: `${barId}-menu-${kind}` },
    );
    const itemButtons: HTMLButtonElement[] = [];
    let values: string[] = []; // what each of them stands for
    let placed = false;
    let built: string | null = null;

    // fill makes the options again when a member or a label changed, and only then: an option that
    // is being pressed must stay, or a change by someone else takes the click away (P2-FIX-57).
    const fill = (): void => {
      const { multi, list, empty } = entries(kind);
      const next = entriesKey(list);
      if (next === built) return;
      built = next;
      const focused = itemButtons.indexOf(document.activeElement as HTMLButtonElement);
      const focusedValue = values[focused];
      const at = popup.scrollTop;
      clear(popup);
      itemButtons.length = 0;
      values = list.map((e) => e.value);
      if (empty !== undefined && list.length === 0) {
        popup.append(h("p", { class: "menu-empty" }, empty));
        placeMenu(popup, anchor);
        return;
      }
      for (const e of list) {
        const b = h(
          "button",
          {
            type: "button",
            role: multi ? "menuitemcheckbox" : "menuitemradio",
            class: "menu-item",
          },
          e.chip === true ? renderLabelChip({ name: e.label, color: labelColorOf(e.value) }) : h("span", { class: "menu-label" }, e.label),
        );
        b.setAttribute("aria-checked", String(e.checked()));
        b.addEventListener("click", () => {
          e.pick();
          if (multi) b.setAttribute("aria-checked", String(e.checked()));
          else closeMenu();
          commit();
        });
        itemButtons.push(b);
        popup.append(b);
      }
      // Its rows make its size. A menu that is open stays where the person points at it, unless its
      // new rows run out of the window (P2-FIX-50).
      const box = popup.getBoundingClientRect();
      if (!placed || box.bottom > window.innerHeight - 8 || box.right > window.innerWidth - 8) placeMenu(popup, anchor);
      placed = true;
      // The focus stays on its option, also when another one came before it. When it is gone, the one
      // in its place takes the focus.
      const again = focusedValue === undefined ? -1 : values.indexOf(focusedValue);
      const restore = focused >= 0 ? itemButtons[again >= 0 ? again : Math.min(focused, itemButtons.length - 1)] : null;
      if (restore !== null && restore !== undefined && popup.isConnected) restore.focus({ preventScroll: true });
      popup.scrollTop = at;
    };

    document.body.append(popup);

    const onDocDown = (ev: Event): void => {
      const t = ev.target as Node | null;
      if (t !== null && (popup.contains(t) || anchor.contains(t))) return;
      closeMenu();
    };
    const onKeyDown = (ev: Event): void => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Escape") {
        ke.preventDefault();
        closeMenu();
        return;
      }
      if (ke.key === "Tab") {
        closeMenu(); // the focus is on the filter's button again and moves on from there
        return;
      }
      moveInMenu(ke, itemButtons);
    };
    document.addEventListener("pointerdown", onDocDown, true);
    document.addEventListener("keydown", onKeyDown, true);

    // The popup lives on document.body like every panel: register it so leaving the room closes
    // it too (P2-FIX-05).
    const unregister = registerPanel(closeMenu);
    open = {
      close: () => {
        unregister();
        anchor.setAttribute("aria-expanded", "false");
        popup.remove();
        document.removeEventListener("pointerdown", onDocDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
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
    const clearAll = h("button", { type: "button", class: "filter-sheet-clear secondary-button" }, "Clear all");
    const closeBtn = h("button", { type: "button", class: "filter-sheet-close icon-button", "aria-label": "Close" }, "×");
    const field = h("input", {
      type: "search",
      class: "filter-search",
      "aria-label": "Filter cards",
      placeholder: "Filter cards…",
    });
    field.value = filter.text;
    field.addEventListener("input", () => onSearchInput(field));
    const choices = h("div", { class: "filter-choices" });
    const show = h("button", { type: "button", class: "filter-sheet-done" });
    const panel = h(
      "div",
      { class: "filter-sheet", role: "dialog", "aria-labelledby": title.id },
      h("div", { class: "filter-sheet-head" }, title, clearAll, closeBtn),
      field,
      choices,
      h("div", { class: "filter-sheet-foot" }, show),
    );

    let chips: { button: HTMLButtonElement; checked: () => boolean }[] = [];
    let built = "";
    let counted = "";
    const refreshSheet = (): void => {
      for (const c of chips) c.button.setAttribute("aria-pressed", String(c.checked()));
      const active = activeFilterCount(filter) > 0;
      clearAll.disabled = !active;
      const { shown, total } = o.visibleCount();
      const text = `Show ${String(shown)} ${shown === 1 ? "card" : "cards"}`;
      if (show.textContent !== text) show.textContent = text;
      // The status line of the bar is inert under the sheet, so the count is spoken here. The board
      // itself says that no card matches.
      const count = active && shown > 0 ? `Showing ${String(shown)} of ${String(total)} cards` : "";
      if (count !== "" && count !== counted) announce(count);
      counted = count;
    };
    // rebuild makes the chips again when a member or a label changed, and only then: a chip that is
    // being pressed must stay.
    const rebuild = (): void => {
      const groups = KINDS.map(([kind, label]) => ({ kind, label, ...entries(kind) }));
      const next = groups.map((g) => entriesKey(g.list)).join("\n");
      if (next !== built) {
        built = next;
        const focus = captureFocus(choices);
        clear(choices);
        chips = [];
        for (const g of groups) {
          const row = h("div", { class: "filter-chips" });
          for (const e of g.list) {
            if (e.value === "any") continue; // no chip pressed means "Any"
            const b = h(
              "button",
              { type: "button", class: "filter-chip secondary-button", "data-focus-key": `filter:${g.kind}:${e.value}` },
              e.chip === true ? renderLabelChip({ name: e.label, color: labelColorOf(e.value) }) : e.label,
            );
            b.addEventListener("click", () => {
              // A pressed chip of one value goes back to "Any".
              const entry = !g.multi && e.checked() ? g.list.find((x) => x.value === "any") : e;
              entry?.pick();
              commit();
            });
            chips.push({ button: b, checked: e.checked });
            row.append(b);
          }
          if (g.list.length === 0) row.append(h("p", { class: "hint" }, g.empty ?? ""));
          const heading = h("h3", { id: `${id}-${g.kind}`, class: "filter-choice-title" }, g.label);
          choices.append(h("div", { class: "filter-choice", role: "group", "aria-labelledby": heading.id }, heading, row));
        }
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
      document.removeEventListener("keydown", onKeyDown, true);
      closeDrawer();
      focusOr(opener, fallbackFocus);
    };
    clearAll.addEventListener("click", () => {
      field.value = "";
      closeBtn.focus(); // the pressed button is disabled with the last filter
      resetFilter();
    });
    closeBtn.addEventListener("click", close);
    show.addEventListener("click", close);
    document.addEventListener("keydown", onKeyDown, true);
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

  function labelColorOf(labelId: string): LabelColor {
    return state.labels[labelId]?.color ?? "gray";
  }

  // commit tells the board about the new state and refreshes the bar's own labels.
  function commit(): void {
    o.onChange({ filter: structuredClone(filter), sort });
    refresh();
  }

  function refresh(): void {
    const counts: Record<MenuKind, number> = {
      assignee: filter.assignees.length,
      label: filter.labels.length,
      priority: filter.priorities.length,
      due: filter.due === "any" ? 0 : 1,
      blocked: filter.blocked === "any" ? 0 : 1,
    };
    for (const [kind, label] of KINDS) {
      const n = counts[kind];
      const b = buttons.get(kind);
      if (b === undefined) continue;
      b.textContent = n > 0 ? `${label} (${n})` : label;
      b.classList.toggle("is-active", n > 0);
    }
    const count = activeFilterCount(filter);
    const active = count > 0;
    clearBtn.style.display = active ? "" : "none";
    // The status line is a live region and refresh runs with every board change: the text is
    // written only when it differs, because writing the same words again makes a screen reader read
    // them again (P2-FIX-28).
    let text = "";
    if (active) {
      const { shown, total } = o.visibleCount();
      text = `Showing ${shown} of ${total} cards`;
    }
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
