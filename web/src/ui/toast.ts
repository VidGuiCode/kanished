// A toast (P2-FIX-34): one short line at the bottom of the window that says what just happened and
// may offer one action ("Card archived" with Undo). It never takes the focus and never blocks the
// page. It leaves by itself after a few seconds; the time stops while the pointer is over it or
// the focus is in it, so a person who went for the button is not cut off.
//
// One toast at a time: a new one replaces the one that shows. The line is plain text and is spoken
// once, through the page's live region (ui/announce.ts); the toast is no live region itself. It
// lives on document.body above every panel, and a drawer never makes it inert (ui/drawer.ts).
import { announce, announceAlert } from "./announce";
import { h, textButton } from "./dom";
import { leave } from "./motion";

export type ToastOpts = {
  text: string;
  // One action button. onSelect runs after the toast closed.
  action?: { label: string; onSelect: () => void };
  // How long the toast stays, in ms.
  ms?: number;
  // True for a refusal: the line is spoken at once, as an alert.
  alert?: boolean;
};

const DEFAULT_MS = 6000;

let current: { close: () => void; text: string; hasAction: boolean } | null = null;

// closeToast removes the toast that shows, if any. A view that is replaced calls it. With text only the toast
// that says it goes.
export function closeToast(text = current?.text): void {
  if (current?.text === text) current?.close();
}

// closeNote removes it unless it has a button: a dialog that opens must not take the way back to a text.
export function closeNote(): void {
  if (current?.hasAction === false) closeToast();
}

// showRefusal shows why something did not happen, and speaks it at once.
export function showRefusal(text: string): void {
  showToast({ text, alert: true });
}

// showToast shows a toast.
export function showToast({ text, action, ms = DEFAULT_MS, alert = false }: ToastOpts): void {
  closeToast();
  const button = action && textButton(action.label, "toast-action", () => {
    entry.close();
    action.onSelect();
  });
  const el = h("div", alert ? "toast toast-alert" : "toast", h("span", "toast-text", text), button);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hold = (): void => clearTimeout(timer);
  const entry = {
    text,
    hasAction: action !== undefined,
    close: (): void => {
      hold();
      if (current !== entry) return; // it is gone already
      current = null;
      leave(el, "fade");
    },
  };
  const start = (): void => {
    hold();
    timer = setTimeout(entry.close, ms);
  };
  el.addEventListener("pointerenter", hold);
  el.addEventListener("pointerleave", start);
  el.addEventListener("focusin", hold);
  el.addEventListener("focusout", start);
  document.body.append(el);
  current = entry;
  start();
  (alert ? announceAlert : announce)(action === undefined ? text : `${text}. ${action.label} is available.`);
}
