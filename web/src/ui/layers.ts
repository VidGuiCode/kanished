// The browser's Back button closes what is on top (P3-FIX-12, D-038). Every layer over a page (a drawer, a dialog, a
// menu) tells this file that it is open, and nothing else knows about the history:
//
//  - each open layer has an entry of its own in the history: the one of the page again, with a number as its mark
//    and nothing else. Back leaves that entry, and the layer closes with its own close, the one of Escape;
//  - a layer that is closed any other way leaves an entry behind, and the page steps out of it at once, so that Back
//    has no step that does nothing. Such an entry can also be there after a reload, or after Forward;
//  - a step back takes the browser a moment. What changes the address meanwhile waits in onPage.
//
// The layers are counted one task after a change, so a menu item that opens a dialog, or a dialog that opens another
// one, changes nothing in the history. There is no entry
//
//  - without a press since the last step: Chrome leaves the whole app on Back when a page adds such an entry. The next
//    press makes it;
//  - while the address shows a key, so that no second entry holds it. Whoever takes the key away calls countLayers;
//  - on the page where an AI app signs in: the page must not stay in the history when the browser goes back to the app.
import { listen } from "../listen";

const MARK = "kanishedLayer";

const open: (() => void)[] = []; // the close of each open layer, the one on top last
let waiting: (() => void)[] | null = null; // while the page steps back by itself: what comes after it
let pressed = false; // since the last step of the browser
let path = "";
let at = 0; // the number on the entry the page stood on last
let timer: ReturnType<typeof setTimeout>;

const mark = (): number => Number((history.state as Record<string, unknown> | null)?.[MARK] ?? 0);

// countLayers looks one task later whether the history fits the open layers.
export function countLayers(): void {
  clearTimeout(timer);
  timer = setTimeout(sync, 0);
}

// sync brings the history in line with the open layers.
function sync(): void {
  path = location.pathname;
  at = mark();
  if (waiting) return;
  // Not in stepped: Safari scrolls the page right after popstate, and asks this only then.
  if (at === 0) history.scrollRestoration = "auto";
  if (at > open.length) {
    stepTo(open.length);
  } else if (at < open.length && pressed && !location.hash && path !== "/oauth/authorize") {
    history.scrollRestoration = "manual"; // the page behind stays where it is scrolled to when the layer closes
    while (at < open.length) history.pushState({ ...history.state, [MARK]: ++at }, "");
  }
}

// stepTo goes back to the entry with the number n; -1 is the one before the page.
function stepTo(n: number): void {
  waiting = [];
  history.go(n - mark());
}

// stepped hears of every step before the router does. A step between the layers of one page ends here.
function stepped(ev: Event): void {
  const from = at;
  const next = waiting;
  waiting = null;
  at = mark();
  if (location.pathname === path && !location.hash && from + at > 0) {
    ev.stopImmediatePropagation();
    // The person pressed Back: the one on top goes first. A question that a close asks stays.
    if (!next) for (const close of open.slice(at).reverse()) close();
  }
  if (!next) pressed = false;
  countLayers();
  next?.forEach((run) => run());
}

listen(window, "popstate pageshow", stepped);
// Only what Chrome counts as a press too: not a finger that goes down or scrolls, nor Escape, Alt (of Alt + Left), Shift.
listen(
  window,
  "click keydown",
  (ev) => {
    if (ev.type !== "click" && !/^(.|Enter|Tab)$/.test((ev as KeyboardEvent).key)) return;
    pressed = true;
    countLayers();
  },
  true,
);

// addLayer tells that a layer opened. It returns the function that tells that it closed.
export function addLayer(close: () => void): () => void {
  open.push(close);
  countLayers();
  return () => {
    const i = open.indexOf(close);
    if (i >= 0) open.splice(i, 1);
    countLayers();
  };
}

// onPage runs then when the history stands on the entry of the page itself, at once if it does. Everything that
// changes the address goes through it, so that a new page takes the place of the layers' entries.
export function onPage(then: () => void): void {
  if (!waiting) {
    if (mark() === 0) {
      history.scrollRestoration = "auto";
      return then();
    }
    stepTo(0);
  }
  waiting?.push(() => onPage(then));
}

// leavePage goes one step back from the page, whatever is open on it. No layer gets an entry meanwhile: it would come
// before the step, which then ends on the page again.
export function leavePage(): void {
  onPage(() => stepTo(-1));
}
