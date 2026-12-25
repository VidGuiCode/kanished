// The inline error line of a form field (P2-FIX-21). Every view in a room rebuilds its DOM on each
// change, also a change another person made, so a message written only into the element is gone
// with the next rebuild while the typed value stays. The message therefore lives in a slot that the
// view keeps next to the field's draft, and every render builds the line from the slot. It leaves
// when the user edits the field again or the action succeeds, never because of a redraw.
//
// The line itself is plain text, not a live region (P2-FIX-24): a rebuilt line with role="alert"
// is a new alert for a screen reader, so every change by another person read the same error again.
// show() speaks the message once through the page's alert region (ui/announce.ts), which no
// rebuild touches; a line that is only drawn again says nothing.
import { announceAlert } from "./announce";
import { h } from "./dom";

// FieldErrorSlot holds the message of one field across re-renders; "" means no error. The view
// owns it and resets it where it resets the field's draft.
export interface FieldErrorSlot {
  message: string;
}

// FieldError is the rendered line with the two ways to change it.
export interface FieldError {
  el: HTMLElement; // <p class="field-error">, hidden while the slot is empty
  show: (message: string) => void;
  clear: () => void;
}

// fieldError builds the error line of slot. Typing in any of `fields` clears it. Building the
// line never speaks; show() speaks its message once.
export function fieldError(slot: FieldErrorSlot, ...fields: HTMLElement[]): FieldError {
  const el = h("p", { class: "field-error" });
  const paint = (): void => {
    el.textContent = slot.message;
    el.style.display = slot.message === "" ? "none" : "";
  };
  const show = (message: string): void => {
    slot.message = message;
    paint();
    if (message !== "") announceAlert(message);
  };
  const clear = (): void => show("");
  for (const f of fields) f.addEventListener("input", clear);
  paint();
  return { el, show, clear };
}

// draftErrorSlot keeps a field's message in a keyed text store (the board's form drafts), for forms
// whose state lives there instead of in an object of their own.
export function draftErrorSlot(get: () => string, set: (message: string) => void): FieldErrorSlot {
  return {
    get message(): string {
      return get();
    },
    set message(value: string) {
      set(value);
    },
  };
}
