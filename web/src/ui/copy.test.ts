import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyHint, copyText, showCopied } from "./copy";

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

describe("copyText of a text that is still on its way", () => {
  afterEach(() => vi.unstubAllGlobals());

  // copy gives the page a clipboard and says how the copy ended.
  async function copy(clipboard: Record<string, unknown> | undefined): Promise<string> {
    vi.stubGlobal("navigator", { clipboard });
    let arrive: (text: string) => void = () => {};
    const text = new Promise<string>((resolve) => (arrive = resolve));
    const end = new Promise<string>((resolve) => copyText(text, () => resolve("copied"), () => resolve("by hand")));
    arrive("the link");
    return end;
  }

  it("goes to the clipboard as a promise during the press, or as text where a browser cannot do that", async () => {
    vi.stubGlobal("ClipboardItem", class {
      constructor(readonly parts: Record<string, Promise<Blob>>) {}
    });
    let written = "";
    const write = vi.fn(async ([item]: { parts: Record<string, Promise<Blob>> }[]) => {
      const blob = (await item?.parts["text/plain"]) as Blob;
      written = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => resolve(String(reader.result)));
        reader.readAsText(blob);
      });
    });
    const writeText = vi.fn(async () => {});
    expect(await copy({ write, writeText })).toBe("copied");
    expect(written).toBe("the link");
    expect(writeText).not.toHaveBeenCalled();

    vi.stubGlobal("ClipboardItem", undefined);
    expect(await copy({ writeText })).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("the link");
  });

  it("is copied by hand when the browser refuses or has no clipboard", async () => {
    expect(await copy({ writeText: () => Promise.reject(new Error("denied")) })).toBe("by hand");
    expect(await copy(undefined)).toBe("by hand");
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
