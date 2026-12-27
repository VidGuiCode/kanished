// The column switcher of the phone layout (P2-19b, FR-UI-02): one button per column that scrolls
// its column into view and follows the scroll position. The buttons are plain buttons — no
// role="tablist", because the board itself is not a tab panel and a screen reader should read them
// as a navigation shortcut (aria-current marks the column in view).

import type { BoardState } from "../model/types";
import { listen } from "../listen";
import { columnIdOf, columnsOf } from "../ui/board-dom";
import { h, textButton } from "../ui/dom";
import { renderIcon } from "../ui/icon";
import { countWords } from "../ui/text";

export interface ColumnTabs {
  el: HTMLElement;
  // setActive marks one column as the one in view; every other mark is cleared.
  setActive(columnId: string): void;
  // headFor marks the column the board starts to slide to. The columns it slides past do not take
  // the mark, until the board has arrived, a finger or the wheel stops it, or the time a slide
  // takes is over (P2-FIX-50).
  headFor(columnId: string): void;
  // heading is that column until the board stands still, or null. Not only until it is in view: the last part of the
  // way is still to come then. A board that is built again meanwhile goes there at once.
  heading(): string | null;
  // watch follows the scroll position of the columns container and returns the cleanup function.
  watch(container: HTMLElement): () => void;
}

// ADD_PAGE stands for a column id on the page behind the last column, which holds "+ Add column".
export const ADD_PAGE = "+";
const pagesOf = (board: Element): Element[] => [...columnsOf(board), ...board.querySelectorAll(".add-column")];
const pageIdOf = (page: Element): string => columnIdOf(page) || ADD_PAGE;

const OBSERVER_THRESHOLD = 0.6;
// A part of the next tab stays in sight beside the tab the strip scrolled to.
const REVEAL_PX = 24;
const SLIDE_MS = 1200; // longer than any browser's smooth scroll

// renderColumnTabs renders the switcher. counts holds the visible card count per column (the
// board's filtered set); without it the tabs count every card that is not archived. A column with
// a card limit shows "n / limit" like its header does, where n is every card in the column: the
// limit counts them all, whatever the filter shows (P2-FIX-24). The tab of a done column carries a
// tick and says "done column", because the column's own header is hidden on a phone (P2-FIX-39).
// onActive is told which column is in view, every time that changes. canAdd puts a "+" after the last
// tab, for the page where a column is added: without it the last column stayed marked there.
export function renderColumnTabs(
  state: BoardState,
  o: { scrollTo: (columnId: string) => void; counts?: Record<string, number>; canAdd?: boolean; onActive?: (columnId: string) => void },
): ColumnTabs {
  const el = h("nav", { class: "column-tabs", "aria-label": "Columns" });
  const buttons = new Map<string, HTMLButtonElement>();

  for (const col of state.columns) {
    const { columnId, title, done, limit } = col;
    const inside = Object.values(state.cards).filter((card) => card.columnId === columnId && !card.archived).length;
    const shown = o.counts?.[columnId] ?? inside;
    // "3 / 2" is read as a fraction and the tick is a picture: the name says both in words, like the
    // column header.
    const words = limit === null ? `${title} (${shown})` : `${title}, ${inside} of ${countWords(limit, "card")}${inside >= limit ? ", column is full" : ""}`;
    // The name and the count are two parts (P2-FIX-33): a long name is cut with an ellipsis by
    // CSS and the count stays in view.
    const b = h(
      "button",
      {
        class: "column-tab",
        "data-column-id": columnId,
        "data-focus-key": `column-tab:${columnId}`,
        title: done ? "Cards here count as finished" : null,
        "aria-label": done ? `${words}, done column` : limit === null ? null : words,
        on: { click: () => o.scrollTo(columnId) },
      },
      done && renderIcon("check", "column-tab-done"),
      h("span", "column-tab-name", title),
      h("span", "column-tab-count", ` (${limit === null ? shown : `${inside} / ${limit}`})`),
    );
    buttons.set(columnId, b);
  }
  if (o.canAdd) {
    const add = textButton("+", "column-tab-add", () => o.scrollTo(ADD_PAGE), `column-tab:${ADD_PAGE}`, "Add column");
    add.dataset.columnId = ADD_PAGE;
    buttons.set(ADD_PAGE, add);
  }
  el.append(...buttons.values());

  // reveal scrolls the strip, and nothing else, until the tab of the column in view is seen.
  const reveal = (b: HTMLElement): void => {
    const strip = el.getBoundingClientRect();
    const box = b.getBoundingClientRect();
    if (box.right > strip.right) el.scrollLeft += Math.min(box.right - strip.right + REVEAL_PX, box.left - strip.left);
    else if (box.left < strip.left) el.scrollLeft -= strip.left - box.left + REVEAL_PX;
  };

  let activeId = "";
  const setActive = (columnId: string): void => {
    for (const [id, b] of buttons) {
      if (id === columnId) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    }
    const tab = buttons.get(columnId);
    if (columnId !== activeId && tab) {
      activeId = columnId;
      reveal(tab);
      o.onActive?.(columnId);
    }
  };

  let goal: string | null = null; // until it is in view
  let way: string | null = null; // until the board stands still
  let slide: ReturnType<typeof setTimeout> | undefined;
  // What the scroll position says; watch() knows it.
  let inView = (): string => "";
  // From now on the scroll position counts again.
  const slideOver = (): void => {
    clearTimeout(slide);
    way = null;
    if (goal === null) return;
    goal = null;
    seenInView(inView());
  };
  const headFor = (columnId: string): void => {
    clearTimeout(slide);
    way = goal = buttons.has(columnId) ? columnId : null;
    setActive(columnId);
    slide = setTimeout(slideOver, SLIDE_MS);
  };
  // seenInView takes the column the scroll position names.
  const seenInView = (columnId: string): void => {
    if (!columnId || (goal !== null && columnId !== goal)) return;
    goal = null;
    if (columnId !== way) way = null; // something else moved the board on
    setActive(columnId);
  };

  const watch = (container: HTMLElement): (() => void) => {
    const seen = new Map<Element, number>();
    const ratioOf = (page: Element): number => seen.get(page) ?? 0;
    inView = (): string => {
      const page = pagesOf(container)
        .filter((p) => ratioOf(p) >= OBSERVER_THRESHOLD)
        .sort((a, b) => ratioOf(a) - ratioOf(b))
        .pop();
      return page ? pageIdOf(page) : "";
    };
    // Someone who takes over with a finger or the wheel ends the slide.
    const stopTouch = listen(container, "pointerdown wheel", slideOver, { passive: true });
    // A browser that does not tell the end of a scroll waits for the time a slide takes.
    const stopEnd = listen(container, "scrollend", () => {
      if (goal === null) way = null;
    });
    const observer = window.IntersectionObserver && new IntersectionObserver(
      (entries) => {
        for (const entry of entries) seen.set(entry.target, entry.intersectionRatio);
        seenInView(inView());
      },
      { root: container, threshold: [OBSERVER_THRESHOLD] },
    );
    for (const page of pagesOf(container)) observer?.observe(page);
    return () => {
      observer?.disconnect();
      clearTimeout(slide);
      stopTouch();
      stopEnd();
    };
  };

  return { el, setActive, headFor, heading: () => way, watch };
}
