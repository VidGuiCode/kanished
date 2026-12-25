// Live regions for screen-reader announcements (P2-16, PRD §7): visually hidden divs appended to
// document.body on first use. The text is cleared and set again in the next animation frame, so
// announcing the same text twice is spoken twice. They live outside every view, so a view that
// rebuilds its DOM neither loses an announcement nor repeats one (P2-FIX-24).
import { h } from "./dom";
import type { Attrs } from "./dom";

let region: HTMLElement | null = null;
let alertRegion: HTMLElement | null = null;

// ensure returns the live region el, or a new one when the page does not have it.
function ensure(el: HTMLElement | null, attrs: Attrs): HTMLElement {
  if (el !== null && el.isConnected) return el;
  const made = h("div", attrs);
  document.body.append(made);
  return made;
}

// say clears el and sets text in the next animation frame.
function say(el: HTMLElement, text: string): void {
  el.textContent = "";
  window.requestAnimationFrame(() => {
    el.textContent = text;
  });
}

// announce speaks text politely. Empty text still clears the region.
export function announce(text: string): void {
  region = ensure(region, { "aria-live": "polite", "aria-atomic": "true", class: "sr-only" });
  say(region, text);
}

// announceAlert speaks an error message at once (P2-FIX-24). The inline error lines of the forms
// use it instead of carrying role="alert" themselves: they are rebuilt with every change on the
// board, and a rebuilt alert would be read again.
export function announceAlert(text: string): void {
  alertRegion = ensure(alertRegion, { role: "alert", class: "sr-only alert-region" }); // read at once, as a whole
  say(alertRegion, text);
}
