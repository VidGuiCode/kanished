// column-tabs.test.ts (P2-19b): the phone column switcher — counts, tap to scroll, aria-current and
// following the scroll position.
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderColumnTabs } from "./column-tabs";
import { makeState } from "../testutil/fakes";

function columnsContainer(ids: string[]): HTMLElement {
  const container = document.createElement("div");
  for (const id of ids) {
    const col = document.createElement("section");
    col.setAttribute("data-column-id", id);
    container.append(col);
  }
  document.body.append(container);
  return container;
}

function activeText(el: HTMLElement): string | null | undefined {
  return el.querySelector('[aria-current="true"]')?.textContent;
}

// observer stands for the IntersectionObserver that jsdom does not have. show says how much of a page of the
// container is in view.
function observer(): { show(page: Element | null, ratio: number): void } {
  let tell: IntersectionObserverCallback = () => {};
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: IntersectionObserverCallback) {
        tell = cb;
      }
      observe(): void {}
      disconnect(): void {}
    },
  );
  return { show: (target, intersectionRatio) => tell([{ target, intersectionRatio } as unknown as IntersectionObserverEntry], {} as IntersectionObserver) };
}

describe("renderColumnTabs", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("renders one button per column with its card count", () => {
    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn() });
    expect(Array.from(tabs.el.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
      "To do (2)",
      "Done (0)",
    ]);
    expect(tabs.el.getAttribute("aria-label")).toBe("Columns");
    // Nothing is marked before the scroll position is known.
    expect(tabs.el.querySelector('[aria-current="true"]')).toBeNull();
  });

  it("the page behind the last column has a tab of its own, which is marked there (P3-FIX-11)", () => {
    const { show } = observer();
    const container = columnsContainer(["colA", "colB"]);
    const page = document.createElement("div");
    page.className = "add-column";
    container.append(page);
    const scrollTo = vi.fn();
    const onActive = vi.fn();
    const tabs = renderColumnTabs(makeState(), { scrollTo, onActive, canAdd: true });
    const add = tabs.el.lastElementChild as HTMLButtonElement;
    expect(add.getAttribute("aria-label")).toBe("Add column");
    add.click();
    expect(scrollTo).toHaveBeenCalledWith("+");

    const stop = tabs.watch(container);
    show(page, 1);
    expect(onActive).toHaveBeenLastCalledWith("+");
    expect(tabs.el.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(add.getAttribute("aria-current")).toBe("true");
    stop();
  });

  it("keeps the name and the count apart, so CSS can cut a long name and keep the count (P2-FIX-33)", () => {
    const state = makeState();
    const long = "Waiting for the legal team and the design agency to review";
    state.columns[0]!.title = long;
    state.columns[1]!.limit = 1;
    const buttons = Array.from(renderColumnTabs(state, { scrollTo: vi.fn() }).el.querySelectorAll("button"));
    expect(buttons.map((b) => b.querySelector(".column-tab-name")?.textContent)).toEqual([long, "Done"]);
    expect(buttons.map((b) => b.querySelector(".column-tab-count")?.textContent)).toEqual([" (2)", " (0 / 1)"]);
    // The whole name is still the button's text, so it is its accessible name.
    expect(buttons[0]?.textContent).toBe(`${long} (2)`);
    expect(buttons[0]?.hasAttribute("aria-label")).toBe(false);
    // The fixture's second column is a done column: the name says so (P2-FIX-39).
    expect(buttons[1]?.getAttribute("aria-label")).toBe("Done, 0 of 1 card, done column");
  });

  it("marks a done column with a tick and in its name; another column has neither (P2-FIX-39)", () => {
    const state = makeState();
    const [todo, done] = Array.from(renderColumnTabs(state, { scrollTo: vi.fn() }).el.querySelectorAll("button"));
    // The column's own header is hidden on a phone, so the tab carries what its Done tag said.
    expect(done?.querySelector("svg.column-tab-done")?.getAttribute("aria-hidden")).toBe("true");
    expect(done?.getAttribute("aria-label")).toBe("Done (0), done column");
    expect(done?.title).toBe("Cards here count as finished");
    expect(done?.textContent).toBe("Done (0)");
    expect(todo?.querySelector(".column-tab-done")).toBeNull();
    expect(todo?.hasAttribute("aria-label")).toBe(false);
    expect(todo?.title).toBe("");

    // A column that is no done column any more loses both.
    state.columns[1]!.done = false;
    const plain = renderColumnTabs(state, { scrollTo: vi.fn() }).el.querySelectorAll("button")[1];
    expect(plain?.querySelector(".column-tab-done")).toBeNull();
    expect(plain?.hasAttribute("aria-label")).toBe(false);
  });

  it("tells onActive which column is in view, once per change (P2-FIX-39)", () => {
    const onActive = vi.fn();
    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn(), onActive });
    tabs.setActive("colA");
    tabs.setActive("colA"); // the same column again: nothing to tell
    expect(onActive.mock.calls).toEqual([["colA"]]);
    tabs.setActive("colB");
    expect(onActive.mock.calls).toEqual([["colA"], ["colB"]]);
    // A column that does not exist marks nothing and is not reported.
    tabs.setActive("nope");
    expect(onActive).toHaveBeenCalledTimes(2);
    expect(tabs.el.querySelector('[aria-current="true"]')).toBeNull();
  });

  it("prefers the counts of the board's filtered set", () => {
    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn(), counts: { colA: 1, colB: 0 } });
    expect(Array.from(tabs.el.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
      "To do (1)",
      "Done (0)",
    ]);
  });

  it("shows “n / limit” for a column with a card limit, like the column header (P2-FIX-24)", () => {
    const state = makeState();
    state.columns[0]!.limit = 2; // "To do" holds card1 and card2
    state.columns[1]!.limit = 1; // "Done" is empty
    const buttons = Array.from(renderColumnTabs(state, { scrollTo: vi.fn() }).el.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["To do (2 / 2)", "Done (0 / 1)"]);
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "To do, 2 of 2 cards, column is full",
      "Done, 0 of 1 card, done column",
    ]);
  });

  it("a limit counts every card of the column, also while a filter hides some (P2-FIX-24)", () => {
    const state = makeState();
    state.columns[0]!.limit = 5;
    const tabs = renderColumnTabs(state, { scrollTo: vi.fn(), counts: { colA: 1, colB: 0 } });
    const buttons = Array.from(tabs.el.querySelectorAll("button"));
    // "To do" has two cards and the filter shows one: the limit is about the two.
    expect(buttons.map((b) => b.textContent)).toEqual(["To do (2 / 5)", "Done (0)"]);
    // "Done" is the fixture's done column: its name carries the count the filter shows.
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["To do, 2 of 5 cards", "Done (0), done column"]);
  });

  it("an archived card does not count against the limit (P2-FIX-24)", () => {
    const state = makeState();
    state.columns[0]!.limit = 2;
    state.cards.card2 = { ...state.cards.card2!, archived: true };
    const tabs = renderColumnTabs(state, { scrollTo: vi.fn() });
    expect(tabs.el.querySelector("button")?.textContent).toBe("To do (1 / 2)");
    expect(tabs.el.querySelector("button")?.getAttribute("aria-label")).toBe("To do, 1 of 2 cards");
  });

  it("scrolls the tapped column into view", () => {
    const scrollTo = vi.fn();
    const tabs = renderColumnTabs(makeState(), { scrollTo });
    const buttons = tabs.el.querySelectorAll("button");
    (buttons[1] as HTMLButtonElement).click();
    expect(scrollTo).toHaveBeenCalledWith("colB");
  });

  it("moves aria-current with setActive", () => {
    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn() });
    tabs.setActive("colB");
    expect(activeText(tabs.el)).toBe("Done (0)");
    tabs.setActive("colA");
    expect(activeText(tabs.el)).toBe("To do (2)");
    expect(tabs.el.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
  });

  it("a column the board slides past does not take the mark from the chosen one (P2-FIX-50)", () => {
    const view = observer();
    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn() });
    const container = columnsContainer(["colA", "colB"]);
    tabs.watch(container);
    const show = (id: string, ratio: number): void =>
      view.show(container.querySelector(`[data-column-id="${id}"]`), ratio);

    tabs.headFor("colB");
    show("colA", 0.9); // on the way
    expect(activeText(tabs.el)).toBe("Done (0)");
    expect(tabs.heading()).toBe("colB");
    show("colA", 0);
    show("colB", 0.9); // in view, and the last part of the way is still to come (P5-FIX-06)
    expect(tabs.heading()).toBe("colB");
    show("colB", 0);
    show("colA", 0.9); // from now on the scroll position counts again
    expect(activeText(tabs.el)).toBe("To do (2)");
    expect(tabs.heading()).toBeNull();

    // The board stands still: a change that comes now moves it no more. The end of a scroll before this one says nothing.
    show("colA", 0.2);
    tabs.headFor("colB");
    container.dispatchEvent(new Event("scrollend"));
    expect(tabs.heading()).toBe("colB");
    show("colA", 0);
    show("colB", 0.9);
    expect(tabs.heading()).toBe("colB");
    container.dispatchEvent(new Event("scrollend"));
    expect(tabs.heading()).toBeNull();
    show("colB", 0);
    show("colA", 0.9);

    // A browser that does not tell it: over with the time that a slide takes.
    vi.useFakeTimers();
    tabs.headFor("colB");
    show("colA", 0);
    show("colB", 0.9);
    vi.advanceTimersByTime(1199);
    expect(tabs.heading()).toBe("colB");
    vi.advanceTimersByTime(1);
    expect(tabs.heading()).toBeNull();
    expect(activeText(tabs.el)).toBe("Done (0)");

    // A finger on the board that is nearly there: it stays where the person takes it.
    tabs.headFor("colB");
    show("colB", 0.8);
    container.dispatchEvent(new Event("pointerdown"));
    expect(tabs.heading()).toBeNull();

    // A slide that never arrives (something else moved the board) ends by itself.
    show("colB", 0);
    show("colA", 0.9);
    tabs.headFor("colB");
    vi.advanceTimersByTime(1200);
    expect(tabs.heading()).toBeNull();
    expect(activeText(tabs.el)).toBe("To do (2)");
    vi.useRealTimers();

    // A finger stops the board on its way: the column in view is the one it stopped at.
    tabs.headFor("colB");
    container.dispatchEvent(new Event("pointerdown"));
    expect(activeText(tabs.el)).toBe("To do (2)");
    expect(tabs.heading()).toBeNull();
  });

  it("a page counts as in view when 60 % of it is seen", () => {
    const observed: Element[] = [];
    // Held in an object: a bare `let` would stay narrowed to null for the checks below.
    const seen: { cb: IntersectionObserverCallback | null; opts?: IntersectionObserverInit } = { cb: null };
    class FakeObserver {
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        seen.cb = cb;
        seen.opts = opts;
      }
      observe(el: Element): void {
        observed.push(el);
      }
      unobserve(el: Element): void {
        const i = observed.indexOf(el);
        if (i >= 0) observed.splice(i, 1);
      }
      disconnect(): void {
        observed.length = 0;
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeObserver);

    const tabs = renderColumnTabs(makeState(), { scrollTo: vi.fn() });
    const container = columnsContainer(["colA", "colB"]);
    const stop = tabs.watch(container);
    expect(observed).toHaveLength(2);
    expect(seen.opts?.threshold).toEqual([0.6]);
    expect(seen.opts?.root).toBe(container);

    const colB = container.querySelector('[data-column-id="colB"]');
    if (seen.cb === null || colB === null) throw new Error("the observer was not set up");
    seen.cb([{ target: colB, intersectionRatio: 0.8 } as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(activeText(tabs.el)).toBe("Done (0)");

    stop();
    expect(observed).toHaveLength(0);
  });
});
