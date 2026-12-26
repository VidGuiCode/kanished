// Which controls the Tab key reaches in a dialog or a drawer, and how Tab stays in it.

// tabStops lists what Tab reaches inside root, in document order: enabled controls that are shown. A
// hidden one cannot take the focus: Tab stayed in front of it for ever (P3-21). Of a radio group only the
// checked radio is a stop, as in the browser.
export function tabStops(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")).filter((el) => {
    if (el.hasAttribute("disabled") || el.tabIndex < 0 || el.closest("[hidden]") !== null) return false;
    // jsdom has no layout and no checkVisibility; a browser also drops what CSS hides.
    if (el.checkVisibility?.({ visibilityProperty: true }) === false) return false;
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.checked) return true;
    return !Array.from(root.querySelectorAll<HTMLInputElement>("input[type=radio]:checked")).some((r) => r.name === el.name);
  });
}

// keepTab keeps the Tab key inside root. The focus can be on a text that Tab does not reach
// (tabindex="-1", for a dialog that is read from its first sentence), so the next stop is found by its
// place, not by its number in the list. From the last one it goes to the first, and back. always: root
// moves the focus itself also where the browser can do it, because the page behind is not inert.
export function keepTab(ev: KeyboardEvent, root: HTMLElement, always: boolean): void {
  if (ev.key !== "Tab") return;
  const stops = tabStops(root);
  if (ev.shiftKey) stops.reverse();
  const active = document.activeElement;
  const next = root.contains(active) ? stops.find((el) => (active?.compareDocumentPosition(el) ?? 0) & (ev.shiftKey ? 2 : 4)) : undefined;
  if (next !== undefined && !always) return;
  ev.preventDefault();
  (next ?? stops[0])?.focus();
}
