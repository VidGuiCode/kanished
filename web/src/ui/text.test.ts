import { describe, expect, it } from "vitest";
import { checkText } from "./text";

describe("checkText", () => {
  it("trims ASCII whitespace and accepts", () => {
    expect(checkText("  hi  ", 10, true)).toEqual({ ok: true, value: "hi" });
  });

  it("refuses empty when required", () => {
    expect(checkText("   ", 10, true)).toEqual({ ok: false, message: "Please enter a text." });
    expect(checkText("", 10, true).ok).toBe(false);
  });

  it("an empty required field says what it wants when the caller names it (P2-FIX-34)", () => {
    expect(checkText("   ", 10, true, "Enter a card title.")).toEqual({ ok: false, message: "Enter a card title." });
    // The other messages are not touched by it.
    expect(checkText("x".repeat(11), 10, true, "Enter a card title.")).toEqual({ ok: false, message: "Too long — 10 characters max." });
    expect(checkText("", 10, false, "Enter a card title.")).toEqual({ ok: true, value: "" });
  });

  it("allows empty when not required", () => {
    expect(checkText("  ", 10, false)).toEqual({ ok: true, value: "" });
  });

  it("counts code points, not UTF-16 units", () => {
    expect(checkText("🚀", 1, true)).toEqual({ ok: true, value: "🚀" });
    expect(checkText("🚀🚀", 1, true).ok).toBe(false);
    expect(checkText("x".repeat(61), 60, true)).toEqual({ ok: false, message: "Too long — 60 characters max." });
  });
});
