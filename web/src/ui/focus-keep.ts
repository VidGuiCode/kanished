// Edit-safe re-renders (D-027). A view that keeps its full rebuild on every change captures where
// the focus, the caret and the scroll were before the rebuild, wipes the container inside
// rebuilding(), and restores them after. Chromium fires blur synchronously when a focused element
// is removed, so an editor's blur handler must ignore the blur a rebuild causes (isRebuilding()).

// FocusSnapshot is the focus a rebuild must give back: the field's data-focus-key, its selection
// (inputs and textareas only) and its scroll position.
export type FocusSnapshot = {
  key: string;
  start: number | null;
  end: number | null;
  direction: "forward" | "backward" | "none" | null;
  scrollTop: number;
};

// focusKeySelector builds the selector for one data-focus-key. The key is escaped the way
// board.ts does it (jsdom has no CSS.escape).
export function focusKeySelector(key: string): string {
  return `[data-focus-key="${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
}

// captureFocus records the focused field of container, or null when nothing inside it is focused
// or the focused element carries no data-focus-key (so it cannot be found again).
export function captureFocus(container: ParentNode): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (!isInside(container, active)) return null;
  const key = active.getAttribute("data-focus-key");
  if (key === null) return null;

  let start: number | null = null;
  let end: number | null = null;
  let direction: FocusSnapshot["direction"] = null;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    try {
      // Some input types (email, number) throw on selection access.
      start = active.selectionStart;
      end = active.selectionEnd;
      direction = active.selectionDirection;
    } catch {
      start = null;
      end = null;
      direction = null;
    }
  }
  return { key, start, end, direction, scrollTop: active.scrollTop };
}

// restoreFocus focuses the rebuilt element with the snapshot's key and gives back its caret and
// scroll position. No-op for a null snapshot or a key that is no longer in the container.
export function restoreFocus(container: ParentNode, snap: FocusSnapshot | null): void {
  if (snap === null) return;
  const el = container.querySelector(focusKeySelector(snap.key));
  if (!(el instanceof HTMLElement)) return;
  // preventScroll: the new element is already where the user looks; the browser must not jump.
  el.focus({ preventScroll: true });
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (snap.start !== null) {
      const len = el.value.length;
      const start = Math.min(snap.start, len);
      const end = Math.min(snap.end ?? snap.start, len);
      try {
        el.setSelectionRange(start, end, snap.direction ?? "none");
      } catch {
        // The input type refuses a selection range; the focus alone is the best we can do.
      }
    }
    el.scrollTop = snap.scrollTop;
  }
}

// captureScroll records how far el is scrolled and returns the function that gives the position
// back. A view calls it before it empties a container that scrolls, and the function after the
// rebuild. Removing the focused element makes Chromium lay the page out at once, while the
// container is half empty, and the scroll position is cut to what is left: a tick far down a
// long checklist jumped the card to its top (P2-FIX-35).
export function captureScroll(el: HTMLElement): () => void {
  const top = el.scrollTop;
  const left = el.scrollLeft;
  return () => {
    if (el.scrollTop !== top) el.scrollTop = top;
    if (el.scrollLeft !== left) el.scrollLeft = left;
  };
}

let rebuildDepth = 0;

// rebuilding runs fn with isRebuilding() true: the nodes it removes were not removed by the user.
export function rebuilding<T>(fn: () => T): T {
  rebuildDepth++;
  try {
    return fn();
  } finally {
    rebuildDepth--;
  }
}

// isRebuilding reports whether a rebuild is removing nodes right now.
export function isRebuilding(): boolean {
  return rebuildDepth > 0;
}

// refocus focuses an element kept from an earlier render, or the element with the given focus key
// when the kept one is detached (the board rebuilds its tiles on every change). False when neither
// exists.
export function refocus(el: HTMLElement | null, key: string | null): boolean {
  if (el !== null && el.isConnected) {
    el.focus();
    return true;
  }
  if (key === null) return false;
  const found = document.querySelector(focusKeySelector(key));
  if (found instanceof HTMLElement) {
    found.focus();
    return true;
  }
  return false;
}

// nothingFocused reports whether the focus has fallen to the page itself, which happens when the
// element that had it left the page or was disabled.
export function nothingFocused(): boolean {
  return document.activeElement === null || document.activeElement === document.body;
}

// focusOr gives the focus to el, or to fallback() when el cannot take it: it left the page, or the
// layout changed since and hides it (P2-FIX-53).
export function focusOr(el: HTMLElement | null, fallback: () => HTMLElement): void {
  if (el !== null && el.isConnected && el.closest("[hidden]") === null) {
    el.focus();
    if (document.activeElement === el) return;
  }
  fallback().focus();
}

// isInside reports whether el is a descendant of container (ParentNode alone has no contains).
function isInside(container: ParentNode, el: Node): boolean {
  return container instanceof Node && container.contains(el);
}
