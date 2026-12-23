// A press on a button takes the focus out of a field before the button gets its click. A question
// that opens on that blur would lie over the button by the time the pointer comes up, and the click
// would be lost. afterPress lets the press finish first (P2-FIX-50).

let down = false;
const over = (): void => {
  down = false;
};
window.addEventListener(
  "pointerdown",
  (ev) => {
    if (ev.button === 0) down = true;
  },
  true,
);
for (const type of ["pointerup", "pointercancel", "contextmenu", "blur"]) window.addEventListener(type, over, true);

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
      window.removeEventListener("pointerup", done, true);
      window.removeEventListener("pointercancel", done, true);
      setTimeout(resolve, 0);
    };
    const timer = setTimeout(done, LONGEST_MS);
    window.addEventListener("pointerup", done, true);
    window.addEventListener("pointercancel", done, true);
  });
}
