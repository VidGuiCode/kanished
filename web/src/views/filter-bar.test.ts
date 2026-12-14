// The filter bar (P2-14): debounced search, menus, counts, Clear filters, status text, update.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderFilterBar } from "./filter-bar";
import { emptyFilter } from "../model/filter";
import type { CardFilter, CardSort } from "../model/filter";
import { makeFakeSession, makeState, stubMediaQuery } from "../testutil/fakes";
import type { BoardState } from "../model/types";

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

  it("puts the filters in a sheet in the phone layout, opened from the header's menu (P2-19b, P2-FIX-39)", () => {
    stubMediaQuery(true);
    const { bar } = mkBar();
    const el = bar.el;
    // The bar has no button of its own: "Filters" is in the header's menu, which calls openSheet.
    expect(el.querySelector(".filter-toggle")).toBeNull();
    expect(el.classList.contains("is-phone")).toBe(true);
    // The search field and all five filter menus are in the sheet; the sort select stays in the bar.
    expect(el.querySelector(".filter-search")?.closest(".filter-sheet")).not.toBeNull();
    expect(el.querySelectorAll(".filter-sheet .filter-menu-button")).toHaveLength(5);
    expect(el.querySelector(".filter-sheet .filter-sort-select")).toBeNull();

    const opener = document.createElement("button");
    document.body.append(opener);
    bar.openSheet(opener);
    const sheet = el.querySelector<HTMLElement>(".filter-sheet");
    expect(sheet?.hidden).toBe(false);
    expect(document.activeElement).toBe(el.querySelector(".filter-search"));

    // A filter chosen in the sheet marks its control active and is counted for the menu.
    const labelBtn = button(el, "Label");
    expect(labelBtn.classList.contains("is-active")).toBe(false);
    expect(bar.activeCount()).toBe(0);
    labelBtn.click();
    (document.querySelectorAll<HTMLButtonElement>(".menu .menu-item")[0] as HTMLButtonElement).click();
    expect(labelBtn.classList.contains("is-active")).toBe(true);
    expect(bar.activeCount()).toBe(1);

    // "Done" closes the sheet and hands the focus back to the control that opened it.
    (el.querySelector(".filter-sheet-done") as HTMLButtonElement).click();
    expect(sheet?.hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it("in the phone layout the sheet closes on Escape and hands the focus back (P2-REVIEW)", () => {
    stubMediaQuery(true);
    const { bar } = mkBar();
    const el = bar.el;
    const opener = document.createElement("button");
    document.body.append(opener);
    bar.openSheet(opener);
    const sheet = el.querySelector<HTMLElement>(".filter-sheet") as HTMLElement;
    expect(sheet.hidden).toBe(false);
    expect(document.activeElement).toBe(el.querySelector(".filter-search"));

    // Escape from inside the sheet: the key bubbles up to the sheet's own handler.
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    (document.activeElement as HTMLElement).dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true); // the sheet took the key, the page behind it did not
    expect(sheet.hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it("openSheet does nothing on a desktop and nothing while the sheet is open (P2-FIX-39)", () => {
    stubMediaQuery(false);
    const desktop = mkBar().bar;
    const opener = document.createElement("button");
    document.body.append(opener);
    desktop.openSheet(opener);
    expect(desktop.el.querySelector(".filter-sheet")).toBeNull();
    expect(desktop.el.classList.contains("is-phone")).toBe(false);
    desktop.destroy();
    document.body.replaceChildren();

    stubMediaQuery(true);
    const { bar } = mkBar();
    const first = document.createElement("button");
    const second = document.createElement("button");
    document.body.append(first, second);
    bar.openSheet(first);
    bar.openSheet(second); // already open: the first opener keeps the focus claim
    (bar.el.querySelector(".filter-sheet-done") as HTMLButtonElement).click();
    expect(document.activeElement).toBe(first);

    // An opener that left the page is not focused.
    bar.openSheet(second);
    second.remove();
    (bar.el.querySelector(".filter-sheet-done") as HTMLButtonElement).click();
    expect(document.activeElement).not.toBe(second);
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
