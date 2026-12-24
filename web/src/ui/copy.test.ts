import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyHint, showCopied } from "./copy";

describe("copyHint (P2-FIX-54)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { matching: "", text: "Press Ctrl+C to copy." },
    { matching: "(max-width: 640px)", text: "Press Ctrl+C to copy." },
    { matching: "(pointer: coarse)", text: "The link is selected. Touch and hold it, then choose Copy." },
  ])("with the query “$matching” matching", ({ matching, text }) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === matching }));
    expect(copyHint()).toBe(text);
  });

  it("names what is selected on a touch screen (P3-21)", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    expect(copyHint("code")).toBe("The code is selected. Touch and hold it, then choose Copy.");
    expect(copyHint("link")).toBe("The link is selected. Touch and hold it, then choose Copy.");
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(copyHint("code")).toBe("Press Ctrl+C to copy.");
  });

  it("without matchMedia it is the desktop line", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(copyHint()).toBe("Press Ctrl+C to copy.");
  });
});

describe("showCopied (P2-FIX-54)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shows a tick and “Copied” for two seconds, and a second copy starts them again", () => {
    const button = document.createElement("button");
    button.textContent = "Copy";
    showCopied(button, "Copy");
    expect(button.textContent).toBe("Copied");
    expect(button.querySelector(".icon-check")).not.toBeNull();
    vi.advanceTimersByTime(1500);
    showCopied(button, "Copy");
    vi.advanceTimersByTime(1500);
    expect(button.textContent).toBe("Copied");
    vi.advanceTimersByTime(500);
    expect(button.textContent).toBe("Copy");
    expect(button.querySelector(".icon")).toBeNull();
    showCopied(button, "Download file", "Downloaded");
    expect(button.textContent).toBe("Downloaded");
  });
});
