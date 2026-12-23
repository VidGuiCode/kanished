// Pointer-Events drag and drop for cards and columns (P1-11) — NOT the HTML5 DnD API (no touch
// support on most mobile browsers). Mouse/pen start after > 5 px of movement; touch starts after
// a 300 ms long press (moving earlier means the user wants to scroll). While a touch drag is
// active, a non-passive touchmove listener preventDefaults so the page does not scroll.
// Holding the pointer near the board's left or right edge keeps scrolling the board, also when the
// pointer stands still. On a board that snaps to one column at a time (the phone layout) the drag
// turns snapping off, scrolls one whole column, waits, then goes on, and after the drop it shows the
// column that took the card. A card dropped on a column tab of the phone layout goes to the end of
// that column (P2-FIX-19).
// The drop positions are measured without the placeholder. They are measured again whenever
// something scrolls during the drag (the wheel, a trackpad), and the drop uses the point where the
// pointer let go, not the point of the last drawn frame.
import { afterFor, columnUnderPointer, dropIndex, isNoop } from "./drop-position";
import { finishBoardMotion } from "./motion";
import type { DroppedCard } from "./motion";

export type DragOptions = {
  canEdit: () => boolean;
  onCardDrop: (cardId: string, columnId: string, after: string | null) => void;
  onColumnDrop: (columnId: string, after: string | null) => void;
  // dropped is where the card was let go, when a card drag ends: the board starts its glide there.
  onDragStateChange?: (active: boolean, dropped: DroppedCard | null) => void;
  // columnTabs: the phone layout's column switcher as drop targets (P2-FIX-19). list returns the
  // tab elements (each with data-column-id); a card dropped on one is handed to onCardDrop, which
  // moves it to the end of that column.
  columnTabs?: {
    list: () => HTMLElement[];
    onCardDrop: (cardId: string, columnId: string) => void;
  };
};

const MOVE_THRESHOLD_PX = 5;
const TOUCH_SLOP_PX = 8;
// A finger covers what it drags: the card is held a little higher than it was picked up.
const TOUCH_LIFT_PX = 14;
const LONG_PRESS_MS = 300;
const AUTO_SCROLL_PX = 40;
const AUTO_SCROLL_STEP = 8;
// Paged boards (scroll snapping): the edge scroll moves PAGE_STEP px per frame up to the next column,
// then waits PAGE_DWELL_MS there, so the finger can let go while that column is the one in view.
const PAGE_STEP = 20;
const PAGE_DWELL_MS = 700;
const ALIGN_TOLERANCE_PX = 1;

type ScrollResult = "moved" | "waiting" | "idle";

// snapsColumns reports whether the board scrolls with snapping (the phone layout's one column per
// screen). It is read before the drag turns snapping off.
function snapsColumns(board: HTMLElement): boolean {
  const t = (getComputedStyle(board) as { scrollSnapType?: unknown }).scrollSnapType;
  return typeof t === "string" && t !== "" && t !== "none";
}

type DragSource =
  | { kind: "card"; cardId: string; columnId: string; el: HTMLElement }
  | { kind: "column"; columnId: string; el: HTMLElement };

// enableDrag attaches one delegated pointerdown listener to board and returns a cleanup function.
export function enableDrag(board: HTMLElement, opts: DragOptions): () => void {
  let source: DragSource | null = null;
  let pointerId = 0;
  let startX = 0;
  let startY = 0;
  let moved = false;
  let active = false;
  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let ghost: HTMLElement | null = null;
  // Where in the card the pointer took it, so the card does not jump when the drag starts.
  let grabX = 0;
  let grabY = 0;
  let touch = false;
  let placeholder: HTMLElement | null = null;
  let raf = 0;
  let pendingX = 0;
  let pendingY = 0;
  let columnRects: { id: string; left: number; right: number }[] = [];
  let cardRects: { cardId: string; columnId: string; top: number; bottom: number }[] = [];
  let tabRects: { id: string; el: HTMLElement; left: number; right: number; top: number; bottom: number }[] = [];
  let targetColumnId: string | null = null;
  let targetIndex = 0;
  let targetTab: { id: string; el: HTMLElement } | null = null;
  let scrollRaf = 0;
  let paged = false; // the board snaps to columns: scroll one column at a time
  let alignX = 0; // the viewport x where a column in view starts (paged boards)
  let dwellUntil = 0;
  let swallowClick = false;

  const setActive = (on: boolean, dropped: DroppedCard | null = null) => {
    active = on;
    board.classList.toggle("drag-active", on);
    opts.onDragStateChange?.(on, dropped);
  };

  const cleanupDrag = () => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
    if (scrollRaf !== 0) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    setTargetTab(null);
    tabRects = [];
    let dropped: DroppedCard | null = null;
    if (ghost !== null && source?.kind === "card") {
      const at = ghost.getBoundingClientRect();
      dropped = { cardId: source.cardId, left: at.left, top: at.top };
    }
    ghost?.remove();
    ghost = null;
    placeholder?.remove();
    placeholder = null;
    source?.el.classList.remove("dragging");
    source = null;
    targetColumnId = null;
    document.removeEventListener("touchmove", onTouchMove, { passive: false } as AddEventListenerOptions);
    document.removeEventListener("scroll", onScroll, true);
    if (active) setActive(false, dropped);
  };

  // setTargetTab marks the column tab the card would drop on (P2-FIX-19); null clears the mark.
  const setTargetTab = (tab: { id: string; el: HTMLElement } | null) => {
    if (targetTab?.el === tab?.el) return;
    targetTab?.el.classList.remove("drop-target");
    targetTab = tab;
    tab?.el.classList.add("drop-target");
  };

  const tabAt = (x: number, y: number): { id: string; el: HTMLElement } | null => {
    const r = tabRects.find((t) => x >= t.left && x <= t.right && y >= t.top && y <= t.bottom);
    return r === undefined ? null : { id: r.id, el: r.el };
  };

  const onTouchMove = (ev: Event) => {
    if (active) ev.preventDefault();
  };

  // readRects measures the columns, the cards and the tabs as they lie without the placeholder: a
  // card under the placeholder is pushed down by the distance from the placeholder to the item
  // after it, and that distance is taken off again.
  const readRects = () => {
    const pushed = new Map<Element, number>();
    const next = placeholder?.nextElementSibling ?? null;
    if (placeholder !== null && next !== null) {
      const by = next.getBoundingClientRect().top - placeholder.getBoundingClientRect().top;
      for (let el: Element | null = next; el !== null; el = el.nextElementSibling) pushed.set(el, by);
    }
    columnRects = Array.from(board.querySelectorAll("section.column")).map((c) => {
      const r = c.getBoundingClientRect();
      return { id: c.getAttribute("data-column-id") ?? "", left: r.left, right: r.right };
    });
    cardRects = Array.from(board.querySelectorAll("button.card")).map((b) => {
      const r = b.getBoundingClientRect();
      const item = b.closest("li");
      const by = item === null ? 0 : (pushed.get(item) ?? 0);
      return {
        cardId: b.getAttribute("data-card-id") ?? "",
        columnId: (b.closest("section.column")?.getAttribute("data-column-id")) ?? "",
        top: r.top - by,
        bottom: r.bottom - by,
      };
    });
    tabRects = (opts.columnTabs?.list() ?? []).flatMap((el) => {
      const id = el.getAttribute("data-column-id");
      if (id === null || id === "") return [];
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return []; // a hidden tab is no drop target
      return [{ id, el, left: r.left, right: r.right, top: r.top, bottom: r.bottom }];
    });
  };

  // onScroll follows a scroll of the board, of a card list or of the page during a drag: the cached
  // positions are stale then, and the target is what lies under the still pointer now.
  const onScroll = () => {
    const src = source;
    if (!active || src === null) return;
    readRects();
    updateTarget(src, pendingX, pendingY);
  };

  const startDrag = (src: DragSource, x: number, y: number) => {
    pendingX = x;
    pendingY = y;
    finishBoardMotion(); // the drag measures the cards where they belong
    paged = snapsColumns(board); // before drag-active turns snapping off
    dwellUntil = 0;
    setActive(true);
    source = src;
    src.el.classList.add("dragging");
    try {
      (src.el as HTMLElement & { setPointerCapture?: (id: number) => void }).setPointerCapture?.(pointerId);
    } catch {
      // jsdom / older browsers: no capture, listeners stay on the board
    }
    ghost = src.el.cloneNode(true) as HTMLElement;
    ghost.classList.add("drag-ghost");
    ghost.classList.remove("dragging");
    const box = src.el.getBoundingClientRect();
    ghost.style.width = `${box.width}px`;
    grabX = startX - box.left;
    grabY = startY - box.top + (touch ? TOUCH_LIFT_PX : 0);
    // The small turn (app.css) goes round the point that was grabbed, which stays at the pointer.
    ghost.style.transformOrigin = `${grabX}px ${startY - box.top}px`;
    // The paper of a note comes from its column (app.css), which the ghost leaves.
    const look = getComputedStyle(src.el);
    for (const name of ["--paper", "--paper-edge"]) ghost.style.setProperty(name, look.getPropertyValue(name));
    document.body.append(ghost);
    moveGhost(x, y);
    placeholder = document.createElement(src.kind === "card" ? "li" : "div");
    placeholder.className = "drop-placeholder";
    readRects();
    // The column in view is the one whose left edge is nearest to the board's left edge.
    const boardLeft = board.getBoundingClientRect().left;
    alignX = columnRects.reduce(
      (best, r) => (Math.abs(r.left - boardLeft) < Math.abs(best - boardLeft) ? r.left : best),
      columnRects[0]?.left ?? boardLeft,
    );
    if (src.kind === "card") {
      targetColumnId = src.columnId;
      targetIndex = dropIndex(midpointsOf(src.columnId, src.cardId), y);
      insertPlaceholder();
    } else {
      targetColumnId = src.columnId;
      targetIndex = 0;
    }
    if (src.el instanceof HTMLElement && "vibrate" in navigator) {
      try {
        navigator.vibrate(10);
      } catch {
        // vibration is optional
      }
    }
    // While dragging on touch, stop the page from scrolling.
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    // Capture: a scroll event of a list or of the board does not bubble.
    document.addEventListener("scroll", onScroll, true);
  };

  const moveGhost = (x: number, y: number) => {
    if (ghost !== null) ghost.style.transform = `translate(${x - grabX}px, ${y - grabY}px) rotate(var(--ghost-turn))`;
  };

  const midpointsOf = (columnId: string, excludeCardId: string | null): number[] => {
    return cardRects
      .filter((r) => r.columnId === columnId && r.cardId !== excludeCardId)
      .map((r) => (r.top + r.bottom) / 2);
  };

  const targetIdsOf = (columnId: string, excludeCardId: string | null): string[] => {
    return cardRects
      .filter((r) => r.columnId === columnId && r.cardId !== excludeCardId)
      .map((r) => r.cardId);
  };

  const insertPlaceholder = () => {
    const src = source;
    if (placeholder === null || src === null) return;
    if (src.kind === "card" && targetColumnId !== null) {
      const list = board.querySelector(`section.column[data-column-id="${targetColumnId}"] ol.cards`);
      if (list !== null) {
        const items = Array.from(list.children).filter((c) => c !== placeholder);
        const ref = items[targetIndex] ?? null;
        list.insertBefore(placeholder, ref);
        const h = cardRects.find((r) => r.cardId === src.cardId);
        if (h !== undefined) placeholder.style.height = `${h.bottom - h.top}px`;
      }
    }
  };

  const onMove = (x: number, y: number) => {
    pendingX = x;
    pendingY = y;
    if (raf === 0) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        const src = source;
        if (!active || src === null) return;
        moveGhost(pendingX, pendingY);
        updateTarget(src, pendingX, pendingY);
        // The edge scroll runs in its own frame loop, so holding still near an edge keeps scrolling.
        if (scrollRaf === 0) scrollTick();
      });
    }
  };

  // updateTarget picks the drop target under the pointer: a column tab first (P2-FIX-19), else the
  // column under x and the index under y; for a column drag, the index along x.
  const updateTarget = (src: DragSource, x: number, y: number) => {
    if (src.kind === "card") {
      const tab = tabAt(x, y);
      setTargetTab(tab);
      if (tab !== null) {
        // The card goes to the end of the tab's column; the placeholder leaves the visible column.
        placeholder?.remove();
        return;
      }
      // On a paged board a finger beyond the board's edge still means the column in view.
      const colId = columnUnderPointer(columnRects, paged ? clampToBoard(x) : x);
      if (colId !== null) {
        targetColumnId = colId;
        targetIndex = dropIndex(midpointsOf(colId, src.cardId), y);
        insertPlaceholder();
      }
    } else {
      // Column drag: index along x among the other columns.
      const others = columnRects.filter((r) => r.id !== src.columnId);
      targetIndex = dropIndex(others.map((r) => (r.left + r.right) / 2), x);
      targetColumnId = src.columnId;
    }
  };

  const clampToBoard = (x: number): number => {
    const r = board.getBoundingClientRect();
    return Math.min(Math.max(x, r.left), r.right - 1);
  };

  // scrollTick scrolls one step and runs again on the next frame while the pointer stays in a scroll
  // zone (also while a paged board waits at a column), with the drop target recomputed after every
  // step.
  const scrollTick = () => {
    scrollRaf = 0;
    const src = source;
    if (!active || src === null) return;
    const result = autoScroll(pendingX, pendingY);
    if (result === "idle") return;
    if (result === "moved") updateTarget(src, pendingX, pendingY);
    scrollRaf = requestAnimationFrame(scrollTick);
  };

  // scrollBoardBy scrolls the board and moves the cached column rects with it (re-reading them would
  // measure the placeholder too). It returns the distance actually scrolled.
  const scrollBoardBy = (delta: number): number => {
    const before = board.scrollLeft;
    board.scrollLeft = before + delta;
    const dx = board.scrollLeft - before;
    if (dx !== 0) columnRects = columnRects.map((r) => ({ ...r, left: r.left - dx, right: r.right - dx }));
    return dx;
  };

  // scrollPageBy scrolls the page: on a turned phone a column is as long as its cards, and the page
  // scrolls instead of the list (P2-FIX-50). The scroll event that follows reads every place again;
  // until then the cached ones move along.
  const scrollPageBy = (delta: number): boolean => {
    const page = document.scrollingElement ?? document.documentElement;
    const before = page.scrollTop;
    page.scrollTop = before + delta;
    const dy = page.scrollTop - before;
    if (dy === 0) return false;
    cardRects = cardRects.map((c) => ({ ...c, top: c.top - dy, bottom: c.bottom - dy }));
    tabRects = tabRects.map((t) => ({ ...t, top: t.top - dy, bottom: t.bottom - dy }));
    return true;
  };

  // pageScroll moves a paged board towards the next column in direction dir until that column
  // starts at alignX, then waits PAGE_DWELL_MS before the column after it.
  const pageScroll = (dir: number): ScrollResult => {
    const now = Date.now();
    if (now < dwellUntil) return "waiting";
    let next: { left: number } | undefined;
    for (const r of columnRects) {
      const ahead = dir > 0 ? r.left > alignX + ALIGN_TOLERANCE_PX : r.left < alignX - ALIGN_TOLERANCE_PX;
      if (ahead && (next === undefined || (dir > 0 ? r.left < next.left : r.left > next.left))) next = r;
    }
    if (next === undefined) return "idle";
    const distance = next.left - alignX;
    if (scrollBoardBy(Math.sign(distance) * Math.min(PAGE_STEP, Math.abs(distance))) === 0) return "idle";
    if (Math.abs(distance) <= PAGE_STEP) dwellUntil = now + PAGE_DWELL_MS; // the column is in view
    return "moved";
  };

  // autoScroll scrolls the board near its left or right edge and the target card list near its top
  // or bottom edge; the cached rects move with the scroll.
  const autoScroll = (x: number, y: number): ScrollResult => {
    if (targetTab !== null) return "idle"; // over a column tab: no scrolling
    let result: ScrollResult = "idle";
    const boardRect = board.getBoundingClientRect();
    const dirX = x < boardRect.left + AUTO_SCROLL_PX ? -1 : x > boardRect.right - AUTO_SCROLL_PX ? 1 : 0;
    if (dirX !== 0) {
      if (paged) result = pageScroll(dirX);
      else if (scrollBoardBy(dirX * AUTO_SCROLL_STEP) !== 0) result = "moved";
    } else {
      dwellUntil = 0; // leaving the edge ends the wait; coming back scrolls on at once
    }
    // vertical auto-scroll of the target card list
    const columnId = targetColumnId;
    if (source?.kind === "card" && columnId !== null) {
      const list = board.querySelector(`section.column[data-column-id="${columnId}"] ol.cards`);
      if (list !== null) {
        // The edge is that of the part of the list that is in the window.
        const r = list.getBoundingClientRect();
        const top = Math.max(r.top, 0);
        const bottom = Math.min(r.bottom, window.innerHeight);
        const dirY = y < top + AUTO_SCROLL_PX ? -1 : y > bottom - AUTO_SCROLL_PX ? 1 : 0;
        if (dirY !== 0) {
          const before = list.scrollTop;
          list.scrollTop = before + dirY * AUTO_SCROLL_STEP;
          const dy = list.scrollTop - before;
          if (dy !== 0) {
            cardRects = cardRects.map((c) =>
              c.columnId === columnId ? { ...c, top: c.top - dy, bottom: c.bottom - dy } : c,
            );
            result = "moved";
          } else if ((dirY < 0 ? r.top < 0 : r.bottom > window.innerHeight) && scrollPageBy(dirY * AUTO_SCROLL_STEP)) {
            result = "moved";
          }
        }
      }
    }
    return result;
  };

  // showColumn brings a column of a paged board fully into view after a drop, so the screen shows
  // where the card went instead of the column snapping happens to be nearest to.
  const showColumn = (columnId: string) => {
    const col = board.querySelector(`section.column[data-column-id="${columnId}"]`);
    if (col !== null) board.scrollLeft += col.getBoundingClientRect().left - alignX;
  };

  const finish = (drop: boolean) => {
    if (!active || source === null) {
      cleanupDrag();
      return;
    }
    const src = source;
    if (drop) {
      const tabs = opts.columnTabs;
      if (src.kind === "card" && targetTab !== null && tabs !== undefined) {
        // Dropped on a column tab (P2-FIX-19): the caller moves the card to that column's end and
        // decides whether that changes anything.
        const columnId = targetTab.id;
        const cardId = src.cardId;
        cleanupDrag();
        swallowClick = true;
        tabs.onCardDrop(cardId, columnId);
        return;
      }
      if (src.kind === "card" && targetColumnId !== null) {
        const ids = targetIdsOf(targetColumnId, src.cardId);
        const after = afterFor(ids, targetIndex);
        const sameList = targetColumnId === src.columnId;
        // isNoop needs the source list WITH the dragged id to find its current predecessor.
        const sourceIds = cardRects.filter((r) => r.columnId === src.columnId).map((r) => r.cardId);
        const columnId = targetColumnId;
        const showAfter = paged;
        if (!isNoop(sourceIds, src.cardId, sameList, after)) {
          const cardId = src.cardId;
          const a = after;
          cleanupDrag();
          if (showAfter) showColumn(columnId);
          swallowClick = true;
          opts.onCardDrop(cardId, columnId, a);
          return;
        }
        cleanupDrag();
        if (showAfter) showColumn(columnId);
        return;
      } else if (src.kind === "column") {
        const ids = columnRects.filter((r) => r.id !== src.columnId).map((r) => r.id);
        const after = afterFor(ids, targetIndex);
        const sourceIds = columnRects.map((r) => r.id);
        if (!isNoop(sourceIds, src.columnId, true, after)) {
          const columnId = src.columnId;
          const a = after;
          cleanupDrag();
          swallowClick = true;
          opts.onColumnDrop(columnId, a);
          return;
        }
      }
    }
    cleanupDrag();
  };

  const onPointerDown = (ev: Event) => {
    const e = ev as PointerEvent;
    // Only the primary finger/mouse starts a gesture, and never a second one while a drag runs: a
    // second finger must not take over the card being dragged (P2-FIX-06).
    if (e.isPrimary === false) return;
    if (active) return;
    // Rendering the move can remove the drop target before its click fires.
    // The next gesture owns its own click, even if the drop never sent one.
    swallowClick = false;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (!opts.canEdit()) return;
    const target = ev.target as HTMLElement | null;
    if (target === null) return;
    if (target.closest("input, textarea, .menu, .card-panel") !== null) return;

    const cardEl = target.closest("button.card") as HTMLElement | null;
    const colEl = target.closest("section.column > header") as HTMLElement | null;
    let src: DragSource | null = null;
    if (cardEl !== null) {
      src = {
        kind: "card",
        cardId: cardEl.getAttribute("data-card-id") ?? "",
        columnId: cardEl.closest("section.column")?.getAttribute("data-column-id") ?? "",
        el: cardEl,
      };
    } else if (colEl !== null && target.closest("button") === null) {
      const section = colEl.closest("section.column");
      src = { kind: "column", columnId: section?.getAttribute("data-column-id") ?? "", el: colEl };
    }
    if (src === null || (src.kind === "card" && src.cardId === "")) return;
    pointerId = e.pointerId;

    source = src;
    startX = e.clientX;
    startY = e.clientY;
    moved = false;
    touch = e.pointerType === "touch";
    if (touch) {
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (source !== null && !moved) startDrag(source, startX, startY);
      }, LONG_PRESS_MS);
    }
  };

  const onPointerMove = (ev: Event) => {
    const e = ev as PointerEvent;
    if (e.pointerId !== pointerId) return; // another finger: not this gesture
    if (source === null) return;
    // A mouse that moves without its button was released where this page could not see it. The
    // gesture is over: a card must not stick to the pointer.
    if (e.pointerType === "mouse" && (e.buttons & 1) === 0) {
      finish(false);
      return;
    }
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!active) {
      if (Math.hypot(dx, dy) > (e.pointerType === "touch" ? TOUCH_SLOP_PX : MOVE_THRESHOLD_PX)) {
        if (e.pointerType === "touch") {
          // moved before the long press elapsed → the user wants to scroll
          if (longPressTimer !== null) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          source = null;
          return;
        }
        moved = true;
        startDrag(source, e.clientX, e.clientY);
      }
      return;
    }
    onMove(e.clientX, e.clientY);
  };

  const onPointerUp = (ev: Event) => {
    const e = ev as PointerEvent;
    if (e.pointerId !== pointerId) return; // the other finger let go
    if (source === null) return;
    if (active) {
      // The last move may still wait for its frame: the drop goes where the pointer is now.
      updateTarget(source, e.clientX, e.clientY);
      finish(true);
    } else {
      // a plain click (no drag): let it through
      cleanupDrag();
    }
  };

  const onPointerCancel = (ev: Event) => {
    if ((ev as PointerEvent).pointerId !== pointerId) return;
    if (source !== null) finish(false);
  };

  const onKeyDown = (ev: Event) => {
    swallowClick = false;
    if ((ev as KeyboardEvent).key === "Escape" && active) finish(false);
  };

  const onClickCapture = (ev: Event) => {
    if (swallowClick) {
      ev.stopPropagation();
      ev.preventDefault();
      swallowClick = false;
    }
  };

  board.addEventListener("pointerdown", onPointerDown);
  board.addEventListener("pointermove", onPointerMove);
  // On the window: a press that leaves the board before the drag started is released elsewhere.
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);
  document.addEventListener("keydown", onKeyDown, true);
  board.addEventListener("click", onClickCapture, true);

  return () => {
    cleanupDrag();
    board.removeEventListener("pointerdown", onPointerDown);
    board.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    document.removeEventListener("keydown", onKeyDown, true);
    board.removeEventListener("click", onClickCapture, true);
  };
}
