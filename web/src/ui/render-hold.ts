// A view that rebuilds itself on every change gives a field back its text, its focus and its caret
// (D-027), but some things live only in the old element: the conversion of an input method, the
// part of a date that is being typed, a mouse press whose click is still to come. A RenderHold
// puts the rebuild off while one of these runs and does it once right after.
import { listen } from "../listen";

export interface RenderHold {
  // skip is the first line of the view's render: true means "not now". The render then runs by
  // itself when nothing holds it any more.
  skip(): boolean;
  hold(reason: string): void;
  release(reason: string): void;
  destroy(): void; // the view is gone: drops the listeners and any render that waits
}

const IME = "ime";
export const PRESS = "press"; // a drag that begins takes over from the press

// Events of the pressed control itself that a press in progress never sends: its press is over,
// although the browser may have sent no "pointerup" (the open list of a select can take it).
const PRESS_OVER = "change focusout keyup";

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
  const timers: Record<string, ReturnType<typeof setTimeout>> = {};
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

  const begin = (reason: string): void => {
    clearTimeout(timers[reason]);
    reasons.add(reason);
  };
  // One task later: some browsers send the last "input" event after the end of a composition, and the
  // view reads the field's text from that event; the click of a release comes after it too.
  const end = (reason: string): void => {
    if (!reasons.has(reason)) return;
    clearTimeout(timers[reason]);
    timers[reason] = setTimeout(() => release(reason), 0);
  };

  const onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0) return;
    pressed = ev.target;
    pressId = ev.pointerId;
    begin(PRESS);
  };
  const onPointerEnd = (): void => end(PRESS);
  // Only the pressed control counts: a press on a button takes the focus out of the field that had
  // it, and that field sends its "change" and "focusout" while the button is still down.
  const onPressedEvent = (ev: Event): void => {
    if (ev.target === pressed) onPointerEnd();
  };
  const onWindowBlur = (): void => {
    if (!isListOpen(pressed)) onPointerEnd();
  };
  const onPointerMove = (e: PointerEvent): void => {
    if (e.pointerId === pressId && e.buttons === 0 && !isListOpen(pressed)) onPointerEnd();
  };
  // The click's own handlers render at once and look for the new elements; only the render that
  // waited runs after them.
  const onClick = (): void => {
    reasons.delete(PRESS);
  };

  const stops = [
    listen(container, "compositionstart", () => begin(IME)),
    // A field that loses the focus has no conversion left, whether the browser said so or not.
    listen(container, "compositionend focusout", () => end(IME)),
  ];
  if (o.press === true) {
    stops.push(
      listen(container, "pointerdown", onPointerDown),
      listen(window, "pointerup pointercancel contextmenu", onPointerEnd, true),
      listen(container, PRESS_OVER, onPressedEvent),
      listen(window, "click", onClick, true),
      listen(window, "blur", onWindowBlur),
      listen(window, "pointermove", onPointerMove, true),
    );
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
      for (const timer of Object.values(timers)) clearTimeout(timer);
      for (const stop of stops) stop();
    },
  };
}
