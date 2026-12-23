// Pull a sheet down to close it (P2-FIX-50). On a phone a drawer covers the screen and a menu comes
// up from the bottom; both follow a finger that pulls their top bar down, and close when it lets go
// far enough down or with a flick. Everything a sheet can do has a button too: this is a second
// way, never the only one.
//
// The gesture starts only on the handle, never on the content, so it cannot fight with scrolling.
// The handle has `touch-action: none` in the stylesheet: without it the browser takes the finger for
// a scroll and ends the gesture.
import { prefersReducedMotion } from "./motion";

// The finger must move this far before the sheet follows, so a tap on the bar stays a tap.
const SLOP_PX = 8;
// Let go further down than this, or faster than FLICK, and the sheet closes.
const CLOSE_PX = 110;
const FLICK_PX_PER_MS = 0.6;

export type SheetDrag = {
  // isHandle says whether a press on this element may start the pull.
  isHandle: (target: Element) => boolean;
  close: () => void;
};

// enableSheetDrag lets a finger pull the sheet down. The listeners live on the sheet and go with it.
export function enableSheetDrag(sheet: HTMLElement, o: SheetDrag): void {
  let id: number | null = null;
  let startY = 0;
  let pulled = 0;
  let last = { y: 0, at: 0 };
  let speed = 0;

  const follow = (y: number): void => {
    pulled = Math.max(0, y);
    sheet.style.transform = pulled === 0 ? "" : `translateY(${String(pulled)}px)`;
    sheet.classList.toggle("is-pulled", pulled > 0); // round corners, once the page shows above it
  };
  const back = (): void => {
    if (pulled > 0 && !prefersReducedMotion() && typeof sheet.animate === "function") {
      sheet.animate([{ transform: `translateY(${String(pulled)}px)` }, { transform: "none" }], { duration: 180, easing: "ease-out" });
    }
    follow(0);
  };

  sheet.addEventListener("pointerdown", (ev) => {
    if (id !== null || ev.pointerType !== "touch" || !ev.isPrimary) return;
    if (!(ev.target instanceof Element) || !o.isHandle(ev.target)) return;
    id = ev.pointerId;
    startY = ev.clientY;
    last = { y: ev.clientY, at: ev.timeStamp };
    speed = 0;
    pulled = 0;
  });
  sheet.addEventListener("pointermove", (ev) => {
    if (ev.pointerId !== id) return;
    const y = ev.clientY - startY;
    if (pulled === 0 && y < SLOP_PX) return;
    if (pulled === 0) {
      sheet.style.animation = "none"; // a sheet that is still coming up stops for the finger
      try {
        sheet.setPointerCapture(ev.pointerId);
      } catch {
        // the pointer is gone already: the next event ends the gesture
      }
    }
    const ms = ev.timeStamp - last.at;
    if (ms > 0) speed = (ev.clientY - last.y) / ms;
    last = { y: ev.clientY, at: ev.timeStamp };
    follow(y - SLOP_PX);
  });
  const end = (ev: PointerEvent, cancelled: boolean): void => {
    if (ev.pointerId !== id) return;
    id = null;
    if (pulled === 0) return;
    // A finger that rested before it let go is no flick.
    const flick = ev.timeStamp - last.at < 80 && speed > FLICK_PX_PER_MS;
    if (!cancelled && (pulled > CLOSE_PX || flick)) o.close();
    else back();
  };
  sheet.addEventListener("pointerup", (ev) => end(ev, false));
  sheet.addEventListener("pointercancel", (ev) => end(ev, true));
}
