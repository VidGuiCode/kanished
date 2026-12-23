import { afterEach, describe, expect, test, vi } from "vitest";
import { h } from "./dom";
import { enableSheetDrag } from "./sheet-drag";

// A finger that moves: jsdom has no touch, so the events are made here with the times they need.
function finger(target: Element, type: string, y: number, at: number, more: PointerEventInit = {}): void {
  const ev = new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "touch", isPrimary: true, clientY: y, ...more });
  Object.defineProperty(ev, "timeStamp", { value: at });
  target.dispatchEvent(ev);
}

describe("pulling a sheet down (P2-FIX-50)", () => {
  afterEach(() => document.body.replaceChildren());

  const open = () => {
    const button = h("button", {}, "Close");
    const bar = h("div", { class: "bar" }, "Bar", button);
    const text = h("p", {}, "Text");
    const sheet = h("aside", {}, bar, text);
    document.body.append(sheet);
    const close = vi.fn();
    enableSheetDrag(sheet, { isHandle: (el) => el.closest(".bar") !== null && el.closest("button") === null, close });
    return { sheet, bar, text, button, close };
  };

  test("the sheet follows the finger and closes when it is let go far down", () => {
    const { sheet, bar, close } = open();
    finger(bar, "pointerdown", 10, 0);
    finger(bar, "pointermove", 14, 20);
    expect(sheet.style.transform).toBe(""); // a tap that shakes moves nothing
    finger(bar, "pointermove", 160, 400);
    expect(sheet.style.transform).toBe("translateY(142px)");
    finger(bar, "pointerup", 160, 900);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("a short slow pull goes back, a short flick closes", () => {
    const { sheet, bar, close } = open();
    finger(bar, "pointerdown", 10, 0);
    finger(bar, "pointermove", 60, 400);
    finger(bar, "pointerup", 60, 900);
    expect(close).not.toHaveBeenCalled();
    expect(sheet.style.transform).toBe("");

    finger(bar, "pointerdown", 10, 1000);
    finger(bar, "pointermove", 70, 1040);
    finger(bar, "pointerup", 70, 1050);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("a gesture the browser takes over puts the sheet back", () => {
    const { sheet, bar, close } = open();
    finger(bar, "pointerdown", 10, 0);
    finger(bar, "pointermove", 300, 100);
    finger(bar, "pointercancel", 300, 110);
    expect(close).not.toHaveBeenCalled();
    expect(sheet.style.transform).toBe("");
  });

  test("the content, a button in the bar, a mouse and a second finger pull nothing", () => {
    const { sheet, bar, text, button, close } = open();
    for (const [el, more] of [[text, {}], [button, {}], [bar, { pointerType: "mouse" }], [bar, { isPrimary: false }]] as const) {
      finger(el, "pointerdown", 10, 0, more);
      finger(el, "pointermove", 300, 100, more);
      finger(el, "pointerup", 300, 110, more);
    }
    expect(sheet.style.transform).toBe("");
    expect(close).not.toHaveBeenCalled();
  });
});
