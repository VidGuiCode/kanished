// Shared UI states (FR-UI-04): every screen can show loading, error, empty and offline.
import { messageFor, errorCode, rateLimitText } from "../api/messages";
import { h } from "./dom";

// renderLoading renders a loading state with role="status" for screen readers.
export function renderLoading(text = "Loading…"): HTMLElement {
  return h("div", { class: "state-loading", role: "status", "aria-live": "polite" }, text);
}

// renderError uses plain text, including the server's wait for a rate limit.
// When onRetry is given, a focused "Try again" button calls it. It is
// a secondary button, like every retry (P2-FIX-28): the filled style is for a form's submit.
// takeFocus false is for a refresh that the person did not ask for: the focus stays where they are.
export function renderError(err: unknown, onRetry?: () => void, takeFocus = true): HTMLElement {
  const box = h("div", { class: "state-error", role: "alert" }, rateLimitText(err) ?? messageFor(errorCode(err)));
  if (onRetry !== undefined) {
    const button = h(
      "button",
      {
        type: "button",
        class: "secondary-button",
        on: {
          click: () => onRetry(),
        },
      },
      "Try again",
    );
    box.append(button);
    // Focus on render so keyboard users land on the retry path.
    if (takeFocus) queueMicrotask(() => button.focus());
  }
  return box;
}

// renderEmpty renders an empty state.
export function renderEmpty(text: string): HTMLElement {
  return h("div", { class: "state-empty" }, text);
}

// SYNC_BANNER_TEXT is the one line of the sync banner; the board speaks the same words.
export const SYNC_BANNER_TEXT = "Some changes could not be loaded. Retrying…";

// offlineBannerLines are the lines of the offline banner (FR-SYNC-03): always
// "Offline — reconnecting…", plus the pending count when own changes are still waiting to be sent.
// The banner shows them and the board speaks them, so both use the same words.
export function offlineBannerLines(pendingCount = 0): string[] {
  const lines = ["Offline — reconnecting…"];
  if (pendingCount > 0) lines.push(`${pendingCount} ${pendingCount === 1 ? "change" : "changes"} waiting to be sent.`);
  return lines;
}

// renderOfflineBanner renders the offline banner from offlineBannerLines. The box is plain text,
// not a live region (P2-FIX-28): the board and the card panel build it again on later events, and a
// role="status" box that comes back is read again. The board speaks the lines once when the
// connection goes (views/board.ts).
export function renderOfflineBanner(pendingCount = 0): HTMLElement {
  const [title, pending] = offlineBannerLines(pendingCount);
  const box = h("div", { class: "banner-offline" });
  box.append(h("div", { class: "banner-offline-title" }, title ?? ""));
  if (pending !== undefined) box.append(h("div", { class: "banner-offline-pending" }, pending));
  return box;
}

// renderSyncBanner renders the banner shown while live sync keeps failing (P2-FIX-03b): the board
// keeps its last state and retries by itself, and "Retry now" catches up at once. Plain text like
// the offline banner: every failed retry builds it again, and the board speaks it once. "Retry
// now" is a secondary button, like every retry (P2-FIX-28).
export function renderSyncBanner(onRetry: () => void): HTMLElement {
  const box = h("div", { class: "banner-sync" });
  box.append(h("div", { class: "banner-sync-title" }, SYNC_BANNER_TEXT));
  const retry = h(
    "button",
    {
      type: "button",
      class: "banner-sync-retry secondary-button",
      on: {
        click: () => onRetry(),
      },
    },
    "Retry now",
  );
  box.append(retry);
  return box;
}

// watchOnline calls onChange once with the current state and then on every online/offline
// change. It returns an unsubscribe function.
export function watchOnline(onChange: (online: boolean) => void): () => void {
  onChange(navigator.onLine);
  const online = () => onChange(true);
  const offline = () => onChange(false);
  window.addEventListener("online", online);
  window.addEventListener("offline", offline);
  return () => {
    window.removeEventListener("online", online);
    window.removeEventListener("offline", offline);
  };
}
