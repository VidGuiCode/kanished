// Motion (P2-FIX-49, D-031). One place for every animation that a stylesheet cannot do by itself:
//
//  - The board is rebuilt from scratch on every change (D-027), so a card that moves is a new
//    element in a new place. captureBoard() remembers where the cards and columns are on the
//    screen before the rebuild, and playBoard() lets each one glide from there to its new place
//    ("first, last, invert, play"). A change that another person made is seen the same way.
//  - An element that closes (a drawer, a dialog, a sheet) is removed at once, as before: focus,
//    inert and every query see the final state. leave() shows a dead copy of it on its way out.
//
// Everything here is decoration. Nothing waits for an animation, no state depends on one, and with
// "reduce motion", in a hidden tab and in a browser without the Web Animations API the functions do
// nothing. Only transform and opacity are animated, so no frame needs a layout.
import { h } from "./dom";

const MOVE_MS = 260;
const ENTER_MS = 200;
const LEAVE_MS = 160;
const EASE_OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const EASE_IN = "cubic-bezier(0.4, 0, 0.9, 0.6)";

// A rebuild that moves more than this many cards (a new sort order on a big board) is shown
// without motion: nobody can follow it, and it would cost frames.
const MAX_MOVES = 80;

// prefersReducedMotion says that the person asked their system for less motion.
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// canAnimate is the one question every animation asks first.
export function canAnimate(): boolean {
  return typeof Element.prototype.animate === "function" && !document.hidden && !prefersReducedMotion();
}

// The animations of the board that run, so a drag can end them (it measures the cards), and with
// what each one needs to go on in a board that was built again.
type Running = { animation: Animation; el: Element; frames: Keyframe[]; ms: number; easing: string; began: number };
let running: Running[] = [];

function play(el: Element, frames: Keyframe[], ms: number, easing: string, began = performance.now()): Animation {
  const animation = el.animate(frames, { duration: ms, easing });
  running.push({ animation, el, frames, ms, easing, began });
  const forget = (): void => {
    running = running.filter((r) => r.animation !== animation);
  };
  animation.addEventListener("finish", forget);
  animation.addEventListener("cancel", forget);
  return animation;
}

// finishBoardMotion puts everything on the board in its final place now.
export function finishBoardMotion(): void {
  for (const { animation } of [...running]) animation.cancel();
  running = [];
}

// nameOf says which part of the board an animated element is: a card, a column or a count.
function nameOf(el: Element): string {
  const columnId = el.closest("[data-column-id]")?.getAttribute("data-column-id") ?? "";
  if (el.matches(".column-count")) return `count:${columnId}`;
  if (el.matches("section.column")) return `column:${columnId}`;
  return `card:${(el.matches("[data-card-id]") ? el : el.querySelector("[data-card-id]"))?.getAttribute("data-card-id") ?? ""}`;
}

// orderOf writes down which cards stand in which columns, in order.
function orderOf(board: HTMLElement): string {
  return columnsOf(board)
    .map((column) => `${column.getAttribute("data-column-id") ?? ""}:${cardsOf(column).map((c) => c.getAttribute("data-card-id") ?? "").join(",")}`)
    .join(";");
}

// Under is an animation of the board before a rebuild, and whether its card was crossing the board.
type Under = Running & { flies: boolean };

// takeRunning ends the animations of the old elements and returns them by the name of their part.
function takeRunning(): Map<string, Under> {
  const old = new Map<string, Under>();
  for (const r of running) old.set(nameOf(r.el), { ...r, flies: r.el.matches(".in-flight") });
  finishBoardMotion();
  return old;
}

// goOn lets an animation of an old element run on in the new one. The clock says how far it is: a new
// animation stands still until the next frame, and a quick row of rebuilds would hold it in the air.
// A list that has to scroll by now clips again: a flight would push what is under it off the board.
function goOn(el: Element, { frames, ms, easing, began, flies }: Under, scrolls = false): void {
  const at = performance.now() - began;
  if (at >= ms) return;
  const animation = flies && !scrolls ? fly(el, frames, began) : play(el, frames, ms, easing, began);
  animation.currentTime = at;
}

// goOnAll does that for the whole board.
function goOnAll(board: HTMLElement): void {
  const old = takeRunning();
  // The lists are read before the first animation starts: a card under way counts as overflow.
  const scrolling = Array.from(board.querySelectorAll(".cards")).filter(scrollsNow);
  for (const el of Array.from(board.querySelectorAll("section.column, .column-count, .card-item"))) {
    const under = old.get(nameOf(el));
    if (under !== undefined) goOn(el, under, scrolling.some((list) => list.contains(el)));
  }
}

function scrollsNow(list: Element): boolean {
  return list.scrollHeight > list.clientHeight + 1;
}

// Spot is where something is seen, and home the place it is on its way to: the same, unless it moves.
type Place = { left: number; top: number };
type Spot = Place & { home: Place };

// spotOf reads both. moving is the element whose transform moves el: el itself or a part around it.
function spotOf(el: Element, moving: readonly Element[]): Spot {
  const box = el.getBoundingClientRect();
  const home = { left: box.left, top: box.top };
  for (const m of moving) {
    if (!running.some((r) => r.el === m)) continue;
    const t = /^matrix\((.+)\)$/.exec(getComputedStyle(m).transform)?.[1]?.split(",").map(Number);
    if (t === undefined || t.length !== 6) continue;
    const [scale, , , , x, y] = t as [number, number, number, number, number, number];
    home.left -= x + ((box.width / scale) * (1 - scale)) / 2;
    home.top -= y + ((box.height / scale) * (1 - scale)) / 2;
  }
  return { left: box.left, top: box.top, home };
}

const near = (a: Place, b: Place): boolean => Math.abs(a.left - b.left) <= 1 && Math.abs(a.top - b.top) <= 1;

// BoardSnapshot is where the cards and the columns were on the screen before a rebuild, and what
// the column counts said.
export type BoardSnapshot = {
  cards: Map<string, Spot & { columnId: string }>;
  columns: Map<string, Spot & { count: string }>;
  order: string;
};

// captureBoard reads the positions before the rebuild. While an animation runs it reads where the
// card is seen right now, so a second change continues the movement instead of jumping.
export function captureBoard(board: HTMLElement): BoardSnapshot | null {
  if (!canAnimate() || !board.isConnected || board.offsetWidth === 0) return null;
  const snapshot: BoardSnapshot = { cards: new Map(), columns: new Map(), order: orderOf(board) };
  for (const column of columnsOf(board)) {
    const columnId = column.getAttribute("data-column-id") ?? "";
    snapshot.columns.set(columnId, { ...spotOf(column, [column]), count: countOf(column)?.textContent ?? "" });
    for (const card of cardsOf(column)) {
      snapshot.cards.set(card.getAttribute("data-card-id") ?? "", { ...spotOf(card, [itemOf(card), column]), columnId });
    }
  }
  return snapshot;
}

// playBoard animates from the snapshot to the board as it is now: cards and columns glide to
// their new place, new cards appear, a count that changed gives a short nod. dropped is the card a
// drag just let go: it starts where the pointer left it.
export function playBoard(board: HTMLElement, from: BoardSnapshot | null, dropped: DroppedCard | null = null): void {
  if (from === null || !canAnimate()) {
    finishBoardMotion(); // what still runs belongs to a board that is gone
    return;
  }
  // The server's answer to a change builds the board again a moment later, with every card where it
  // was: what moves goes on, and does not start over (P2-FIX-50).
  if (dropped === null && running.length > 0 && from.order === orderOf(board)) {
    goOnAll(board);
    return;
  }
  // Another change came while something moves. What is on its way to the same place goes on; what has
  // another place now goes there from where it is seen.
  const old = takeRunning();
  if (dropped !== null) {
    const before = from.cards.get(dropped.cardId);
    if (before !== undefined) from.cards.set(dropped.cardId, { ...before, left: dropped.left, top: dropped.top });
  }
  // Read everything first, then start the animations: a write between two reads would make the
  // browser lay the page out once per card.
  const moves: Array<() => void> = [];
  const phone = getComputedStyle(board).scrollSnapType.startsWith("x");
  for (const column of columnsOf(board)) {
    const columnId = column.getAttribute("data-column-id") ?? "";
    const was = from.columns.get(columnId);
    const box = column.getBoundingClientRect();
    const columnX = was === undefined ? 0 : was.left - box.left;
    const slides = old.get(`column:${columnId}`);
    if (was === undefined) {
      if (from.columns.size > 0) moves.push(() => enter(column));
      continue; // its cards come with it
    }
    // On a phone the columns are pages: they do not slide past each other.
    if (slides !== undefined && Math.abs(was.home.left - box.left) <= 1) moves.push(() => goOn(column, slides));
    else if (Math.abs(columnX) > 1 && !phone) moves.push(() => glide(column, columnX, 0));
    const count = countOf(column);
    const nods = old.get(`count:${columnId}`);
    if (count !== null && nods !== undefined && was.count === count.textContent) moves.push(() => goOn(count, nods));
    else if (count !== null && was.count !== count.textContent) {
      moves.push(() => play(count, [{ transform: "scale(1)" }, { transform: "scale(1.22)" }, { transform: "scale(1)" }], MOVE_MS, "ease-out"));
    }
    const list = column.querySelector<HTMLElement>(".cards");
    const view = list?.getBoundingClientRect();
    if (list === null || view === undefined) continue;
    const scrolls = scrollsNow(list);
    for (const card of cardsOf(column)) {
      const item = itemOf(card);
      const spot = card.getBoundingClientRect();
      if (spot.bottom < view.top || spot.top > view.bottom) continue; // scrolled out of the list
      const id = card.getAttribute("data-card-id") ?? "";
      const seen = from.cards.get(id);
      if (seen === undefined) {
        moves.push(() => enter(item));
        continue;
      }
      const under = dropped?.cardId === id ? undefined : old.get(`card:${id}`);
      if (under !== undefined && seen.columnId === columnId && near(seen.home, spot)) {
        moves.push(() => goOn(item, under, scrolls));
        continue;
      }
      const x = seen.left - spot.left - columnX;
      const y = seen.top - spot.top;
      if (Math.abs(x) <= 1 && Math.abs(y) <= 1) continue;
      const crossed = seen.columnId !== columnId || dropped?.cardId === id || under?.flies === true;
      if (!crossed) {
        moves.push(() => glide(item, 0, y));
      } else if (phone && dropped?.cardId !== id && under?.flies !== true) {
        moves.push(() => enter(item)); // it comes from another page
      } else if (scrolls) {
        // A list that scrolls clips what is outside it, so the card comes in from the side it
        // came from instead of crossing the board.
        moves.push(() => glide(item, Math.sign(x) * Math.min(Math.abs(x), 28), Math.sign(y) * Math.min(Math.abs(y), 28), true));
      } else {
        moves.push(() => fly(item, glideFrames(x, y)));
      }
    }
  }
  if (moves.length > MAX_MOVES) return;
  for (const move of moves) move();
}

function columnsOf(board: HTMLElement): HTMLElement[] {
  return Array.from(board.querySelectorAll<HTMLElement>("section.column"));
}

function cardsOf(column: HTMLElement): HTMLElement[] {
  return Array.from(column.querySelectorAll<HTMLElement>(".card[data-card-id]"));
}

function itemOf(card: HTMLElement): HTMLElement {
  return card.closest<HTMLElement>(".card-item") ?? card;
}

function countOf(column: HTMLElement): HTMLElement | null {
  return column.querySelector<HTMLElement>(".column-count");
}

// fly lets a card cross the board: its list does not clip it on the way.
function fly(item: Element, frames: Keyframe[], began?: number): Animation {
  const list = item.closest(".cards");
  list?.classList.add("has-flight");
  item.classList.add("in-flight");
  const end = (): void => {
    item.classList.remove("in-flight");
    if (list?.querySelector(".in-flight") === null) list.classList.remove("has-flight"); // another one may still come
  };
  const flight = play(item, frames, MOVE_MS, EASE_OUT, began);
  flight.addEventListener("finish", end);
  flight.addEventListener("cancel", end);
  return flight;
}

function glideFrames(x: number, y: number, fade = false): Keyframe[] {
  const start: Keyframe = { transform: `translate(${String(x)}px, ${String(y)}px)` };
  const end: Keyframe = { transform: "none" };
  if (fade) {
    start.opacity = 0;
    end.opacity = 1;
  }
  return [start, end];
}

function glide(el: HTMLElement, x: number, y: number, fade = false): Animation {
  return play(el, glideFrames(x, y, fade), MOVE_MS, EASE_OUT);
}

function enter(el: HTMLElement): Animation {
  return play(el, [{ opacity: 0, transform: "translateY(-6px) scale(0.98)" }, { opacity: 1, transform: "none" }], ENTER_MS, EASE_OUT);
}

// DroppedCard is where the card of a drag was let go (ui/drag.ts).
export type DroppedCard = { cardId: string; left: number; top: number };

// Exit is how an element leaves: it fades, or it slides out over the edge it came from.
export type Exit = "fade" | "right" | "down" | "shrink";

const EXIT_FRAMES: Record<Exit, Keyframe> = {
  fade: { opacity: 0 },
  right: { opacity: 0, transform: "translateX(2.5rem)" },
  down: { transform: "translateY(calc(100% + 1rem))" },
  shrink: { opacity: 0, transform: "scale(0.97)" },
};

// leave removes el at once and lets a copy of it fade or slide out in its place. The copy is dead:
// inert, hidden from a screen reader, without ids and focus keys, and it takes no click. An element
// that a finger has pulled down (ui/sheet-drag.ts) leaves from where the finger let it go.
export function leave(el: HTMLElement, exit: Exit): void {
  const parent = el.parentElement;
  if (!el.isConnected || parent === null || !canAnimate()) {
    el.remove();
    return;
  }
  const copy = el.cloneNode(true) as HTMLElement;
  // A cloned field keeps its text, but a cloned select shows its first option.
  const selects = copy.querySelectorAll("select");
  el.querySelectorAll("select").forEach((select, i) => {
    const twin = selects[i];
    if (twin !== undefined) twin.selectedIndex = select.selectedIndex;
  });
  for (const node of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
    for (const name of ["id", "data-focus-key", "role", "aria-modal", "aria-live"]) node.removeAttribute(name);
  }
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  copy.classList.add("is-leaving");
  copy.style.animation = "none";
  const scrollTop = el.scrollTop;
  const pulled = el.style.transform;
  el.replaceWith(copy);
  copy.scrollTop = scrollTop;
  const from: Keyframe = { opacity: getComputedStyle(copy).opacity };
  if (pulled !== "") from.transform = pulled;
  const animation = copy.animate([from, EXIT_FRAMES[exit]], { duration: LEAVE_MS, easing: EASE_IN, fill: "forwards" });
  const gone = (): void => copy.remove();
  animation.addEventListener("finish", gone);
  animation.addEventListener("cancel", gone);
}

// celebrate shows the one short burst when a card reaches Done. It lies over the page, takes no
// click and changes no layout.
export function celebrate(root: HTMLElement): void {
  if (prefersReducedMotion() || root.querySelector(".finish-burst") !== null) return;
  const burst = h("div", { class: "finish-burst", "aria-hidden": "true" });
  root.append(burst);
  setTimeout(() => burst.remove(), 750);
}
