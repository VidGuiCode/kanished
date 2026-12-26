// A press on a button takes the focus out of a field before the button gets its click. A question
// that opens on that blur would lie over the button by the time the pointer comes up, and the click
// would be lost. afterPress lets the press finish first (P2-FIX-50).

import { listen } from "../listen";

let down = false;
const over = (): void => {
  down = false;
};
listen<PointerEvent>(
  window,
  "pointerdown",
  (ev) => {
    if (ev.button === 0) down = true;
  },
  true,
);
listen(window, "pointerup pointercancel contextmenu keydown", over, true); // a key: a release the page did not hear of
listen(window, "blur", over); // of the window itself: in the capture phase every field that loses the focus counts

// isPressed reports whether a button or a finger is down.
export const isPressed = (): boolean => down;

// The page does not hear of every release (the open list of a select can take it).
const LONGEST_MS = 2000;

// afterPress resolves one task later, or, while a button or a finger is down, right after the click
// of its release.
export function afterPress(): Promise<void> {
  return new Promise((resolve) => {
    if (!down) {
      setTimeout(resolve, 0);
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      over();
      stop();
      setTimeout(resolve, 0);
    };
    const timer = setTimeout(done, LONGEST_MS);
    const stop = listen(window, "pointerup pointercancel", done, true);
  });
}
