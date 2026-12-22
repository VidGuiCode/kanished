// One host for the card panel (P2-FIX-04a). The panel's sections ask it for a re-render and for the
// board's label manager instead of each registering its own hook with card-panel.ts, and each
// section registers its reset once at module top level; setPanelHost(null) runs them all when the
// panel closes.
import { focusKeySelector } from "../../ui/focus-keep";
import type { RenderHold } from "../../ui/render-hold";

// PanelHost is what the open panel offers its sections: its render function and the board's "open
// the label manager" callback (null when the panel was opened without one).
export type PanelHost = {
  rerender: () => void;
  openLabelManager: (() => void) | null;
  hold?: RenderHold; // puts the panel's rebuild off (ui/render-hold.ts)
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
// in registration order. The board registers here too, whoever opened the card. The returned
// function takes the registration back; a section stays registered for good.
export function onPanelClose(reset: () => void): () => void {
  resets.push(reset);
  return () => {
    const i = resets.indexOf(reset);
    if (i >= 0) resets.splice(i, 1);
  };
}

// setPanelHost installs the open panel's host, or clears it on close and runs every reset.
export function setPanelHost(next: PanelHost | null): void {
  host = next;
  pendingFocus = null;
  if (next !== null) return;
  for (const reset of Array.from(resets)) reset();
}

// rerenderPanel asks the panel to re-render; a no-op while no panel is open.
export function rerenderPanel(): void {
  host?.rerender();
}

// holdPanel puts every rebuild of the open panel off until releasePanel is called with the same
// reason: a date that is being typed lives only in its field.
export function holdPanel(reason: string): void {
  host?.hold?.hold(reason);
}

// releasePanel ends holdPanel; a rebuild that waited for it runs now.
export function releasePanel(reason: string): void {
  host?.hold?.release(reason);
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
