// Modal drawers (P2-FIX-30). Every side panel (ui/side-panel.ts) and the card panel are drawers at
// the right edge of the window, and this file is the one place that makes a drawer modal, so a new
// drawer gets all of it by calling openDrawer:
//
//  - a backdrop under the drawer dims the rest of the app, and a click on it closes the
//    drawer with the drawer's own close, the one its Close button and Escape use;
//  - everything under the drawer is inert: no click, no Tab stop, nothing for a screen reader;
//  - Tab stays inside the drawer;
//  - the drawer is registered with the panels registry, so leaving the room closes it.
//
// The drawers form a stack: a card opened from Archived lies on Archived, with a backdrop of its
// own between the two, and Archived is inert until the card closes. A backdrop and its drawer
// share --layer-panel and sit next to each other in document.body, so the order in the document is
// the order on the screen (P2-FIX-05) and dialogs, menus and toasts stay above both.
import { listen } from "../listen";
import { closeDialogsOf } from "./dialog";
import { h } from "./dom";
import { focusKeySelector } from "./focus-keep";
import { addLayer } from "./layers";
import { isPhoneLayout } from "./media";
import { closeMenuOf } from "./menu";
import { leave } from "./motion";
import { registerPanel } from "./panels";
import { enableSheetDrag } from "./sheet-drag";

type Drawer = { panel: HTMLElement; backdrop: HTMLElement };

// The open drawers, lowest first. The last one is on top.
const stack: Drawer[] = [];
let stopKeys = (): void => {}; // runs while one is open

// The elements this file made inert, so it only takes back what it set.
const inerted = new Set<Element>();

// What may lie above a drawer or must keep talking while one is open, and so is never made inert:
// the backdrops (they take the click that closes), dialogs and menus (their layers are above the
// panel layer, and a drawer opens them), and the live regions of ui/announce.ts (an inert live
// region is silent). A toast (ui/toast.ts) is above every drawer too, and its action must stay in
// reach when a drawer opens while it shows.
const NEVER_INERT = '.drawer-backdrop, .dialog-backdrop, .menu, .toast, [aria-live], [role="alert"]';

// A dialog or a menu above the drawer has its own keyboard rules; the drawer leaves Tab to it.
const ABOVE_A_DRAWER = ".dialog-backdrop, .menu";

// The bar of a drawer that a finger can pull: the card's top bar, or the head of a side panel. A
// press on a control in it belongs to the control.
const SHEET_HANDLE = ".card-panel-top, .side-panel > :first-child";
const CONTROL = "button, input, select, textarea, a";

const TABBABLE = "button, input, select, textarea, a[href], [tabindex]";

// A pointer that moved further than this between press and release dragged; it did not click. The
// same distance starts a card drag with the mouse (ui/drag.ts).
const DRAG_PX = 5;

function topDrawer(): Drawer | undefined {
  return stack[stack.length - 1];
}

// tabStops lists what Tab reaches inside a drawer, in document order: enabled controls that are
// shown. Of a radio group only the checked radio is a stop, as in the browser.
function tabStops(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => {
    if (el.hasAttribute("disabled") || el.tabIndex < 0) return false;
    if (el.closest("[hidden]") !== null) return false;
    // jsdom has no layout and no checkVisibility; a browser also drops what CSS hides.
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return false;
    if (el instanceof HTMLInputElement && el.type === "radio" && !el.checked) {
      const group = Array.from(panel.querySelectorAll<HTMLInputElement>('input[type="radio"]')).filter((r) => r.name === el.name);
      if (group.some((r) => r.checked)) return false;
    }
    return true;
  });
}

// onKeyDown keeps Tab inside the top drawer: from its last stop to its first, and back. Inside the
// drawer the browser moves the focus itself; only the two ends and a focus that is outside the
// drawer are handled here. Should the browser's last stop ever differ from the computed one, the
// page under the drawer is inert, so the focus still cannot land on it.
function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key !== "Tab") return;
  const top = topDrawer();
  if (top === undefined) return;
  const active = document.activeElement;
  if (active instanceof Element && active.closest(ABOVE_A_DRAWER) !== null) return;
  const stops = tabStops(top.panel);
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (first === undefined || last === undefined) {
    ev.preventDefault(); // nothing to stop at: the focus stays where it is
    return;
  }
  if (!top.panel.contains(active)) {
    ev.preventDefault();
    (ev.shiftKey ? last : first).focus();
  } else if (ev.shiftKey && active === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && active === last) {
    ev.preventDefault();
    first.focus();
  }
}

// sync makes the page match the stack: everything in document.body under the top drawer is inert
// (the app itself and the drawers lower in the stack), and nothing is once no drawer is open.
// What is added to the body later (a menu, a dialog, a live region) is not touched. A drawer whose
// panel left the document without its close (a test that empties the body) is forgotten here.
function sync(): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const drawer = stack[i];
    if (drawer !== undefined && !drawer.panel.isConnected) {
      drawer.backdrop.remove();
      stack.splice(i, 1);
    }
  }
  const top = topDrawer();
  // One dim for the page, however many drawers are open (P2-FIX-35): only the backdrop of the top
  // drawer dims. Two dims on top of each other made the board near black in the dark theme.
  for (const drawer of stack) drawer.backdrop.classList.toggle("is-covered", drawer !== top);
  const wanted = new Set<Element>();
  if (top !== undefined) {
    for (const el of Array.from(document.body.children)) {
      if (el !== top.panel && !el.matches(NEVER_INERT)) wanted.add(el);
    }
  }
  for (const el of Array.from(inerted)) {
    if (wanted.has(el)) continue;
    el.removeAttribute("inert");
    inerted.delete(el);
  }
  for (const el of wanted) {
    // An element that is inert for a reason of its own stays as it is and is not taken back later.
    if (inerted.has(el) || el.hasAttribute("inert")) continue;
    el.setAttribute("inert", "");
    inerted.add(el);
  }
  stopKeys();
  if (top !== undefined) stopKeys = listen(document, "keydown", onKeyDown, true);
}

// keepFocusInTop runs after a drawer closed. The closing drawer gives the focus to its opener
// itself; where that opener is under another drawer (a header button, while the card that was
// under the closed drawer is still open) it is inert and cannot take it. The focus then goes to
// what had it when the closed drawer opened, if that is in the drawer now on top, or to that
// drawer's first stop, so it is never left on the page behind.
function keepFocusInTop(opener: HTMLElement | null, openerKey: string | null): void {
  const top = topDrawer();
  if (top === undefined) return;
  const active = document.activeElement;
  if (top.panel.contains(active)) return;
  if (active instanceof Element && active.closest(ABOVE_A_DRAWER) !== null) return;
  if (opener !== null && top.panel.contains(opener)) {
    opener.focus();
    return;
  }
  const rebuilt = openerKey === null ? null : top.panel.querySelector<HTMLElement>(focusKeySelector(openerKey));
  if (rebuilt !== null) {
    rebuilt.focus();
    return;
  }
  tabStops(top.panel)[0]?.focus();
}

// openDrawer makes panel a modal drawer and puts it into the document, on top of every drawer
// that is open. close is the drawer's own close; it must call the function returned here, which
// takes the drawer and its backdrop out of the document and gives the page back. Call that
// function before the focus goes back to the opener: an inert opener cannot take it.
export function openDrawer(panel: HTMLElement, close: () => void): () => void {
  const active = document.activeElement;
  const opener = active instanceof HTMLElement && active !== document.body ? active : null;
  const openerKey = opener?.getAttribute("data-focus-key") ?? null;

  const backdrop = h("div", "drawer-backdrop");
  const drawer: Drawer = { panel, backdrop };
  // Where the pointer went down on the backdrop, to tell a click from a drag.
  let pressedAt: { x: number; y: number } | null = null;
  backdrop.addEventListener("pointerdown", (ev) => {
    pressedAt = { x: ev.clientX, y: ev.clientY };
  });
  backdrop.addEventListener("click", (ev) => {
    const press = pressedAt;
    pressedAt = null;
    // A drag closes nothing. Someone who presses on a card they see behind the backdrop and moves
    // it wants to drag that card, not to close the drawer; with a mouse the browser still sends a
    // click when the button comes up over the backdrop.
    if (press !== null && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > DRAG_PX) return;
    // The second click of a double click closes nothing: the first one opened this drawer (a
    // double-clicked card tile), and the drawer would be gone as soon as it showed.
    if (ev.detail > 1) return;
    if (topDrawer() === drawer) close();
  });
  // The wheel over the backdrop does not scroll the page under it.
  backdrop.addEventListener("wheel", (ev) => ev.preventDefault(), { passive: false });

  panel.setAttribute("aria-modal", "true");
  document.body.append(backdrop, panel);
  // On a phone a drawer is a sheet: its top bar pulls it down (P2-FIX-50).
  enableSheetDrag(panel, {
    isHandle: (el) => isPhoneLayout() && el.closest(SHEET_HANDLE) !== null && el.closest(CONTROL) === null,
    close: () => {
      if (topDrawer() === drawer) close();
    },
  });
  const unregister = registerPanel(close);
  const gone = addLayer(close);
  stack.push(drawer);
  sync();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    unregister();
    gone();
    // A question that was asked from this drawer goes with it (P2-FIX-32): "Delete card?" must
    // never stand alone over the board after its card closed.
    closeDialogsOf(panel);
    closeMenuOf(panel);
    const at = stack.indexOf(drawer);
    if (at >= 0) stack.splice(at, 1);
    // The dim of a drawer that lies on another one was the only dim: it goes at once, because the
    // drawer below dims the page again in the same frame.
    if (topDrawer() === undefined) leave(backdrop, "fade");
    else backdrop.remove();
    leave(panel, isPhoneLayout() ? "down" : "right");
    sync();
    // One microtask later, when the drawer's close has given the focus to its opener.
    queueMicrotask(() => keepFocusInTop(opener, openerKey));
  };
}

// raiseDrawer puts an open drawer on top of the others, with its backdrop under it.
export function raiseDrawer(panel: HTMLElement): void {
  const at = stack.findIndex((d) => d.panel === panel);
  const drawer = stack[at];
  if (drawer === undefined) return;
  stack.splice(at, 1);
  stack.push(drawer);
  document.body.append(drawer.backdrop, drawer.panel);
  sync();
}
