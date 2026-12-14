// P2-16: the announce live region — one instance, text set after a frame, repeatable.
import { afterEach, describe, expect, it, vi } from "vitest";
import { announce, announceAlert } from "./announce";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("announce", () => {
  it("creates exactly one polite live region, also across several calls", () => {
    announce("First.");
    expect(document.querySelectorAll(".sr-only")).toHaveLength(1);
    const el = document.querySelector(".sr-only") as HTMLElement;
    expect(el.getAttribute("aria-live")).toBe("polite");
    expect(el.getAttribute("aria-atomic")).toBe("true");
    announce("Second.");
    expect(document.querySelectorAll(".sr-only")).toHaveLength(1);
  });

  it("sets the text after one animation frame; the same text twice is set twice", () => {
    const raf = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    announce("Picked up.");
    const el = document.querySelector(".sr-only") as HTMLElement;
    expect(el.textContent).toBe("Picked up.");
    expect(raf).toHaveBeenCalledTimes(1);

    announce("Picked up.");
    expect(el.textContent).toBe("Picked up."); // the frame set it again — the same text twice is spoken
    expect(raf).toHaveBeenCalledTimes(2);
  });

  it("clears the region between announcements (a frame that never runs leaves it empty)", () => {
    let never = 0;
    vi.stubGlobal("requestAnimationFrame", () => {
      never++;
      return 0; // the callback is not called
    });
    announce("One.");
    const el = document.querySelector(".sr-only") as HTMLElement;
    expect(el.textContent).toBe(""); // cleared synchronously, set only in the frame
    expect(never).toBe(1);
  });
});

describe("announceAlert (P2-FIX-24)", () => {
  it("speaks through one alert region of its own, after one animation frame", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    announceAlert("Enter a name.");
    announceAlert("Use at most 40 characters.");
    const regions = document.querySelectorAll(".alert-region");
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute("role")).toBe("alert");
    expect(regions[0]?.classList.contains("sr-only")).toBe(true);
    expect(regions[0]?.textContent).toBe("Use at most 40 characters.");
    // The polite region is not used for alerts.
    expect(document.querySelector('[aria-live="polite"]')).toBeNull();
  });

  it("clears the region first, so the same message twice is spoken twice", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return 0;
    });
    announceAlert("Enter a name.");
    const region = document.querySelector(".alert-region") as HTMLElement;
    expect(region.textContent).toBe("");
    frames.shift()?.(0);
    expect(region.textContent).toBe("Enter a name.");
    announceAlert("Enter a name.");
    expect(region.textContent).toBe(""); // cleared, then set again in the next frame
    frames.shift()?.(0);
    expect(region.textContent).toBe("Enter a name.");
  });
});
