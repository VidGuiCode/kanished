// Phone layout detection (P2-19b, FR-UI-02). CSS holds the same breakpoint
// (`@media (max-width: 640px)` in app.css); JavaScript only switches structure (the header menu,
// the filter sheet, the column switcher), never sizes or spacing.

export const PHONE_QUERY = "(max-width: 640px)";

// isPhoneLayout reports whether the viewport is in the phone layout. Without matchMedia the layout
// is the desktop one: nothing structural may depend on a query the browser cannot answer.
export function isPhoneLayout(): boolean {
  return mediaMatches(PHONE_QUERY);
}

// mediaMatches asks the browser a media query; false when it cannot answer.
export function mediaMatches(query: string): boolean {
  return globalThis.window?.matchMedia?.(query).matches ?? false;
}

// hasTouchKeyboard reports whether a field that takes the focus brings up a keyboard on the screen: a
// phone, also a turned one, and a tablet. No view gives a field the focus by itself there.
export function hasTouchKeyboard(): boolean {
  return isPhoneLayout() || mediaMatches("(pointer: coarse)");
}

// onLayoutChange calls back when the phone layout starts or stops matching (a rotated phone, a
// resized window) and returns the unsubscribe function.
export function onLayoutChange(cb: (phone: boolean) => void): () => void {
  const query = globalThis.window?.matchMedia?.(PHONE_QUERY);
  if (query === undefined) return () => {};
  const handler = (ev: MediaQueryListEvent): void => cb(ev.matches);
  query.addEventListener("change", handler);
  return () => query.removeEventListener("change", handler);
}
