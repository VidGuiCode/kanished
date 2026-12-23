// The filter bar (P2-14): debounced search, menus, counts, Clear filters, status text, update.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderFilterBar } from "./filter-bar";
import { emptyFilter } from "../model/filter";
import type { CardFilter, CardSort } from "../model/filter";
import { makeFakeSession, makeState, stubMediaQuery } from "../testutil/fakes";
import type { BoardState } from "../model/types";
import { confirmDialog } from "../ui/dialog";
import { closeAllPanels } from "../ui/panels";

const ROOM = "FILTERBARTEST1";

function barState(): BoardState {
  const s = makeState();
  s.members = {
    memberAna001: { name: "Ana", kind: "human" },
    memberBob001: { name: "Bob", kind: "human" },
  };
  s.labels = {
    lbl00000001: { name: "bug", color: "red" },
    lbl00000002: { name: "ui", color: "blue" },
  };
  return s;
}

function mkBar(o?: { initial?: { filter: CardFilter; sort: CardSort } }) {
  const session = makeFakeSession(barState(), "edit");
  (session as { roomId: string }).roomId = ROOM;
  const onChange = vi.fn();
  const bar = renderFilterBar(session, {
    initial: o?.initial ?? { filter: emptyFilter(), sort: "manual" },
    onChange,
    visibleCount: () => ({ shown: 3, total: 10 }),
  });
  document.body.append(bar.el);
  return { session, onChange, bar };
}

function button(bar: HTMLElement, label: string): HTMLButtonElement {
  // matches "Label" and "Label (2)" — the counted form once options are chosen
  return Array.from(bar.querySelectorAll(".filter-menu-button")).find(
    (b) => b.textContent === label || b.textContent?.startsWith(`${label} (`),
  ) as HTMLButtonElement;
}

afterEach(() => {
  closeAllPanels(); // an open filter sheet
  vi.unstubAllGlobals();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); // close any open menu
  document.body.replaceChildren();
  sessionStorage.clear();
});

describe("renderFilterBar", () => {
  it("typing updates the filter after the 150 ms debounce, not before", () => {
    vi.useFakeTimers();
    try {
      const { onChange, bar } = mkBar();
      const search = bar.el.querySelector(".filter-search") as HTMLInputElement;
      search.value = "login";
      search.dispatchEvent(new Event("input"));
      expect(onChange).not.toHaveBeenCalled();
      vi.advanceTimersByTime(150);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0]![0].filter.text).toBe("login");
      expect(bar.el.querySelector(".filter-status")?.textContent).toBe("Showing 3 of 10 cards");
    } finally {
      vi.useRealTimers();
    }
  });

  it("menus open with a click and close on Escape, returning the focus to their button", () => {
    const { bar } = mkBar();
    const assigneeBtn = button(bar.el, "Assignee");
    assigneeBtn.click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(menu).not.toBeNull();
    expect(menu.getAttribute("role")).toBe("menu");
    expect(assigneeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(menu.querySelector('[aria-checked="true"]')).toBeNull();
    expect(document.activeElement).toBe(menu.querySelector("button")); // first item focused
    expect(document.activeElement?.textContent).toBe("Unassigned");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector(".filter-menu")).toBeNull();
    expect(assigneeBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(assigneeBtn);
  });

  it("checkbox menus toggle, stay open, show their count on the button; radios close", () => {
    const { onChange, bar } = mkBar();
    const labelBtn = button(bar.el, "Label");
    labelBtn.click();
    let menu = document.querySelector(".filter-menu") as HTMLElement;
    const items = Array.from(menu.querySelectorAll("button")) as HTMLButtonElement[];
    expect(items.map((b) => b.textContent)).toEqual(["bug", "ui"]);
    items[0]!.click(); // bug
    items[1]!.click(); // ui
    expect(menu.querySelectorAll('[aria-checked="true"]')).toHaveLength(2);
    expect(document.querySelector(".filter-menu")).not.toBeNull(); // checkboxes keep the menu open
    expect(labelBtn.textContent).toBe("Label (2)");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]![0].filter.labels).toEqual(["lbl00000001", "lbl00000002"]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    const dueBtn = button(bar.el, "Due");
    dueBtn.click();
    menu = document.querySelector(".filter-menu") as HTMLElement;
    const week = Array.from(menu.querySelectorAll("button")).find((b) => b.textContent === "This week") as HTMLButtonElement;
    week.click();
    expect(document.querySelector(".filter-menu")).toBeNull(); // radio picks close the menu
    expect(dueBtn.textContent).toBe("Due (1)");
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange.mock.calls[2]![0].filter.due).toBe("week");
  });

  it("the assignee menu lists Unassigned, Any agent, then the members", () => {
    const { bar } = mkBar();
    button(bar.el, "Assignee").click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(Array.from(menu.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
      "Unassigned",
      "Any agent (@ai)",
      "Ana", // memberLabel of memberAna001
      "Bob",
    ]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  it("a revoked agent stays in the assignee menu — cards can still be assigned to it — and is marked (P2-FIX-36)", () => {
    const { session, bar } = mkBar();
    session.state.members.tok_AAAAAAAAAAA = { name: "Claude local", kind: "agent" };
    session.revokedIds.add("tok_AAAAAAAAAAA");
    button(bar.el, "Assignee").click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(Array.from(menu.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
      "Unassigned",
      "Any agent (@ai)",
      "Ana",
      "Bob",
      "Claude local (revoked)",
    ]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  it("Clear filters resets the filter but keeps the sort", () => {
    const { onChange, bar } = mkBar();
    const select = bar.el.querySelector(".filter-sort-select") as HTMLSelectElement;
    select.value = "priority";
    select.dispatchEvent(new Event("change"));
    expect(onChange.mock.calls[0]![0].sort).toBe("priority");

    vi.useFakeTimers();
    try {
      const search = bar.el.querySelector(".filter-search") as HTMLInputElement;
      search.value = "login";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }
    const clearBtn = bar.el.querySelector(".filter-clear") as HTMLButtonElement;
    expect(clearBtn.style.display).not.toBe("none"); // visible while the filter is active
    clearBtn.click();
    const last = onChange.mock.calls[onChange.mock.calls.length - 1]![0];
    expect(last.filter).toEqual(emptyFilter());
    expect(last.sort).toBe("priority"); // the sort survives
    expect((bar.el.querySelector(".filter-search") as HTMLInputElement).value).toBe("");
    expect(select.value).toBe("priority");
    expect(bar.el.querySelector(".filter-status")?.textContent).toBe("");
    expect(clearBtn.style.display).toBe("none"); // hidden again
  });

  it("update adds a new label to the list of an open menu without closing it", () => {
    const { session, bar } = mkBar();
    delete session.state.labels["lbl00000002"]; // start with one label
    button(bar.el, "Label").click();
    let menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(Array.from(menu.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["bug"]);

    const withNew = session.state;
    withNew.labels["lbl00000003"] = { name: "docs", color: "green" };
    bar.update(withNew);
    menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(menu).not.toBeNull(); // still open
    expect(Array.from(menu.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["bug", "docs"]);
  });

  it("a change by someone else leaves the options of an open menu in place, so a press still counts (P2-FIX-57)", () => {
    const { bar, onChange } = mkBar();
    button(bar.el, "Label").click();
    const options = (): Element[] => Array.from(document.querySelectorAll(".filter-menu .menu-item"));
    const before = options();
    const next = barState();
    next.name = "Renamed by Bob";
    bar.update(next); // between the press and the release
    expect(options()).toEqual(before);
    options().forEach((o, i) => expect(o).toBe(before[i]));
    (before[0] as HTMLElement).click();
    expect(onChange.mock.calls.at(-1)?.[0].filter.labels).toEqual(["lbl00000001"]);
    // A new name is still shown.
    const renamed = barState();
    renamed.labels.lbl00000001 = { name: "defect", color: "red" };
    bar.update(renamed);
    expect(options()[0]?.textContent).toBe("defect");
    expect(options()[0]?.getAttribute("aria-checked")).toBe("true");
  });

  it("the focus stays on its option when another one comes before it (P2-FIX-58)", () => {
    const { bar } = mkBar();
    button(bar.el, "Label").click();
    const options = (): HTMLElement[] => Array.from(document.querySelectorAll(".filter-menu .menu-item"));
    options()[1]!.focus();
    expect(document.activeElement?.textContent).toBe("ui");
    const next = barState();
    next.labels = { lbl00000000: { name: "api", color: "green" }, ...next.labels };
    bar.update(next);
    expect(options().map((o) => o.textContent)).toEqual(["api", "bug", "ui"]);
    expect(document.activeElement?.textContent).toBe("ui");
    // Its option goes: the last one that is left takes the focus.
    delete next.labels.lbl00000002;
    bar.update({ ...next, labels: { ...next.labels } });
    expect(document.activeElement).toBe(options().at(-1));
  });

  it("an empty label list shows the empty state", () => {
    const { session, bar } = mkBar();
    session.state.labels = {};
    button(bar.el, "Label").click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    expect(menu.textContent).toBe("No labels yet.");
  });

  it("the status text shows the visible count while a filter is active, nothing otherwise", () => {
    const { bar } = mkBar();
    expect(bar.el.querySelector(".filter-status")?.textContent).toBe("");
    button(bar.el, "Blocked").click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    (Array.from(menu.querySelectorAll("button")).find((b) => b.textContent === "Blocked") as HTMLButtonElement).click();
    expect(bar.el.querySelector(".filter-status")?.textContent).toBe("Showing 3 of 10 cards");
    expect(button(bar.el, "Blocked").textContent).toBe("Blocked (1)");
  });

  it("a board change that leaves the count as it was does not write the status line again (P2-FIX-28)", () => {
    const { bar, session } = mkBar();
    button(bar.el, "Blocked").click();
    const menu = document.querySelector(".filter-menu") as HTMLElement;
    (Array.from(menu.querySelectorAll("button")).find((b) => b.textContent === "Blocked") as HTMLButtonElement).click();
    const status = bar.el.querySelector(".filter-status") as HTMLElement;
    expect(status.getAttribute("role")).toBe("status"); // a live region: every write is read out
    const written = status.firstChild;
    expect(written?.textContent).toBe("Showing 3 of 10 cards");

    // Another person changes the board twice. The count is the same, so the text node stays the
    // one that was written: a screen reader has nothing new to read.
    bar.update(session.state);
    bar.update(session.state);
    expect(status.firstChild).toBe(written);
    expect(status.textContent).toBe("Showing 3 of 10 cards");
  });

  const sheetEl = (): HTMLElement | null => document.querySelector<HTMLElement>(".filter-sheet");
  const chip = (label: string): HTMLButtonElement => {
    const found = Array.from(document.querySelectorAll<HTMLButtonElement>(".filter-chip")).find((b) => b.textContent === label);
    if (found === undefined) throw new Error(`no chip ${label}`);
    return found;
  };
  function openedSheet(o?: { initial?: { filter: CardFilter; sort: CardSort } }) {
    stubMediaQuery(true);
    const m = mkBar(o);
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    m.bar.openSheet(opener);
    return { ...m, opener, sheet: sheetEl() as HTMLElement };
  }

  it("on a phone every choice is a chip in the sheet, and nothing opens over it (P2-19b, P2-FIX-53)", () => {
    const { bar, opener, sheet, onChange } = openedSheet();
    // The bar has no button of its own: "Filters" is in the header's menu, which calls openSheet.
    expect(bar.el.classList.contains("is-phone")).toBe(true);
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.querySelector("h2")?.textContent).toBe("Filters");
    expect(bar.el.hasAttribute("inert")).toBe(true); // the page under it
    // The focus starts on Close: the search field would bring the keyboard up.
    expect(document.activeElement).toBe(sheet.querySelector(".filter-sheet-close"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");

    const groups = Array.from(sheet.querySelectorAll<HTMLElement>('[role="group"]'));
    expect(groups.map((g) => document.getElementById(g.getAttribute("aria-labelledby") ?? "")?.textContent)).toEqual([
      "Assignee",
      "Label",
      "Priority",
      "Due",
      "Blocked",
    ]);
    expect(groups.map((g) => Array.from(g.querySelectorAll("button")).map((b) => b.textContent))).toEqual([
      ["Unassigned", "Any agent (@ai)", "Ana", "Bob"],
      ["bug", "ui"],
      ["Urgent", "High", "Medium", "Low", "None"],
      ["Overdue", "This week", "No due date"],
      ["Blocked", "Not blocked"],
    ]);

    // Several of one group, one of Due; the sheet stays, no popup opens.
    chip("Urgent").click();
    chip("Low").click();
    chip("Overdue").click();
    chip("This week").click();
    expect(document.querySelector(".menu")).toBeNull();
    expect(chip("Urgent").getAttribute("aria-pressed")).toBe("true");
    expect(chip("Overdue").getAttribute("aria-pressed")).toBe("false");
    expect(chip("This week").getAttribute("aria-pressed")).toBe("true");
    const last = (): CardFilter => (onChange.mock.lastCall?.[0] as { filter: CardFilter }).filter;
    expect(last()).toEqual({ ...emptyFilter(), priorities: ["urgent", "low"], due: "week" });
    expect(bar.activeCount()).toBe(2); // Priority and Due
    // A second press takes a choice away.
    chip("This week").click();
    chip("Low").click();
    expect(last()).toEqual({ ...emptyFilter(), priorities: ["urgent"] });

    // The last button says how many cards show, closes the sheet and gives the focus back.
    const show = sheet.querySelector(".filter-sheet-done") as HTMLButtonElement;
    expect(show.textContent).toBe("Show 3 cards");
    show.click();
    expect(sheetEl()).toBeNull();
    expect(bar.el.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("“Clear all” in the sheet empties every choice and the search, and keeps the sheet and the sort", () => {
    const { onChange, sheet } = openedSheet({
      initial: { filter: { ...emptyFilter(), text: "login", labels: ["lbl00000001"] }, sort: "due" },
    });
    const clearAll = sheet.querySelector(".filter-sheet-clear") as HTMLButtonElement;
    const field = sheet.querySelector(".filter-search") as HTMLInputElement;
    expect(field.value).toBe("login");
    expect(chip("bug").getAttribute("aria-pressed")).toBe("true");
    expect(clearAll.disabled).toBe(false);
    clearAll.click();
    expect(onChange).toHaveBeenLastCalledWith({ filter: emptyFilter(), sort: "due" });
    expect(field.value).toBe("");
    expect(chip("bug").getAttribute("aria-pressed")).toBe("false");
    expect(clearAll.disabled).toBe(true);
    expect(document.activeElement).toBe(sheet.querySelector(".filter-sheet-close"));
  });

  it("the sheet's search filters after the debounce and the desktop field follows", () => {
    const { bar, onChange, sheet } = openedSheet();
    vi.useFakeTimers();
    try {
      const field = sheet.querySelector(".filter-search") as HTMLInputElement;
      field.value = "login";
      field.dispatchEvent(new Event("input"));
      expect(onChange).not.toHaveBeenCalled();
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }
    expect((onChange.mock.lastCall?.[0] as { filter: CardFilter }).filter.text).toBe("login");
    expect((bar.el.querySelector(".filter-search") as HTMLInputElement).value).toBe("login");
  });

  it("a new label joins the open sheet; a change without one leaves the chips and the focus alone", () => {
    const { bar, session } = openedSheet();
    const bug = chip("bug");
    bug.focus();
    bar.update(session.state);
    expect(chip("bug")).toBe(bug);
    session.state.labels["lbl00000003"] = { name: "docs", color: "green" };
    bar.update(session.state);
    expect(chip("docs")).toBeDefined();
    expect(document.activeElement).toBe(chip("bug"));
  });

  it("the sheet closes on Escape, wherever the focus is, and with the page's panels (P2-REVIEW, P2-FIX-53)", () => {
    const { bar, opener } = openedSheet();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev); // a tap beside a control left the focus on the page
    expect(ev.defaultPrevented).toBe(true);
    expect(sheetEl()).toBeNull();
    expect(document.activeElement).toBe(opener);
    // The next Escape is not the sheet's.
    const next = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(next);
    expect(next.defaultPrevented).toBe(false);

    // What closes the panels of a page that goes away closes the sheet too.
    bar.openSheet(opener);
    expect(sheetEl()).not.toBeNull();
    closeAllPanels();
    expect(sheetEl()).toBeNull();
  });

  it("Escape on a question over the sheet closes the question only (P2-FIX-53)", async () => {
    openedSheet();
    const answer = confirmDialog({ title: "Leave this room?", message: "Text", confirmLabel: "Leave" });
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(await answer).toBe(false);
    expect(document.querySelector(".dialog")).toBeNull();
    expect(sheetEl()).not.toBeNull();
    expect(sheetEl()?.contains(document.activeElement)).toBe(true);
  });

  it("openSheet does nothing on a desktop and nothing while the sheet is open (P2-FIX-39)", () => {
    stubMediaQuery(false);
    const desktop = mkBar().bar;
    const opener = document.createElement("button");
    document.body.append(opener);
    desktop.openSheet(opener);
    expect(sheetEl()).toBeNull();
    expect(desktop.el.classList.contains("is-phone")).toBe(false);
    desktop.destroy();
    document.body.replaceChildren();

    const { bar, opener: first } = openedSheet();
    const second = document.createElement("button");
    document.body.append(second);
    bar.openSheet(second); // already open: the first opener keeps the focus claim
    expect(document.querySelectorAll(".filter-sheet")).toHaveLength(1);
    (document.querySelector(".filter-sheet-done") as HTMLButtonElement).click();
    expect(document.activeElement).toBe(first);

    // An opener that left the page is not focused.
    bar.openSheet(second);
    second.remove();
    (document.querySelector(".filter-sheet-done") as HTMLButtonElement).click();
    expect(document.activeElement).not.toBe(second);
  });

  it("the phone's filter line has Edit and Clear while a filter is on (P2-FIX-53)", () => {
    stubMediaQuery(true);
    const home = document.createElement("button");
    document.body.append(home);
    const onChange = vi.fn();
    const bar = renderFilterBar(makeFakeSession(barState(), "edit"), {
      initial: { filter: { ...emptyFilter(), blocked: "blocked" }, sort: "manual" },
      onChange,
      visibleCount: () => ({ shown: 1, total: 5 }),
      fallbackFocus: () => home,
    });
    document.body.append(bar.el);
    const edit = bar.el.querySelector(".filter-edit") as HTMLButtonElement;
    const clearLine = bar.el.querySelector(".filter-line-clear") as HTMLButtonElement;
    expect([edit.hidden, clearLine.hidden]).toEqual([false, false]);
    expect([edit.textContent, clearLine.textContent]).toEqual(["Edit", "Clear"]);
    expect(bar.el.querySelector(".filter-status")?.textContent).toBe("Showing 1 of 5 cards");

    edit.click();
    expect(sheetEl()).not.toBeNull();
    expect(document.querySelector(".filter-sheet-done")?.textContent).toBe("Show 1 card");
    (document.querySelector(".filter-sheet-close") as HTMLElement).click();
    expect(document.activeElement).toBe(edit);

    clearLine.click();
    expect(onChange).toHaveBeenLastCalledWith({ filter: emptyFilter(), sort: "manual" });
    expect([edit.hidden, clearLine.hidden]).toEqual([true, true]);
    expect(document.activeElement).toBe(home); // the button went with the line
    bar.destroy();
  });

  it("the desktop bar has no Edit and no second Clear", () => {
    const { bar } = mkBar({ initial: { filter: { ...emptyFilter(), blocked: "blocked" }, sort: "manual" } });
    expect((bar.el.querySelector(".filter-edit") as HTMLElement).hidden).toBe(true);
    expect((bar.el.querySelector(".filter-line-clear") as HTMLElement).hidden).toBe(true);
  });

  it("Tab leaves a filter menu: it closes and the focus is on its button again (P2-FIX-53)", () => {
    const { bar } = mkBar();
    const priority = button(bar.el, "Priority");
    priority.click();
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.activeElement?.dispatchEvent(ev);
    expect(document.querySelector(".filter-menu")).toBeNull();
    expect(document.activeElement).toBe(priority);
    expect(ev.defaultPrevented).toBe(false); // the browser moves on from the button
  });

  it("setSort changes the order like the select does, and tells onChange once (P2-FIX-39)", () => {
    const { bar, onChange } = mkBar();
    const select = bar.el.querySelector(".filter-sort-select") as HTMLSelectElement;
    expect(select.value).toBe("manual");
    bar.setSort("priority");
    expect(select.value).toBe("priority");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect((onChange.mock.calls[0]?.[0] as { sort: CardSort }).sort).toBe("priority");
    // The same order again changes nothing.
    bar.setSort("priority");
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
