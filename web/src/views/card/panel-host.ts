// One host for the card panel (P2-FIX-04a). The panel's sections ask it for a re-render and for the
// board's label manager instead of each registering its own hook with card-panel.ts, and each
// section registers its reset once at module top level; setPanelHost(null) runs them all when the
// panel closes.
import { focusKeySelector } from "../../ui/focus-keep";

// PanelHost is what the open panel offers its sections: its render function and the board's "open
// the label manager" callback (null when the panel was opened without one).
export type PanelHost = {
  rerender: () => void;
  openLabelManager: (() => void) | null;
};

let host: PanelHost | null = null;

// The control that takes the focus once an editor has gone (P2-FIX-31): the button that opened it.
// An editor that closes (Escape, Cancel, Save) names the button's data-focus-key here, and the
// panel gives it the focus at the end of the render that shows the button again. That render is
// not always the next one: a save re-renders when the session has taken the change.
let pendingFocus: { keys: string[]; renders: number } | null = null;

// A request nobody could answer is dropped after this many renders (the button never came back:
// the card went read-only, the comment was deleted by someone else).
const FOCUS_RENDERS = 4;

const resets: Array<() => void> = [];

// onPanelClose registers a section's reset; it runs when the panel closes (setPanelHost(null)),
// in registration order.
export function onPanelClose(reset: () => void): void {
  resets.push(reset);
}

// setPanelHost installs the open panel's host, or clears it on close and runs every reset.
export function setPanelHost(next: PanelHost | null): void {
  host = next;
  pendingFocus = null;
  if (next !== null) return;
  for (const reset of resets) reset();
}

// rerenderPanel asks the panel to re-render; a no-op while no panel is open.
export function rerenderPanel(): void {
  host?.rerender();
}

// openLabelManager opens the board's label manager; a no-op while no panel is open or the panel was
// opened without the board callback.
export function openLabelManager(): void {
  host?.openLabelManager?.();
}

// hasLabelManager reports whether the open panel can open the label manager.
export function hasLabelManager(): boolean {
  return host?.openLabelManager != null;
}

// focusAfterRender asks for the focus on the first of keys that the next renders show.
export function focusAfterRender(...keys: string[]): void {
  pendingFocus = { keys, renders: 0 };
}

// applyPendingFocus is called by the panel at the end of a render. It moves the focus to the
// requested control when the panel shows it and reports whether it did.
export function applyPendingFocus(panel: ParentNode): boolean {
  const want = pendingFocus;
  if (want === null) return false;
  for (const key of want.keys) {
    const el = panel.querySelector(focusKeySelector(key));
    if (el instanceof HTMLElement) {
      pendingFocus = null;
      el.focus({ preventScroll: true });
      return true;
    }
  }
  want.renders++;
  if (want.renders >= FOCUS_RENDERS) pendingFocus = null;
  return false;
}
