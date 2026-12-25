// P2-FIX-34: the toast — one line, one optional action, gone after a few seconds, spoken once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeToast, showToast } from "./toast";

function politeText(): string {
  return document.querySelector('[aria-live="polite"]')?.textContent ?? "";
}

function alertText(): string {
  return document.querySelector(".alert-region")?.textContent ?? "";
}

describe("showToast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // The live regions write their text in the next animation frame.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    closeToast();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("shows the line on the page and leaves after six seconds", () => {
    showToast({ text: "Card archived" });
    const toast = document.querySelector(".toast") as HTMLElement;
    expect(toast.parentElement).toBe(document.body);
    expect(toast.querySelector(".toast-text")?.textContent).toBe("Card archived");
    expect(toast.querySelector("button")).toBeNull();
    // The toast is no live region: the line is spoken once through the page's own.
    expect(toast.getAttribute("role")).toBeNull();
    expect(toast.getAttribute("aria-live")).toBeNull();
    expect(politeText()).toBe("Card archived");

    vi.advanceTimersByTime(5999);
    expect(document.querySelector(".toast")).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("the action closes the toast first and runs once; the spoken line names it", () => {
    const onSelect = vi.fn(() => {
      expect(document.querySelector(".toast")).toBeNull(); // closed before the action runs
    });
    showToast({ text: "Card archived", action: { label: "Undo", onSelect } });
    expect(politeText()).toBe("Card archived. Undo is available.");
    const button = document.querySelector(".toast-action") as HTMLButtonElement;
    expect(button.textContent).toBe("Undo");
    expect(button.type).toBe("button");
    button.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000); // the timer of the closed toast does nothing
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("the time stops while the pointer is over the toast or the focus is in it", () => {
    showToast({ text: "Card archived", action: { label: "Undo", onSelect: () => {} }, ms: 1000 });
    const toast = document.querySelector(".toast") as HTMLElement;
    toast.dispatchEvent(new Event("pointerenter"));
    vi.advanceTimersByTime(5000);
    expect(document.querySelector(".toast")).toBe(toast);
    toast.dispatchEvent(new Event("pointerleave"));
    vi.advanceTimersByTime(999);
    expect(document.querySelector(".toast")).toBe(toast); // the time starts again in full
    (toast.querySelector(".toast-action") as HTMLElement).focus();
    vi.advanceTimersByTime(5000);
    expect(document.querySelector(".toast")).toBe(toast);
    (toast.querySelector(".toast-action") as HTMLElement).blur();
    vi.advanceTimersByTime(1000);
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("a new toast replaces the one that shows, and the old timer does not close the new one", () => {
    showToast({ text: "First", ms: 1000 });
    vi.advanceTimersByTime(900);
    showToast({ text: "Second", ms: 1000 });
    expect(Array.from(document.querySelectorAll(".toast-text")).map((el) => el.textContent)).toEqual(["Second"]);
    vi.advanceTimersByTime(200); // the first toast's second is over
    expect(document.querySelector(".toast-text")?.textContent).toBe("Second");
    vi.advanceTimersByTime(800);
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("a refusal has the alert look and is spoken at once", () => {
    showToast({ text: "You are offline.", alert: true });
    expect(document.querySelector(".toast")?.classList.contains("toast-alert")).toBe(true);
    expect(alertText()).toBe("You are offline.");
    expect(politeText()).toBe("");
  });

  it("the returned function and closeToast both remove it; closing twice is harmless", () => {
    const close = showToast({ text: "One" });
    close();
    close();
    expect(document.querySelector(".toast")).toBeNull();
    showToast({ text: "Two" });
    closeToast("One"); // only a toast that says this
    expect(document.querySelector(".toast")?.textContent).toBe("Two");
    closeToast("Two");
    expect(document.querySelector(".toast")).toBeNull();
    showToast({ text: "Three" });
    closeToast();
    closeToast();
    expect(document.querySelector(".toast")).toBeNull();
  });
});
