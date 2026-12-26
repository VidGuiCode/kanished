import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { offlineBannerLines, renderEmpty, renderError, renderLoading, renderOfflineBanner, renderSyncBanner, SYNC_BANNER_TEXT, watchOnline } from "./states";

describe("renderLoading", () => {
  it("has role=status, aria-live and the default text", () => {
    const el = renderLoading();
    expect(el.getAttribute("role")).toBe("status");
    expect(el.getAttribute("aria-live")).toBe("polite");
    expect(el.textContent).toBe("Loading…");
  });

  it("accepts a custom text", () => {
    expect(renderLoading("Opening the room…").textContent).toBe("Opening the room…");
  });
});

describe("renderError", () => {
  it("has role=alert and the plain-words text of the code", () => {
    const el = renderError(new ApiError(404, "room_not_found", "room not found"));
    expect(el.getAttribute("role")).toBe("alert");
    expect(el.textContent).toContain("This room no longer exists.");
    expect(el.querySelector("button")).toBeNull();
  });

  it("never shows the message of an unknown error (it may contain anything)", () => {
    const el = renderError(new Error("secret xyz"));
    expect(el.textContent).not.toContain("secret xyz");
    expect(el.textContent).toContain("Something went wrong.");
  });

  it("renders a Try again button that calls onRetry when given", () => {
    const onRetry = vi.fn();
    const el = renderError(new ApiError(0, "network", "x"), onRetry);
    const button = el.querySelector("button");
    expect(button?.textContent).toBe("Try again");
    button?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("Try again is a secondary button: a retry is not a form's submit (P2-FIX-28)", () => {
    const el = renderError(new ApiError(0, "network", "x"), () => {});
    expect(el.querySelector("button")?.className).toBe("secondary-button");
  });
});

describe("renderEmpty", () => {
  it("renders the text", () => {
    expect(renderEmpty("Nothing here yet").textContent).toBe("Nothing here yet");
  });
});

describe("renderOfflineBanner", () => {
  it("has the offline text and is plain text, not a live region (P2-FIX-28)", () => {
    const el = renderOfflineBanner();
    // The board and the card panel build the banner again on later events; a role="status" box
    // that comes back is read again, so the board speaks the words once instead.
    expect(el.getAttribute("role")).toBeNull();
    expect(el.getAttribute("aria-live")).toBeNull();
    expect(el.textContent).toBe("Offline — reconnecting…");
  });

  it("offlineBannerLines gives the same words for the board to speak", () => {
    expect(offlineBannerLines()).toEqual(["Offline — reconnecting…"]);
    expect(offlineBannerLines(0)).toEqual(["Offline — reconnecting…"]);
    expect(offlineBannerLines(1)).toEqual(["Offline — reconnecting…", "1 change waiting to be sent."]);
    expect(offlineBannerLines(3)).toEqual(["Offline — reconnecting…", "3 changes waiting to be sent."]);
    expect(Array.from(renderOfflineBanner(3).children).map((c) => c.textContent)).toEqual([
      "Offline — reconnecting…",
      "3 changes waiting to be sent.",
    ]);
  });

  it("shows the pending count line only when there are pending changes", () => {
    expect(renderOfflineBanner(0).textContent).toBe("Offline — reconnecting…");
    expect(renderOfflineBanner(1).textContent).toContain("1 change waiting to be sent.");
    expect(renderOfflineBanner(3).textContent).toContain("3 changes waiting to be sent.");
  });
});

describe("renderSyncBanner", () => {
  it("has the retrying text and a Retry now button that calls onRetry; plain text, no live region", () => {
    let retries = 0;
    const el = renderSyncBanner(() => {
      retries += 1;
    });
    expect(el.getAttribute("role")).toBeNull(); // every failed retry builds it again (P2-FIX-28)
    expect(el.getAttribute("aria-live")).toBeNull();
    expect(el.textContent).toContain("Some changes could not be loaded. Retrying…");
    expect(SYNC_BANNER_TEXT).toBe("Some changes could not be loaded. Retrying…");
    const button = el.querySelector("button.banner-sync-retry") as HTMLButtonElement;
    expect(button.textContent).toBe("Retry now");
    expect(button.classList.contains("secondary-button")).toBe(true); // a retry is never filled
    button.click();
    expect(retries).toBe(1);
  });
});

describe("watchOnline", () => {
  it("calls once with the current state and reacts to online/offline events", () => {
    const states: boolean[] = [];
    const stop = watchOnline((online) => states.push(online));
    expect(states).toEqual([navigator.onLine]);
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    expect(states).toEqual([navigator.onLine, false, true]);
    stop();
    window.dispatchEvent(new Event("offline"));
    expect(states).toEqual([navigator.onLine, false, true]);
  });
});
