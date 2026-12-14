// Live regions for screen-reader announcements (P2-16, PRD §7): visually hidden divs appended to
// document.body on first use. The text is cleared and set again in the next animation frame, so
// announcing the same text twice is spoken twice. They live outside every view, so a view that
// rebuilds its DOM neither loses an announcement nor repeats one (P2-FIX-24).
let region: HTMLElement | null = null;
let alertRegion: HTMLElement | null = null;

// ensureRegion returns the single polite live region, creating it on first use.
function ensureRegion(): HTMLElement {
  if (region !== null && region.isConnected) return region;
  const el = document.createElement("div");
  el.setAttribute("aria-live", "polite");
  el.setAttribute("aria-atomic", "true");
  el.className = "sr-only";
  document.body.append(el);
  region = el;
  return el;
}

// ensureAlertRegion returns the single alert region (role="alert": read at once, as a whole).
function ensureAlertRegion(): HTMLElement {
  if (alertRegion !== null && alertRegion.isConnected) return alertRegion;
  const el = document.createElement("div");
  el.setAttribute("role", "alert");
  el.className = "sr-only alert-region";
  document.body.append(el);
  alertRegion = el;
  return el;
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
  say(ensureRegion(), text);
}

// announceAlert speaks an error message at once (P2-FIX-24). The inline error lines of the forms
// use it instead of carrying role="alert" themselves: they are rebuilt with every change on the
// board, and a rebuilt alert would be read again.
export function announceAlert(text: string): void {
  say(ensureAlertRegion(), text);
}
