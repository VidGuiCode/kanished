// The filter bar (P2-14, FR-BOARD-06/FR-BOARD-07): a debounced text search, dropdown menus for
// assignee, label, priority, due date and blocked state, a sort select, "Clear filters" and a
// status line. Everything runs locally on the decrypted board; the bar never mutates the
// session's state and hands every change to onChange as fresh values. On a phone the bar has no
// row of its own (P2-FIX-39): the header's menu opens the filter sheet and sets the sort, and the
// bar shows only its status line while a filter is on.
import { memberIdsSorted } from "./members";
import { sortedLabels } from "../model/labels";
import { memberLabel } from "../model/derived";
import { activeFilterCount } from "../model/filter";
import type { BlockedFilter, CardFilter, CardSort, DueFilter } from "../model/filter";
import type { BoardState, LabelColor, Priority } from "../model/types";
import type { RoomSession } from "../room/session";
import { clear, h } from "../ui/dom";
import { registerPanel } from "../ui/panels";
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

type MenuKind = "assignee" | "label" | "priority" | "due" | "blocked";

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
  },
): {
  el: HTMLElement;
  update: (state: BoardState) => void;
  clear: () => void;
  // openSheet opens the phone's filter sheet; returnFocus gets the focus when the sheet closes.
  openSheet: (returnFocus: HTMLElement) => void;
  activeCount: () => number; // how many filters are on
  setSort: (sort: CardSort) => void;
  destroy: () => void;
} {
  const barId = `filter-bar-${String(++barSeq)}`;
  let state = session.state;
  const filter: CardFilter = {
    text: o.initial.filter.text,
    assignees: [...o.initial.filter.assignees],
    labels: [...o.initial.filter.labels],
    priorities: [...o.initial.filter.priorities],
    due: o.initial.filter.due,
    blocked: o.initial.filter.blocked,
  };
  let sort: CardSort = o.initial.sort;

  const el = h("div", { class: "filter-bar", role: "search" });
  const search = h("input", {
    type: "search",
    class: "filter-search",
    "aria-label": "Filter cards",
    placeholder: "Filter cards…",
  });
  search.value = filter.text;
  let debounce = 0;
  search.addEventListener("input", () => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      filter.text = search.value;
      commit();
    }, DEBOUNCE_MS);
  });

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
  // The phone layout (P2-19b) moves this group into a sheet behind one "Filters (N)" button; the
  // controls are the same nodes either way, so no listener is lost and nothing is duplicated.
  const groups = h("div", { class: "filter-groups" });
  groups.append(
    search,
    mkButton("assignee", "Assignee"),
    mkButton("label", "Label"),
    mkButton("priority", "Priority"),
    mkButton("due", "Due"),
    mkButton("blocked", "Blocked"),
  );
  el.append(groups);

  const sortSelect = h("select", { class: "filter-sort-select", "aria-label": "Sort cards" });
  for (const [value, label] of [
    ["manual", "Manual order"],
    ["priority", "Priority"],
    ["due", "Due date"],
  ] as [CardSort, string][]) {
    const opt = h("option", { value }, label);
    if (value === sort) opt.selected = true;
    sortSelect.append(opt);
  }
  sortSelect.addEventListener("change", () => {
    sort = sortSelect.value as CardSort;
    commit();
  });
  const sortLabel = h("label", { class: "filter-sort" }, "Sort", sortSelect);
  el.append(sortLabel);

  const clearBtn = h("button", { type: "button", class: "filter-clear" }, "Clear filters");
  // resetFilter empties the filter but keeps the sort (OQ-04 decision).
  const resetFilter = (): void => {
    filter.text = "";
    filter.assignees = [];
    filter.labels = [];
    filter.priorities = [];
    filter.due = "any";
    filter.blocked = "any";
    search.value = "";
    window.clearTimeout(debounce);
    commit();
  };
  clearBtn.addEventListener("click", resetFilter);
  groups.append(clearBtn);

  const status = h("span", { class: "filter-status", role: "status" });
  el.append(status);

  // The phone sheet: the search field and the five filter menus stacked in a full-screen sheet
  // with "Clear filters" and "Done" (P2-19b). "Filters" in the header's menu opens it (P2-FIX-39).
  const sheet = h("div", { class: "filter-sheet", role: "dialog", "aria-label": "Filters", hidden: true });
  const done = h("button", { type: "button", class: "filter-sheet-done" }, "Done");
  // The control that opened the sheet: it gets the focus back.
  let sheetOpener: HTMLElement | null = null;

  const setSheetOpen = (open: boolean): void => {
    sheet.hidden = !open;
    if (open) {
      search.focus();
      return;
    }
    const opener = sheetOpener;
    sheetOpener = null;
    if (opener !== null && opener.isConnected) opener.focus();
  };
  done.addEventListener("click", () => setSheetOpen(false));
  // The sheet is a dialog on the phone layout: Escape closes it and Tab stays inside it (P2-REVIEW).
  sheet.addEventListener("keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === "Escape") {
      ke.preventDefault();
      setSheetOpen(false);
      return;
    }
    if (ke.key !== "Tab") return;
    const items = Array.from(sheet.querySelectorAll<HTMLElement>("input, select, button")).filter(
      (e) => !e.hasAttribute("disabled") && e.offsetParent !== null,
    );
    if (items.length === 0) return;
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    if (ke.shiftKey && document.activeElement === first) {
      ke.preventDefault();
      last.focus();
    } else if (!ke.shiftKey && document.activeElement === last) {
      ke.preventDefault();
      first.focus();
    }
  });

  // applyLayout follows the phone layout: the group sits in the sheet on a phone and inline in the
  // bar otherwise.
  const applyLayout = (): void => {
    const phone = isPhoneLayout();
    el.classList.toggle("is-phone", phone);
    if (phone) {
      if (!sheet.contains(groups)) sheet.append(groups, done);
      if (!el.contains(sheet)) el.append(sheet);
    } else {
      if (!sheet.hidden) setSheetOpen(false);
      if (!el.contains(groups)) el.insertBefore(groups, sortLabel);
      sheet.remove();
    }
  };
  const stopLayout = onLayoutChange(applyLayout);

  // One entry of a menu: value is the assignee/label/priority id or the due/blocked value.
  type Entry = {
    value: string;
    label: string;
    chip?: boolean; // label entries render a chip next to the name
    checked: () => boolean;
    onToggle: () => void; // checkbox entries: toggle, keep the menu open
    onPick: () => void; // radio entries: set the value and close
  };

  function entries(kind: MenuKind): { multi: boolean; list: Entry[]; empty?: string } {
    switch (kind) {
      case "assignee":
        return {
          multi: true,
          list: [
            {
              value: "none",
              label: "Unassigned",
              checked: () => filter.assignees.includes("none"),
              onToggle: () => toggleIn(filter.assignees, "none"),
              onPick: () => {},
            },
            {
              value: "ai",
              label: "Any agent (@ai)",
              checked: () => filter.assignees.includes("ai"),
              onToggle: () => toggleIn(filter.assignees, "ai"),
              onPick: () => {},
            },
            ...memberIdsSorted(session).map((id): Entry => {
              return {
                value: id,
                label: memberLabel(state, id, session.isRevoked),
                checked: () => filter.assignees.includes(id),
                onToggle: () => toggleIn(filter.assignees, id),
                onPick: () => {},
              };
            }),
          ],
        };
      case "label": {
        const labels = sortedLabels(state);
        if (labels.length === 0) return { multi: true, list: [], empty: "No labels yet." };
        return {
          multi: true,
          list: labels.map((l): Entry => {
            return {
              value: l.labelId,
              label: l.name,
              chip: true,
              checked: () => filter.labels.includes(l.labelId),
              onToggle: () => toggleIn(filter.labels, l.labelId),
              onPick: () => {},
            };
          }),
        };
      }
      case "priority":
        return {
          multi: true,
          list: PRIORITY_ORDER.map((p): Entry => {
            return {
              value: p,
              label: p[0]!.toUpperCase() + p.slice(1),
              checked: () => filter.priorities.includes(p),
              onToggle: () => toggleIn(filter.priorities, p),
              onPick: () => {},
            };
          }),
        };
      case "due":
        return {
          multi: false,
          list: DUE_OPTIONS.map((d): Entry => {
            return {
              value: d.value,
              label: d.label,
              checked: () => filter.due === d.value,
              onToggle: () => {},
              onPick: () => {
                filter.due = d.value;
              },
            };
          }),
        };
      case "blocked":
        return {
          multi: false,
          list: BLOCKED_OPTIONS.map((b): Entry => {
            return {
              value: b.value,
              label: b.label,
              checked: () => filter.blocked === b.value,
              onToggle: () => {},
              onPick: () => {
                filter.blocked = b.value;
              },
            };
          }),
        };
    }
  }

  function openMenuFor(kind: MenuKind, anchor: HTMLButtonElement): void {
    closeMenu();
    anchor.setAttribute("aria-expanded", "true");
    const popup = h(
      "div",
      { class: "menu filter-menu", role: "menu", id: `${barId}-menu-${kind}` },
    );
    const itemButtons: HTMLButtonElement[] = [];

    const fill = (): void => {
      const focused = itemButtons.indexOf(document.activeElement as HTMLButtonElement);
      clear(popup);
      itemButtons.length = 0;
      const { multi, list, empty } = entries(kind);
      if (empty !== undefined && list.length === 0) {
        popup.append(h("p", { class: "menu-empty" }, empty));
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
        if (multi) {
          b.addEventListener("click", () => {
            e.onToggle();
            b.setAttribute("aria-checked", String(e.checked()));
            commit();
          });
        } else {
          b.addEventListener("click", () => {
            e.onPick();
            closeMenu();
            commit();
          });
        }
        itemButtons.push(b);
        popup.append(b);
      }
      const restore = focused >= 0 ? itemButtons[focused] : null;
      if (restore !== null && restore !== undefined && popup.isConnected) restore.focus();
    };

    document.body.append(popup);
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 8));
    popup.style.left = `${left + window.scrollX}px`;
    popup.style.top = `${rect.bottom + window.scrollY + 4}px`;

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
      const enabled = itemButtons.filter((b) => !b.disabled);
      if (enabled.length === 0) return;
      const idx = enabled.indexOf(document.activeElement as HTMLButtonElement);
      if (ke.key === "ArrowDown") {
        ke.preventDefault();
        enabled[(idx + 1 + enabled.length) % enabled.length]?.focus();
      } else if (ke.key === "ArrowUp") {
        ke.preventDefault();
        enabled[(idx - 1 + enabled.length) % enabled.length]?.focus();
      } else if (ke.key === "Home") {
        ke.preventDefault();
        enabled[0]?.focus();
      } else if (ke.key === "End") {
        ke.preventDefault();
        enabled[enabled.length - 1]?.focus();
      }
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
        anchor.focus();
      },
      rebuild: fill,
    };
    fill();
    itemButtons[0]?.focus();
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

  function toggleIn(list: string[], value: string): void {
    const i = list.indexOf(value);
    if (i >= 0) list.splice(i, 1);
    else list.push(value);
  }

  // commit tells the board about the new state and refreshes the bar's own labels.
  function commit(): void {
    o.onChange({
      filter: {
        text: filter.text,
        assignees: [...filter.assignees],
        labels: [...filter.labels],
        priorities: [...filter.priorities],
        due: filter.due,
        blocked: filter.blocked,
      },
      sort,
    });
    refresh();
  }

  function refresh(): void {
    const set = (kind: MenuKind, label: string, n: number): void => {
      const b = buttons.get(kind);
      if (b === undefined) return;
      b.textContent = n > 0 ? `${label} (${n})` : label;
      b.classList.toggle("is-active", n > 0);
    };
    set("assignee", "Assignee", filter.assignees.length);
    set("label", "Label", filter.labels.length);
    set("priority", "Priority", filter.priorities.length);
    set("due", "Due", filter.due === "any" ? 0 : 1);
    set("blocked", "Blocked", filter.blocked === "any" ? 0 : 1);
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
  }

  // update refreshes the member and label lists (new or renamed members, new labels) without
  // closing an open menu.
  function update(next: BoardState): void {
    state = next;
    refresh();
    if (open !== null) open.rebuild();
  }

  applyLayout();
  refresh();
  return {
    el,
    update,
    clear: resetFilter,
    openSheet: (returnFocus) => {
      if (!isPhoneLayout() || !sheet.hidden) return;
      sheetOpener = returnFocus;
      setSheetOpen(true);
    },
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
    },
  };
}
