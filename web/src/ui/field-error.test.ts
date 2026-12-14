import { afterEach, describe, expect, it, vi } from "vitest";
import { draftErrorSlot, fieldError } from "./field-error";

// spoken is what the page's alert region holds: the text a screen reader was given to read.
function spoken(): string | null {
  return document.querySelector(".alert-region")?.textContent ?? null;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("fieldError", () => {
  it("is hidden and empty while the slot is empty", () => {
    const fe = fieldError({ message: "" });
    expect(fe.el.className).toBe("field-error");
    expect(fe.el.getAttribute("role")).toBeNull(); // plain text: a rebuilt line is not a new alert (P2-FIX-24)
    expect(fe.el.style.display).toBe("none");
    expect(fe.el.textContent).toBe("");
  });

  it("show writes the slot, so a line built again from the same slot still shows the message", () => {
    const slot = { message: "" };
    fieldError(slot).show("Enter a name.");
    expect(slot.message).toBe("Enter a name.");
    const rebuilt = fieldError(slot);
    expect(rebuilt.el.textContent).toBe("Enter a name.");
    expect(rebuilt.el.style.display).toBe("");
  });

  it("typing in the field clears the line and the slot", () => {
    const slot = { message: "Enter a name." };
    const input = document.createElement("input");
    const other = document.createElement("input");
    const fe = fieldError(slot, input);
    other.dispatchEvent(new Event("input"));
    expect(slot.message).toBe("Enter a name.");
    input.dispatchEvent(new Event("input"));
    expect(slot.message).toBe("");
    expect(fe.el.style.display).toBe("none");
    expect(fe.el.textContent).toBe("");
  });

  it("clear empties the slot", () => {
    const slot = { message: "x" };
    fieldError(slot).clear();
    expect(slot.message).toBe("");
  });

  it("draftErrorSlot reads and writes through the store", () => {
    const store = new Map<string, string>();
    const slot = draftErrorSlot(
      () => store.get("k") ?? "",
      (m) => store.set("k", m),
    );
    expect(slot.message).toBe("");
    fieldError(slot).show("Too long.");
    expect(store.get("k")).toBe("Too long.");
    expect(fieldError(slot).el.textContent).toBe("Too long.");
  });
});

describe("fieldError and screen readers (P2-FIX-24)", () => {
  // The alert region sets its text in the next animation frame; the stub runs the frame at once.
  function runFramesAtOnce(): void {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  }

  it("show speaks the message once through the alert region", () => {
    runFramesAtOnce();
    const slot = { message: "" };
    expect(spoken()).toBeNull(); // building a line speaks nothing
    fieldError(slot).show("Enter a name.");
    expect(spoken()).toBe("Enter a name.");
  });

  it("a line that is built again from a slot that still holds the message speaks nothing", () => {
    runFramesAtOnce();
    const slot = { message: "" };
    fieldError(slot).show("Enter a name.");
    // The user was told. Now the view redraws (another person changed the board): the screen
    // reader has finished, which the test stands in for by emptying the region.
    const region = document.querySelector(".alert-region") as HTMLElement;
    region.textContent = "";
    const rebuilt = fieldError(slot);
    expect(rebuilt.el.textContent).toBe("Enter a name."); // still on screen
    expect(rebuilt.el.getAttribute("role")).toBeNull();
    expect(spoken()).toBe(""); // and not spoken again
  });

  it("a new message on a rebuilt line is spoken; clearing speaks nothing", () => {
    runFramesAtOnce();
    const slot = { message: "Enter a name." };
    const fe = fieldError(slot);
    expect(spoken()).toBeNull();
    fe.show("Use at most 40 characters.");
    expect(spoken()).toBe("Use at most 40 characters.");
    const region = document.querySelector(".alert-region") as HTMLElement;
    region.textContent = "";
    fe.clear();
    expect(slot.message).toBe("");
    expect(spoken()).toBe("");
  });
});
