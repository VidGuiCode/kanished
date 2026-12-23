// The side-panel frame (P2-FIX-13, D-028): People, Labels, Archived, Activity (and later the API
// tokens page) share one frame instead of copying it. It owns the aside and its heading, the panel
// rule that only one side panel is open (P2-FIX-29), Escape for the top panel only, the focus kept
// across a live re-render, the session subscription and the close. It opens the aside as a modal
// drawer (ui/drawer.ts, P2-FIX-30): the backdrop, the inert page and the registry come from
// there. A view supplies only its body, its texts and its close callback.
import type { RoomSession } from "../room/session";
import { announceAlert } from "./announce";
import { clear, h } from "./dom";
import { captureFocus, captureScroll, rebuilding, restoreFocus } from "./focus-keep";
import { openDrawer } from "./drawer";
import { isTopPanel } from "./panels";
import { renderHold } from "./render-hold";

// SidePanelOpts are everything the frame needs. `name` builds the classes (members → .members-panel,
// .members-head, .members-close), so CSS, unit tests and e2e specs keep working. Every aside also
// carries .side-panel: the frame's position, fill and phone width are one CSS rule (P2-FIX-28), so
// a new panel is full width on a phone without a rule of its own.
export interface SidePanelOpts {
  name: string;
  label: string; // aria-label of the aside
  title: string; // text of the h2
  session: RoomSession; // re-render on every "state" event while open
  // The body nodes, built on open and on every re-render. It gets the frame, since the first build
  // runs before the caller holds the SidePanel (a captured no-op would go stale).
  body: (frame: SidePanelFrame) => Node[];
  initialFocus?: (panel: HTMLElement) => HTMLElement | null; // default: the close button
  onClose: () => void; // returns the focus to the opener (board.ts)
}

// SidePanelFrame is what a body may use: the frame's refresh (a handler that changed something
// itself re-renders now) and its error line. Both are stable across renders; a captured copy of an
// earlier no-op would go stale.
export interface SidePanelFrame {
  refresh: () => void;
  error: (message: string) => void;
}

// SidePanel is the frame: the aside, which the frame has put into document.body as a drawer, a
// refresh for a body handler that changed something itself, one error line and the close.
export interface SidePanel {
  panel: HTMLElement;
  refresh: () => void; // re-render now; does nothing once closed
  error: (message: string) => void; // one plain-words line above the body, spoken once; "" clears it
  close: () => void; // runs once; later calls do nothing
}

// One side panel at a time (P2-FIX-29). Every side panel sits at the right edge of the window and
// has a width of its own, so two of them open together lie over each other with the wider one
// showing beside the narrower one. The frame is the one place every side panel goes through, so
// the rule lives here and not in the buttons that open a panel: the close of the open side panel
// is kept, and the next panel runs it before it builds itself. A card panel is no side panel: a
// card opened from Archived still sits on top of that panel (P2-FIX-05).
let closeOpenSidePanel: (() => void) | null = null;

// renderSidePanel builds the frame and returns it. Nothing visible is decided here: the positions,
// texts and handlers of the body are the view's.
export function renderSidePanel(o: SidePanelOpts): SidePanel {
  // The open side panel closes first, whoever opened it. Its onClose puts the focus on its own
  // opener; this panel takes the focus in the microtask at the end, so the focus ends up here.
  closeOpenSidePanel?.();

  // A modal drawer is a dialog: the page under it cannot be used while it is open (P2-FIX-30).
  const panel = h("aside", { class: `side-panel ${o.name}-panel`, role: "dialog", "aria-label": o.label });
  let closed = false;

  // The drawer takes the panel out of the document and gives the page back. It runs before
  // onClose, because an opener on an inert page cannot take the focus.
  let closeDrawer = (): void => {};
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (closeOpenSidePanel === close) closeOpenSidePanel = null;
    document.removeEventListener("keydown", onKeyDown, true);
    unsub();
    hold.destroy();
    closeDrawer();
    o.onClose(); // returns the focus to the opener
  };
  const onKeyDown = (ev: Event): void => {
    const ke = ev as KeyboardEvent;
    // Only the panel on top closes: a card panel opened above this one answers Escape instead, and
    // so does a dialog or the menu of a row (P2-FIX-54).
    if (ke.key === "Escape" && document.querySelector(".dialog, .menu") === null && isTopPanel(panel)) {
      ke.preventDefault();
      close();
    }
  };
  closeOpenSidePanel = close;
  document.addEventListener("keydown", onKeyDown, true);

  // The head is built once and re-appended: its close button keeps one listener and stays the same
  // node across a re-render.
  const head = h("div", { class: `${o.name}-head` }, h("h2", {}, o.title));
  const closeBtn = h(
    "button",
    { type: "button", class: `${o.name}-close icon-button`, "aria-label": "Close", "data-focus-key": `${o.name}:close` },
    "×",
  );
  closeBtn.addEventListener("click", close);
  head.append(closeBtn);

  // The error line sits above the body and is rebuilt with the frame, so a refusal survives a
  // re-render and the four views have one place to show it (rule 4: no silent refusal). It is
  // plain text (P2-FIX-27): every re-render puts the line back into the panel, and a line with
  // role="alert" that comes back is read again. error() speaks a message once through the page's
  // alert region instead, like a field error (ui/field-error.ts).
  const errorLine = h("p", { class: "panel-error" });
  errorLine.hidden = true;
  const error = (message: string): void => {
    errorLine.textContent = message;
    errorLine.hidden = message === "";
    if (message !== "") announceAlert(message);
  };

  const refresh = (): void => {
    if (closed || hold.skip()) return;
    const snap = captureFocus(panel);
    const scrollBack = captureScroll(panel); // a long list stays where it was (P2-FIX-35)
    rebuilding(() => {
      clear(panel);
      panel.append(head, errorLine, ...o.body({ refresh, error }));
    });
    scrollBack();
    restoreFocus(panel, snap);
  };

  // A name that an input method is still converting is not taken away by a rebuild.
  const hold = renderHold(panel, refresh);
  const unsub = o.session.subscribe((e) => {
    if (e.kind === "state") refresh();
  });

  refresh();
  // The drawer puts the panel into document.body, on top of every open drawer, and registers the
  // close so leaving the room closes the panel (P2-FIX-05, P2-FIX-30).
  closeDrawer = openDrawer(panel, close);
  // The focus moves one microtask later: a panel that replaces another one (P2-FIX-29) takes the
  // focus after the old panel's onClose gave it to its opener, and a panel that was closed or
  // taken out of the document on the same tick must not steal it.
  const target = o.initialFocus?.(panel) ?? closeBtn;
  queueMicrotask(() => {
    if (!closed && panel.isConnected) target.focus();
  });
  return { panel, refresh, error, close };
}
