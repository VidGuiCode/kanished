// The column switcher of the phone layout (P2-19b, FR-UI-02): one button per column that scrolls
// its column into view and follows the scroll position. The buttons are plain buttons — no
// role="tablist", because the board itself is not a tab panel and a screen reader should read them
// as a navigation shortcut (aria-current marks the column in view).

import type { BoardState } from "../model/types";
import { h } from "../ui/dom";
import { renderIcon } from "../ui/icon";

export interface ColumnTabs {
  el: HTMLElement;
  // setActive marks one column as the one in view; every other mark is cleared.
  setActive(columnId: string): void;
  // headFor marks the column the board starts to slide to. The columns it slides past do not take
  // the mark, until the board has arrived, a finger or the wheel stops it, or the time a slide
  // takes is over (P2-FIX-50).
  headFor(columnId: string): void;
  // heading is that column while the board is on its way, or null. A board that is built again
  // meanwhile goes there at once.
  heading(): string | null;
  // watch follows the columns container's scroll position: an IntersectionObserver where the
  // browser has one, else a throttled scroll handler. Returns the cleanup function.
  watch(container: HTMLElement): () => void;
}

const OBSERVER_THRESHOLD = 0.6;
const SCROLL_THROTTLE_MS = 100;
// A part of the next tab stays in sight beside the tab the strip scrolled to.
const REVEAL_PX = 24;
const SLIDE_MS = 1200; // longer than any browser's smooth scroll

// renderColumnTabs renders the switcher. counts holds the visible card count per column (the
// board's filtered set); without it the tabs count every card that is not archived. A column with
// a card limit shows "n / limit" like its header does, where n is every card in the column: the
// limit counts them all, whatever the filter shows (P2-FIX-24). The tab of a done column carries a
// tick and says "done column", because the column's own header is hidden on a phone (P2-FIX-39).
// onActive is told which column is in view, every time that changes.
export function renderColumnTabs(
  state: BoardState,
  o: { scrollTo: (columnId: string) => void; counts?: Record<string, number>; onActive?: (columnId: string) => void },
): ColumnTabs {
  const el = h("nav", { class: "column-tabs", "aria-label": "Columns" });
  const buttons = new Map<string, HTMLButtonElement>();

  const cardsIn = (columnId: string): number => {
    let n = 0;
    for (const card of Object.values(state.cards)) {
      if (card.columnId === columnId && !card.archived) n++;
    }
    return n;
  };
  const countOf = (columnId: string): number => o.counts?.[columnId] ?? cardsIn(columnId);

  for (const col of state.columns) {
    const b = h("button", { type: "button", class: "column-tab", "data-column-id": col.columnId, "data-focus-key": `column-tab:${col.columnId}` });
    // The name and the count are two parts (P2-FIX-33): a long name is cut with an ellipsis by
    // CSS and the count stays in view. The text of the button is still "<name> (<count>)", so the
    // whole name is its accessible name.
    const setText = (count: string): void => {
      b.append(h("span", { class: "column-tab-name" }, col.title), h("span", { class: "column-tab-count" }, ` (${count})`));
    };
    if (col.done) {
      const tick = renderIcon("check");
      tick.classList.add("column-tab-done");
      b.append(tick);
      b.title = "Cards here count as finished";
    }
    if (col.limit === null) {
      setText(String(countOf(col.columnId)));
      // The tick is a picture: the name says it in words.
      if (col.done) b.setAttribute("aria-label", `${col.title} (${String(countOf(col.columnId))}), done column`);
    } else {
      const n = cardsIn(col.columnId);
      const full = n >= col.limit;
      setText(`${n} / ${col.limit}`);
      // "3 / 2" is read as a fraction: the name says it in words, like the column header.
      b.setAttribute(
        "aria-label",
        `${col.title}, ${n} of ${col.limit} card${col.limit === 1 ? "" : "s"}${full ? ", column is full" : ""}${col.done ? ", done column" : ""}`,
      );
    }
    b.addEventListener("click", () => o.scrollTo(col.columnId));
    buttons.set(col.columnId, b);
    el.append(b);
  }

  // reveal scrolls the strip, and nothing else, until the tab of the column in view is seen.
  const reveal = (b: HTMLElement | undefined): void => {
    if (b === undefined) return;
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
    if (columnId !== activeId && buttons.has(columnId)) {
      activeId = columnId;
      reveal(buttons.get(columnId));
      o.onActive?.(columnId);
    }
  };

  let goal: string | null = null;
  let slide: ReturnType<typeof setTimeout> | undefined;
  // What the scroll position says; watch() knows it.
  let inView = (): string => "";
  // From now on the scroll position counts again.
  const slideOver = (): void => {
    clearTimeout(slide);
    if (goal === null) return;
    goal = null;
    seenInView(inView());
  };
  const headFor = (columnId: string): void => {
    clearTimeout(slide);
    goal = buttons.has(columnId) ? columnId : null;
    setActive(columnId);
    slide = setTimeout(slideOver, SLIDE_MS);
  };
  // seenInView takes the column the scroll position names.
  const seenInView = (columnId: string): void => {
    if (columnId === "" || (goal !== null && columnId !== goal)) return;
    goal = null;
    setActive(columnId);
  };

  const watch = (container: HTMLElement): (() => void) => {
    const columnsOf = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-column-id]"));
    const nearest = (): string => {
      // The column whose left edge is closest to the container's left edge.
      const left = container.getBoundingClientRect().left;
      let bestId = "";
      let best = Number.POSITIVE_INFINITY;
      for (const col of columnsOf()) {
        const distance = Math.abs(col.getBoundingClientRect().left - left);
        const id = col.getAttribute("data-column-id");
        if (id !== null && distance < best) {
          best = distance;
          bestId = id;
        }
      }
      return bestId;
    };

    // Someone who takes over with a finger or the wheel ends the slide.
    inView = nearest;
    container.addEventListener("pointerdown", slideOver, { passive: true });
    container.addEventListener("wheel", slideOver, { passive: true });
    const stopSlide = (): void => {
      clearTimeout(slide);
      container.removeEventListener("pointerdown", slideOver);
      container.removeEventListener("wheel", slideOver);
    };

    if (typeof IntersectionObserver === "function") {
      const seen = new Map<Element, number>();
      inView = (): string => {
        let bestId = "";
        let best = OBSERVER_THRESHOLD;
        for (const col of columnsOf()) {
          const id = col.getAttribute("data-column-id");
          const ratio = seen.get(col) ?? 0;
          if (id !== null && ratio >= best) {
            best = ratio;
            bestId = id;
          }
        }
        return bestId;
      };
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) seen.set(entry.target, entry.intersectionRatio);
          seenInView(inView());
        },
        { root: container, threshold: [OBSERVER_THRESHOLD] },
      );
      for (const col of columnsOf()) observer.observe(col);
      return () => {
        observer.disconnect();
        stopSlide();
      };
    }

    // No IntersectionObserver: a throttled scroll handler follows the scroll position.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = (): void => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        seenInView(nearest());
      }, SCROLL_THROTTLE_MS);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    seenInView(nearest());
    return () => {
      stopSlide();
      container.removeEventListener("scroll", onScroll);
      if (timer !== null) clearTimeout(timer);
    };
  };

  return { el, setActive, headFor, heading: () => goal, watch };
}
