import { describe, expect, it, vi } from "vitest";
import { onEnter, onEscape, withCtrl, withoutShift } from "./keys";

function press(el: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(ev);
  return ev;
}

describe("onEnter", () => {
  it("submits on Enter and takes the key; other keys pass", () => {
    const field = document.createElement("input");
    const submit = vi.fn();
    onEnter(field, submit);
    expect(press(field, "a").defaultPrevented).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(press(field, "Enter").defaultPrevented).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("in a text box Shift+Enter makes a new line, or only Ctrl+Enter and Cmd+Enter submit", () => {
    const one = document.createElement("textarea");
    const save = vi.fn();
    onEnter(one, save, withoutShift);
    expect(press(one, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(save).not.toHaveBeenCalled();
    press(one, "Enter");
    expect(save).toHaveBeenCalledTimes(1);

    const two = document.createElement("textarea");
    const send = vi.fn();
    onEnter(two, send, withCtrl);
    expect(press(two, "Enter").defaultPrevented).toBe(false);
    expect(send).not.toHaveBeenCalled();
    press(two, "Enter", { ctrlKey: true });
    press(two, "Enter", { metaKey: true });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("onEscape", () => {
  it("leaves on Escape from inside, but not when something took the key", () => {
    const box = document.createElement("div");
    const field = document.createElement("input");
    box.append(field);
    const leave = vi.fn();
    onEscape(box, leave);
    expect(press(field, "Escape").defaultPrevented).toBe(true);
    expect(leave).toHaveBeenCalledTimes(1);
    field.addEventListener("keydown", (ev) => ev.preventDefault());
    press(field, "Escape");
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it("does not take the key while it does not count, so what is around it answers", () => {
    const box = document.createElement("div");
    const leave = vi.fn();
    let counts = false;
    onEscape(box, leave, () => counts);
    expect(press(box, "Escape").defaultPrevented).toBe(false);
    expect(leave).not.toHaveBeenCalled();
    counts = true;
    expect(press(box, "Escape").defaultPrevented).toBe(true);
    expect(leave).toHaveBeenCalledTimes(1);
  });
});
