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
import { listen } from "../listen";
import { cardIdOf, columnIdOf, columnsOf } from "./board-dom";
import { h } from "./dom";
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

// source is what a press took: a card, or a column, whose cardId is "".
type DragSource = { cardId: string; columnId: string; el: HTMLElement };

// Place is where a column, a card or a column tab lies; id is that of the column.
type Place = { el: HTMLElement; id: string; left: number; right: number; top: number; bottom: number };

// placeOf measures el; what pushes it down by pushed does not count.
function placeOf(el: HTMLElement, pushed = 0): Place {
  const { left, right, top, bottom } = el.getBoundingClientRect();
  return { el, id: columnIdOf(el), left, right, top: top - pushed, bottom: bottom - pushed };
}

// edgeOf says at which end of a range a pointer is that is near one: -1, 1, or 0 for neither.
const edgeOf = (at: number, start: number, end: number): number => (at < start + AUTO_SCROLL_PX ? -1 : at > end - AUTO_SCROLL_PX ? 1 : 0);

// enableDrag attaches one delegated pointerdown listener to board and returns a cleanup function.
export function enableDrag(board: HTMLElement, opts: DragOptions): () => void {
  let source: DragSource | null = null;
  let pointerId = 0;
  let startX = 0;
  let startY = 0;
  let active = false;
  let longPressTimer: ReturnType<typeof setTimeout> | undefined;
  let ghost: HTMLElement | null = null;
  // Where in the card the pointer took it, so the card does not jump when the drag starts.
  let grabX = 0;
  let grabY = 0;
  let touch = false;
  let placeholder: HTMLElement | null = null;
  let raf = 0;
  let scrollRaf = 0;
  let pointerX = 0;
  let pointerY = 0;
  let columns: Place[] = [];
  let cards: Place[] = [];
  let tabs: Place[] = [];
  let targetColumnId = "";
  let targetIndex = 0;
  let targetTab: HTMLElement | undefined;
  let paged = false; // the board snaps to columns: scroll one column at a time
  let alignX = 0; // the viewport x where a column in view starts (paged boards)
  let dwellUntil = 0;
  let swallowClick = false;
  let stopFollowing = (): void => undefined;

  const setActive = (on: boolean, dropped: DroppedCard | null = null) => {
    active = on;
    board.classList.toggle("drag-active", on);
    opts.onDragStateChange?.(on, dropped);
  };

  // pos is the new place of a card that was dropped there.
  const cleanupDrag = (pos: DroppedCard["pos"] = null) => {
    clearTimeout(longPressTimer);
    cancelAnimationFrame(raf);
    cancelAnimationFrame(scrollRaf);
    raf = scrollRaf = 0;
    setTargetTab(undefined);
    const at = ghost?.getBoundingClientRect();
    const dropped = at && source?.cardId ? { cardId: source.cardId, left: at.left, top: at.top, pos } : null;
    ghost?.remove();
    ghost = null;
    source?.el.classList.remove("dragging");
    source = null;
    stopFollowing();
    // The board remembers the places of the cards with the gap still open: it is where the card goes (P3-FIX-13).
    if (active) setActive(false, dropped);
    placeholder?.remove();
    placeholder = null;
  };

  // setTargetTab marks the column tab the card would drop on (P2-FIX-19).
  const setTargetTab = (tab: HTMLElement | undefined) => {
    targetTab?.classList.remove("drop-target");
    targetTab = tab;
    tab?.classList.add("drop-target");
  };

  // readPlaces measures the columns, the cards and the tabs as they lie without the placeholder: it
  // pushes the cards under it down by the distance to the item after it.
  const readPlaces = () => {
    const next = placeholder?.nextElementSibling;
    const by = placeholder && next ? next.getBoundingClientRect().top - placeholder.getBoundingClientRect().top : 0;
    columns = columnsOf(board).map((el) => placeOf(el));
    cards = Array.from(board.querySelectorAll<HTMLElement>("button.card")).map((el) => placeOf(el, el.closest(".drop-placeholder ~ li") ? by : 0));
    // A hidden tab is no drop target.
    tabs = (opts.columnTabs?.list() ?? []).map((el) => placeOf(el)).filter((t) => t.right > t.left);
  };

  // follow measures again after a scroll of the board, of a card list or of the page: the target is what
  // lies under the still pointer now.
  const follow = () => {
    if (!active) return;
    readPlaces();
    updateTarget();
  };

  // scrollBy scrolls el and reports whether it moved.
  const scrollBy = (el: Element, side: "scrollLeft" | "scrollTop", delta: number): boolean => {
    const before = el[side];
    el[side] = before + delta;
    if (el[side] === before) return false;
    follow();
    return true;
  };

  const startDrag = (src: DragSource, x: number, y: number) => {
    pointerX = x;
    pointerY = y;
    finishBoardMotion(); // the drag measures the cards where they belong
    // Whether the board snaps to one column at a time is read before drag-active turns that off.
    paged = !["", "none", undefined].includes(getComputedStyle(board).scrollSnapType);
    // A press on a column header gives the focus to the board, and Escape would draw its ring (P3-FIX-13).
    board.blur();
    dwellUntil = 0;
    setActive(true);
    source = src;
    src.el.classList.add("dragging");
    try {
      src.el.setPointerCapture(pointerId);
    } catch {
      // the pointer is gone, or the browser has no capture: the listeners stay on the board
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
    moveGhost();
    placeholder = h("li", "drop-placeholder");
    readPlaces();
    // The column in view is the one whose left edge is nearest to the board's left edge.
    const { left } = board.getBoundingClientRect();
    alignX = columns.map((c) => c.left).sort((a, b) => Math.abs(a - left) - Math.abs(b - left))[0] ?? left;
    if (src.cardId) aimAt(src.columnId);
    navigator.vibrate?.(10);
    // Capture: a scroll event of a list or of the board does not bubble.
    stopFollowing = listen(document, "scroll", follow, true);
  };

  const moveGhost = () => {
    if (ghost) ghost.style.transform = `translate(${pointerX - grabX}px, ${pointerY - grabY}px) rotate(var(--ghost-turn))`;
  };

  // othersIn lists the cards of a column without the one that is dragged.
  const othersIn = (columnId: string) => cards.filter((c) => c.id === columnId && cardIdOf(c.el) !== source?.cardId);

  const columnEl = (columnId: string) => board.querySelector(`section.column[data-column-id="${columnId}"]`);
  const listOf = (columnId: string) => columnEl(columnId)?.querySelector("ol.cards");

  // aimAt makes the place at the pointer's height in a column the target, and opens the gap there.
  const aimAt = (columnId: string) => {
    targetColumnId = columnId;
    targetIndex = dropIndex(othersIn(columnId).map((c) => (c.top + c.bottom) / 2), pointerY);
    const list = listOf(columnId);
    if (!placeholder || !list) return;
    const items = Array.from(list.children).filter((c) => c !== placeholder);
    list.insertBefore(placeholder, items[targetIndex] ?? null);
    const own = cards.find((c) => cardIdOf(c.el) === source?.cardId);
    if (own) placeholder.style.height = `${own.bottom - own.top}px`;
  };

  const onMove = (x: number, y: number) => {
    pointerX = x;
    pointerY = y;
    raf ||= requestAnimationFrame(() => {
      raf = 0;
      if (!active) return;
      moveGhost();
      updateTarget();
      // The edge scroll runs in its own frame loop, so holding still near an edge keeps scrolling.
      if (scrollRaf === 0) scrollTick();
    });
  };

  // updateTarget picks the drop target under the pointer: a column tab first (P2-FIX-19), else the
  // column under x and the index under y; for a column drag, the index along x among the other columns.
  const updateTarget = () => {
    const src = source;
    if (src?.cardId === "") {
      targetIndex = dropIndex(columns.filter((c) => c.id !== src.columnId).map((c) => (c.left + c.right) / 2), pointerX);
      return;
    }
    setTargetTab(tabs.find((t) => pointerX >= t.left && pointerX <= t.right && pointerY >= t.top && pointerY <= t.bottom)?.el);
    if (targetTab) {
      // The card goes to the end of the tab's column; the placeholder leaves the visible column.
      placeholder?.remove();
      return;
    }
    // On a paged board a finger beyond the board's edge still means the column in view.
    const { left, right } = board.getBoundingClientRect();
    const columnId = columnUnderPointer(columns, paged ? Math.min(Math.max(pointerX, left), right - 1) : pointerX);
    if (columnId !== null) aimAt(columnId);
  };

  // scrollTick scrolls one step and runs again on the next frame while the pointer stays in a scroll
  // zone (also while a paged board waits at a column).
  const scrollTick = () => {
    scrollRaf = active && autoScroll() ? requestAnimationFrame(scrollTick) : 0;
  };

  // pageScroll moves a paged board towards the next column in direction dir until that column
  // starts at alignX, then waits PAGE_DWELL_MS before the column after it.
  const pageScroll = (dir: number): boolean => {
    const now = Date.now();
    if (now < dwellUntil) return true;
    const distance = Math.min(...columns.map((c) => (c.left - alignX) * dir).filter((d) => d > ALIGN_TOLERANCE_PX));
    if (distance === Infinity || !scrollBy(board, "scrollLeft", dir * Math.min(PAGE_STEP, distance))) return false;
    if (distance <= PAGE_STEP) dwellUntil = now + PAGE_DWELL_MS; // the column is in view
    return true;
  };

  // autoScroll scrolls the board near its left or right edge and the target card list near its top
  // or bottom edge. It reports whether the next frame goes on.
  const autoScroll = (): boolean => {
    if (targetTab) return false; // over a column tab: no scrolling
    let goesOn = false;
    const { left, right } = board.getBoundingClientRect();
    const dirX = edgeOf(pointerX, left, right);
    if (dirX === 0) dwellUntil = 0; // leaving the edge ends the wait; coming back scrolls on at once
    else if (paged) goesOn = pageScroll(dirX);
    else goesOn = scrollBy(board, "scrollLeft", dirX * AUTO_SCROLL_STEP);
    const list = source?.cardId ? listOf(targetColumnId) : null;
    if (list) {
      // The edge is that of the part of the list that is in the window.
      const { top, bottom } = list.getBoundingClientRect();
      const dirY = edgeOf(pointerY, Math.max(top, 0), Math.min(bottom, innerHeight));
      const step = dirY * AUTO_SCROLL_STEP;
      // On a turned phone a column is as long as its cards, and the page scrolls instead of the list (P2-FIX-50).
      const isCut = dirY < 0 ? top < 0 : bottom > innerHeight;
      if (dirY !== 0 && (scrollBy(list, "scrollTop", step) || (isCut && scrollBy(document.scrollingElement ?? document.documentElement, "scrollTop", step)))) goesOn = true;
    }
    return goesOn;
  };

  // finish ends the drag. A drop that changes something is told to the caller when everything of the
  // drag is gone from the page.
  const finish = (drop: boolean) => {
    const src = source;
    let send: (() => void) | undefined;
    let show = "";
    let pos: DroppedCard["pos"] = null;
    if (drop && active && src) {
      const { cardId, columnId: from } = src;
      const to = targetColumnId;
      if (!cardId) {
        const ids = columns.map((c) => c.id);
        const after = afterFor(ids.filter((id) => id !== from), targetIndex);
        if (!isNoop(ids, from, true, after)) send = () => opts.onColumnDrop(from, after);
      } else if (targetTab) {
        // Dropped on a column tab (P2-FIX-19): the caller moves the card to that column's end and
        // decides whether that changes anything.
        const tab = columnIdOf(targetTab);
        send = () => opts.columnTabs?.onCardDrop(cardId, tab);
        pos = { columnId: tab, after: "" }; // at the end
      } else {
        const after = afterFor(othersIn(to).map((c) => cardIdOf(c.el)), targetIndex);
        // isNoop needs the source list WITH the dragged id to find its current predecessor.
        const sourceIds = cards.filter((c) => c.id === from).map((c) => cardIdOf(c.el));
        if (!isNoop(sourceIds, cardId, to === from, after)) {
          send = () => opts.onCardDrop(cardId, to, after);
          pos = { columnId: to, after };
        }
        if (paged) show = to;
      }
    }
    cleanupDrag(pos);
    // On a paged board the screen shows where the card went, instead of the column snapping is nearest to. The
    // end of the drag builds the board again, so the column is looked up only now.
    const column = columnEl(show);
    if (column) board.scrollLeft += column.getBoundingClientRect().left - alignX;
    if (!send) return;
    swallowClick = true;
    send();
  };

  const onPointerDown = (e: PointerEvent) => {
    // Only the primary finger/mouse starts a gesture, and never a second one while a drag runs: a
    // second finger must not take over the card being dragged (P2-FIX-06).
    if (e.isPrimary === false || active) return;
    // Rendering the move can remove the drop target before its click fires.
    // The next gesture owns its own click, even if the drop never sent one.
    swallowClick = false;
    touch = e.pointerType === "touch";
    if ((e.button !== 0 && e.pointerType === "mouse") || !opts.canEdit()) return;
    // A card, or the header of a column beside its buttons.
    const target = e.target as HTMLElement;
    const card = target.closest<HTMLElement>("button.card");
    const el = card ?? (target.closest("button, input, textarea, .menu") ? null : target.closest<HTMLElement>("section.column > header"));
    if (!el) return;
    const src = { cardId: cardIdOf(card), columnId: columnIdOf(el), el };
    source = src;
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    if (touch) longPressTimer = setTimeout(() => startDrag(src, startX, startY), LONG_PRESS_MS);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerId !== pointerId || !source) return; // another finger: not this gesture
    // A mouse that moves without its button was released where this page could not see it. The
    // gesture is over: a card must not stick to the pointer.
    if (e.pointerType === "mouse" && (e.buttons & 1) === 0) {
      finish(false);
    } else if (active) {
      onMove(e.clientX, e.clientY);
    } else if (Math.hypot(e.clientX - startX, e.clientY - startY) > (touch ? TOUCH_SLOP_PX : MOVE_THRESHOLD_PX)) {
      if (touch) cleanupDrag(); // moved before the long press elapsed: the person wants to scroll
      else startDrag(source, e.clientX, e.clientY);
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    if (e.pointerId !== pointerId || !source) return; // the other finger let go
    if (active) {
      // The last move may still wait for its frame: the drop goes where the pointer is now.
      pointerX = e.clientX;
      pointerY = e.clientY;
      updateTarget();
    }
    finish(true); // a plain click (no drag) goes through
  };

  const onPointerCancel = (e: PointerEvent) => {
    if (e.pointerId === pointerId) finish(false);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    swallowClick = false;
    if (ev.key === "Escape" && active) finish(false);
  };

  const onClickCapture = (ev: Event) => {
    if (!swallowClick) return;
    ev.stopPropagation();
    ev.preventDefault();
    swallowClick = false;
  };

  const stops = [
    listen(board, "pointerdown", onPointerDown),
    listen(board, "pointermove", onPointerMove),
    // On the window: a press that leaves the board before the drag started is released elsewhere.
    listen(window, "pointerup", onPointerUp),
    listen(window, "pointercancel", onPointerCancel),
    listen(document, "keydown", onKeyDown, true),
    // While dragging on touch, stop the page from scrolling. Always there: Safari on a phone does not let a listener
    // stop the scroll that was added after the finger went down.
    listen(board, "touchmove", (ev) => active && ev.preventDefault(), { passive: false }),
    listen(board, "click", onClickCapture, true),
  ];
  return () => {
    cleanupDrag();
    for (const stop of stops) stop();
  };
}
