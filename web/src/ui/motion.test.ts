// P2-FIX-49: the animations of ui/motion.ts. jsdom has no layout and no Web Animations API, so the
// tests give elements a box and record what animate() was asked to do.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "./dom";
import { canAnimate, captureBoard, finishBoardMotion, leave, playBoard } from "./motion";

type Call = { el: Element; frames: Keyframe[]; animation: FakeAnimation };
class FakeAnimation extends EventTarget {
  cancel(): void {
    this.dispatchEvent(new Event("cancel"));
  }
  finish(): void {
    this.dispatchEvent(new Event("finish"));
  }
}

let calls: Call[] = [];
let boxes = new Map<Element, { left: number; top: number }>();
let reduce = false;

// A board of columns with cards, each at a place of its own: columns are 300 px apart, cards 100.
function board(columns: Record<string, string[]>): HTMLElement {
  const main = document.createElement("main");
  Object.defineProperty(main, "offsetWidth", { value: 1000 });
  let x = 0;
  for (const [columnId, cards] of Object.entries(columns)) {
    const list = h("ol", { class: "cards" });
    const section = h("section", { class: "column", "data-column-id": columnId }, h("span", { class: "column-count" }, String(cards.length)), list);
    boxes.set(section, { left: x, top: 0 });
    boxes.set(list, { left: x, top: 0 });
    cards.forEach((id, i) => {
      const item = h("li", { class: "card-item" }, h("button", { class: "card", "data-card-id": id }));
      boxes.set(item.firstElementChild as Element, { left: x, top: i * 100 });
      list.append(item);
    });
    main.append(section);
    x += 300;
  }
  document.body.replaceChildren(main);
  return main;
}

const moved = (id: string): Call | undefined => calls.find((c) => c.el.querySelector(`[data-card-id="${id}"]`) !== null && c.el.matches(".card-item"));

beforeEach(() => {
  calls = [];
  boxes = new Map();
  reduce = false;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query.includes("reduced-motion") }));
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const animation = new FakeAnimation();
    calls.push({ el: this, frames, animation });
    return animation as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const at = boxes.get(this) ?? { left: 0, top: 0 };
    const size = this.matches("section, ol") ? 1000 : 90;
    return new DOMRect(at.left, at.top, 280, size);
  });
});

afterEach(() => {
  finishBoardMotion();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as { animate?: unknown }).animate;
  document.body.replaceChildren();
});

describe("playBoard", () => {
  it("lets a card glide from its old place, also across columns, and leaves the others alone", () => {
    const from = captureBoard(board({ a: ["one", "two"], b: ["three"] }));
    const after = board({ a: ["two"], b: ["three", "one"] });
    playBoard(after, from);
    // "one" was at 0/0 and is now second in the column at 300: it starts 300 left and 100 up.
    expect(moved("one")?.frames[0]?.transform).toBe("translate(-300px, -100px)");
    expect(moved("two")?.frames[0]?.transform).toBe("translate(0px, 100px)");
    expect(moved("three")).toBeUndefined();
    // Its list does not clip it while it crosses the board.
    const list = after.querySelectorAll(".cards")[1] as HTMLElement;
    expect(list.classList.contains("has-flight")).toBe(true);
    moved("one")?.animation.finish();
    expect(list.classList.contains("has-flight")).toBe(false);
  });

  it("shows a new card and nods with the count that changed", () => {
    const from = captureBoard(board({ a: ["one"], b: [] }));
    playBoard(board({ a: ["one", "new"], b: [] }), from);
    expect(moved("new")?.frames[0]?.opacity).toBe(0);
    expect(calls.filter((c) => c.el.matches(".column-count"))).toHaveLength(1);
  });

  it("starts a dropped card where the pointer let it go", () => {
    const from = captureBoard(board({ a: ["one"], b: [] }));
    playBoard(board({ a: ["one"], b: [] }), from, { cardId: "one", left: 420, top: 60 });
    expect(moved("one")?.frames[0]?.transform).toBe("translate(420px, 60px)");
  });

  it("does nothing with reduced motion, for the first render, and for a move of a whole big board", () => {
    const many = Array.from({ length: 120 }, (_, i) => `c${String(i)}`);
    const big = captureBoard(board({ a: many.slice(0, 9), b: [] }));
    expect(big).not.toBeNull();
    playBoard(board({ a: [...many].reverse().slice(0, 9).concat(many), b: [] }), big);
    expect(calls.length).toBeLessThanOrEqual(80);
    calls = [];
    playBoard(board({ a: ["one"] }), null);
    reduce = true;
    expect(canAnimate()).toBe(false);
    expect(captureBoard(board({ a: ["one"] }))).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("leave", () => {
  it("removes the element at once and leaves an inert copy without ids, roles and focus keys", () => {
    const panel = h("aside", { id: "p", role: "dialog", class: "card-panel" }, h("button", { id: "b", "data-focus-key": "k" }, "x"));
    document.body.append(panel);
    leave(panel, "right");
    expect(panel.isConnected).toBe(false);
    const copy = document.querySelector(".is-leaving") as HTMLElement;
    expect(copy.getAttribute("aria-hidden")).toBe("true");
    expect(copy.inert).toBe(true);
    expect(document.querySelector("#p, #b, [role], [data-focus-key]")).toBeNull();
    calls[0]?.animation.finish();
    expect(document.querySelector(".is-leaving")).toBeNull();
  });

  it("only removes it with reduced motion", () => {
    reduce = true;
    const toast = h("div", { class: "toast" });
    document.body.append(toast);
    leave(toast, "fade");
    expect(document.body.childElementCount).toBe(0);
  });
});
