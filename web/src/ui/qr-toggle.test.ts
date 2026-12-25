import { afterEach, describe, expect, it, vi } from "vitest";
import { qrToggle } from "./qr-toggle";

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

describe("qrToggle (P3-21)", () => {
  it("the code has its name and its line, comes into view without a glide, and is gone when it is hidden", () => {
    const into = vi.fn<(o?: unknown) => void>();
    Element.prototype.scrollIntoView = into; // jsdom has none
    const shown = vi.fn();
    const { button, box } = qrToggle("x", "https://example.com", "QR code", { note: "Scan it.", shown });
    document.body.append(button, box);
    button.click();
    expect([button.textContent, box.querySelector("svg")?.getAttribute("aria-label"), box.querySelector(".share-qr-note")?.textContent]).toEqual(["Hide QR code", "QR code", "Scan it."]);
    expect([into.mock.calls, into.mock.contexts[0], shown.mock.calls.length]).toEqual([[[{ block: "nearest" }]], box, 1]);
    button.click();
    expect([button.textContent, box.childElementCount, box.style.display]).toEqual(["Show QR code", 0, "none"]);
    expect([into.mock.calls.length, shown.mock.calls.length]).toEqual([1, 1]);
  });

  it("works where the page cannot scroll to it", () => {
    const { button, box } = qrToggle("x", "https://example.com", "QR code");
    button.click();
    expect(box.querySelector("svg")).not.toBeNull();
  });
});
