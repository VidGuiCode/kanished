// Open panels registry (P2-FIX-05, D-028). The card panel and the side panels (People, Labels,
// Archived, Activity) live on document.body, so none of them is inside the view's own subtree: a
// view that is replaced closes them through this registry instead of hunting for nodes.

const closers = new Set<() => void>();

// registerPanel adds a panel's close function and returns the function that removes it again. A
// panel calls the returned function from its own close, so an already closed panel is never
// closed twice and never stays in the set.
export function registerPanel(close: () => void): () => void {
  closers.add(close);
  return () => {
    closers.delete(close);
  };
}

// closeAllPanels closes every open panel. It copies the set first: a close removes itself from
// the set while the loop runs.
export function closeAllPanels(): void {
  for (const close of Array.from(closers)) close();
}

// panelSelector matches every panel that shares the panel layer: the card panel and every side
// panel. The frame gives each side panel the class .side-panel (ui/side-panel.ts), so a new side
// panel is matched without a change here (P2-FIX-29).
const panelSelector = ".card-panel, .side-panel";

// isTopPanel reports whether panel is the last panel in the document, which is the one on top
// (every panel shares one layer, so the DOM order decides). Only the top panel answers Escape: the
// panel under it stays open (P2-FIX-05). Since P2-FIX-29 at most one side panel is open, so the
// two panels are a card panel and a side panel.
export function isTopPanel(panel: HTMLElement): boolean {
  return topPanel() === panel;
}

// topPanel returns the panel on top, or null while none is open. A dialog remembers it as the
// drawer it was opened from (ui/dialog.ts, P2-FIX-32).
export function topPanel(): HTMLElement | null {
  const panels = Array.from(document.querySelectorAll<HTMLElement>(panelSelector)).filter((el) => !isLeaving(el));
  return panels[panels.length - 1] ?? null;
}

// isLeaving reports whether el is, or is in, the copy of something that is on its way out (leave in
// ui/motion.ts). Such a copy is a picture: it is no open panel, dialog or menu.
function isLeaving(el: Element): boolean {
  return el.closest(".is-leaving") !== null;
}

// dialogOpen reports whether a dialog is open.
export function dialogOpen(): boolean {
  return Array.from(document.querySelectorAll(".dialog")).some((el) => !isLeaving(el));
}

// layerAbove reports whether a dialog or a menu is open: it answers Escape before the panel under
// it.
export function layerAbove(): boolean {
  return dialogOpen() || Array.from(document.querySelectorAll(".menu")).some((el) => !isLeaving(el));
}
