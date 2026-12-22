// A view that rebuilds itself on every change gives a field back its text, its focus and its caret
// (D-027), but some things live only in the old element: the conversion of an input method, the
// part of a date that is being typed, a mouse press whose click is still to come. A RenderHold
// puts the rebuild off while one of these runs and does it once right after.

export interface RenderHold {
  // skip is the first line of the view's render: true means "not now". The render then runs by
  // itself when nothing holds it any more.
  skip(): boolean;
  hold(reason: string): void;
  release(reason: string): void;
  destroy(): void; // the view is gone: drops the listeners and any render that waits
}

const IME = "ime";
const PRESS = "press";

// Events of the pressed control itself that a press in progress never sends: its press is over,
// although the browser may have sent no "pointerup" (the open list of a select can take it).
const PRESS_OVER = ["change", "focusout", "keyup"];

// isListOpen reports whether el is a select whose list is open: a rebuild would close it under the
// person. A browser that does not know ":open" says no.
function isListOpen(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLSelectElement)) return false;
  try {
    return el.matches(":open");
  } catch {
    return false;
  }
}

// renderHold watches container for a running conversion and, with `press`, for a pressed mouse
// button or finger: a rebuild between press and release takes the pressed button away, and the
// browser then sends no click. A press whose release the page never hears of ends with the next sign
// that it is over: the pressed control changes, loses the focus or gets a key, the window loses the
// focus, or the pointer moves with no button down.
export function renderHold(container: HTMLElement, render: () => void, o: { press?: boolean } = {}): RenderHold {
  const reasons = new Set<string>();
  let missed = false;
  let destroyed = false;
  let imeTimer: ReturnType<typeof setTimeout> | undefined;
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let pressed: EventTarget | null = null;
  let pressId: number | undefined;

  const flush = (): void => {
    if (destroyed || !missed || reasons.size > 0) return;
    missed = false;
    render();
  };
  const release = (reason: string): void => {
    reasons.delete(reason);
    flush();
  };

  const onCompositionStart = (): void => {
    clearTimeout(imeTimer);
    reasons.add(IME);
  };
  // One task later: some browsers send the last "input" event after the end of the composition,
  // and the view reads the field's text from that event.
  const onCompositionEnd = (): void => {
    clearTimeout(imeTimer);
    imeTimer = setTimeout(() => release(IME), 0);
  };
  // A field that loses the focus has no conversion left, whether the browser said so or not.
  const onFocusOut = (): void => {
    if (reasons.has(IME)) onCompositionEnd();
  };

  const onPointerDown = (ev: Event): void => {
    if ((ev as PointerEvent).button !== 0) return;
    clearTimeout(pressTimer);
    pressed = ev.target;
    pressId = (ev as PointerEvent).pointerId;
    reasons.add(PRESS);
  };
  const onPointerEnd = (): void => {
    if (!reasons.has(PRESS)) return;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => release(PRESS), 0); // after the click of this release
  };
  // Only the pressed control counts: a press on a button takes the focus out of the field that had
  // it, and that field sends its "change" and "focusout" while the button is still down.
  const onPressedEvent = (ev: Event): void => {
    if (ev.target === pressed) onPointerEnd();
  };
  const onWindowBlur = (): void => {
    if (!isListOpen(pressed)) onPointerEnd();
  };
  const onPointerMove = (ev: Event): void => {
    const e = ev as PointerEvent;
    if (reasons.has(PRESS) && e.pointerId === pressId && e.buttons === 0 && !isListOpen(pressed)) onPointerEnd();
  };
  // The click's own handlers render at once and look for the new elements; only the render that
  // waited runs after them.
  const onClick = (): void => {
    reasons.delete(PRESS);
  };

  container.addEventListener("compositionstart", onCompositionStart);
  container.addEventListener("compositionend", onCompositionEnd);
  container.addEventListener("focusout", onFocusOut);
  if (o.press === true) {
    container.addEventListener("pointerdown", onPointerDown);
    for (const type of ["pointerup", "pointercancel", "contextmenu"]) window.addEventListener(type, onPointerEnd, true);
    for (const type of PRESS_OVER) container.addEventListener(type, onPressedEvent);
    window.addEventListener("click", onClick, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("pointermove", onPointerMove, true);
  }

  return {
    skip(): boolean {
      if (reasons.size === 0) {
        missed = false; // this render shows everything a waiting one would
        return false;
      }
      missed = true;
      return true;
    },
    hold(reason: string): void {
      reasons.add(reason);
    },
    release,
    destroy(): void {
      destroyed = true;
      clearTimeout(imeTimer);
      clearTimeout(pressTimer);
      container.removeEventListener("compositionstart", onCompositionStart);
      container.removeEventListener("compositionend", onCompositionEnd);
      container.removeEventListener("focusout", onFocusOut);
      container.removeEventListener("pointerdown", onPointerDown);
      for (const type of ["pointerup", "pointercancel", "contextmenu"]) window.removeEventListener(type, onPointerEnd, true);
      for (const type of PRESS_OVER) container.removeEventListener(type, onPressedEvent);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("pointermove", onPointerMove, true);
    },
  };
}
