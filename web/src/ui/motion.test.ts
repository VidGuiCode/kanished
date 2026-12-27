// P2-FIX-49: the animations of ui/motion.ts. jsdom has no layout and no Web Animations API, so the
// tests give elements a box and record what animate() was asked to do.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "./dom";
import { canAnimate, captureBoard, finishBoardMotion, leave, playBoard } from "./motion";

type Call = { el: Element; frames: Keyframe[]; animation: FakeAnimation };
class FakeAnimation extends EventTarget {
  currentTime: number | null = 0;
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
let now = 0;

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
  now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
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

  it("goes on where it is when the board is built again with every card in its place (P2-FIX-50)", () => {
    const start = captureBoard(board({ a: ["one"], b: ["two"] }));
    const first = board({ a: [], b: ["two", "one", "new"] });
    playBoard(first, start);
    const played = calls.map((c) => [c.el.className.replace(" in-flight", ""), c.frames]);
    now += 90;
    calls = [];

    // The server's answer: the same board, built from new elements.
    const from = captureBoard(first);
    const second = board({ a: [], b: ["two", "one", "new"] });
    playBoard(second, from);
    expect(calls.map((c) => [c.el.className.replace(" in-flight", ""), c.frames])).toEqual(played);
    expect(calls.every((c) => second.contains(c.el) && c.animation.currentTime === 90)).toBe(true);
    const list = second.querySelectorAll(".cards")[1] as HTMLElement;
    expect(list.classList.contains("has-flight")).toBe(true);
    moved("one")?.animation.finish();
    expect(list.classList.contains("has-flight")).toBe(false);
  });

  it("goes on inside its list when the list has to scroll by now (P2-FIX-58)", () => {
    const start = captureBoard(board({ a: ["one"], b: ["two"] }));
    const first = board({ a: [], b: ["two", "one"] });
    playBoard(first, start);
    now += 90;
    calls = [];
    const from = captureBoard(first);
    const second = board({ a: [], b: ["two", "one"] });
    const list = second.querySelectorAll(".cards")[1] as HTMLElement;
    Object.defineProperty(list, "scrollHeight", { value: 900 });
    Object.defineProperty(list, "clientHeight", { value: 300 });
    playBoard(second, from);
    expect(moved("one")?.animation.currentTime).toBe(90);
    expect(list.classList.contains("has-flight")).toBe(false);
  });

  it("a card under way does not make the list of the next one count as a list that scrolls (P2-FIX-58)", () => {
    const start = captureBoard(board({ a: ["one", "two"], b: [] }));
    const first = board({ a: [], b: ["one", "two"] });
    playBoard(first, start);
    now += 90;
    calls = [];
    const from = captureBoard(first);
    const second = board({ a: [], b: ["one", "two"] });
    const list = second.querySelectorAll(".cards")[1] as HTMLElement;
    // A browser counts a card that is moved down as overflow, from the first animation on.
    Object.defineProperty(list, "scrollHeight", { get: () => (calls.length > 0 ? 900 : 300) });
    Object.defineProperty(list, "clientHeight", { value: 300 });
    playBoard(second, from);
    expect([moved("one"), moved("two")].map((c) => c?.el.classList.contains("in-flight"))).toEqual([true, true]);
  });

  it("another change does not touch a card on its way to the same place (P2-FIX-50)", () => {
    const start = captureBoard(board({ a: ["one", "two"], b: ["three"] }));
    const first = board({ a: ["two"], b: ["three", "one"] });
    playBoard(first, start);
    const flight = moved("one");
    if (flight === undefined) throw new Error("no flight");
    // Half way: 150 px left of its place and 50 px above it.
    now += 130;
    boxes.set(first.querySelector('[data-card-id="one"]') as Element, { left: 150, top: 50 });
    (flight.el as HTMLElement).style.transform = "matrix(1, 0, 0, 1, -150, -50)";
    calls = [];

    const from = captureBoard(first);
    playBoard(board({ a: ["two", "new"], b: ["three", "one"] }), from);
    expect(moved("one")?.frames).toEqual(flight.frames);
    expect(moved("one")?.animation.currentTime).toBe(130);
    expect(moved("one")?.el.classList.contains("in-flight")).toBe(true);
    expect(moved("new")?.frames[0]?.opacity).toBe(0);
    expect(calls.filter((c) => c.el === moved("one")?.el)).toHaveLength(1);
  });

  it("the list of a flight clips again only when no other card is on its way to it, and a finished move does not start again (P2-FIX-50)", () => {
    const start = captureBoard(board({ a: ["one", "two"], b: [] }));
    const first = board({ a: ["two"], b: ["one"] });
    playBoard(first, start);
    now += 200;
    const from = captureBoard(first);
    const second = board({ a: [], b: ["one", "two"] });
    calls = [];
    playBoard(second, from);
    const list = second.querySelectorAll(".cards")[1] as HTMLElement;
    moved("one")?.animation.finish();
    expect(list.classList.contains("has-flight")).toBe(true); // "two" still flies
    moved("two")?.animation.finish();
    expect(list.classList.contains("has-flight")).toBe(false);

    playBoard(first, start);
    now += 300; // longer than the move takes
    calls = [];
    const again = captureBoard(second);
    playBoard(board({ a: [], b: ["one", "two"] }), again);
    expect(calls).toEqual([]);
  });

  it("a card on its way across the board whose place changes flies on from where it is seen (P2-FIX-50)", () => {
    const start = captureBoard(board({ a: ["one"], b: ["three"] }));
    const first = board({ a: [], b: ["three", "one"] });
    playBoard(first, start);
    const flight = moved("one") as Call;
    boxes.set(first.querySelector('[data-card-id="one"]') as Element, { left: 150, top: 50 });
    (flight.el as HTMLElement).style.transform = "matrix(1, 0, 0, 1, -150, -50)";
    calls = [];
    const from = captureBoard(first);
    playBoard(board({ a: [], b: ["new", "three", "one"] }), from);
    expect(moved("one")?.frames[0]?.transform).toBe("translate(-150px, -150px)");
    expect(moved("one")?.el.classList.contains("in-flight")).toBe(true);
  });

  it("shows a new card and nods with the count that changed", () => {
    const from = captureBoard(board({ a: ["one"], b: [] }));
    playBoard(board({ a: ["one", "new"], b: [] }), from);
    expect(moved("new")?.frames[0]?.opacity).toBe(0);
    expect(calls.filter((c) => c.el.matches(".column-count"))).toHaveLength(1);
  });

  it("starts a dropped card where the pointer let it go", () => {
    const from = captureBoard(board({ a: ["one"], b: [] }));
    playBoard(board({ a: ["one"], b: [] }), from, { cardId: "one", left: 420, top: 60, pos: { columnId: "b", after: null } });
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

  it("the copy shows the same choices as the original (P2-FIX-50)", () => {
    const select = h("select", {}, h("option", {}, "None"), h("option", {}, "High")) as HTMLSelectElement;
    const panel = h("aside", {}, select);
    document.body.append(panel);
    select.selectedIndex = 1;
    leave(panel, "right");
    expect(document.querySelector<HTMLSelectElement>(".is-leaving select")?.value).toBe("High");
  });

  it("only removes it with reduced motion", () => {
    reduce = true;
    const toast = h("div", { class: "toast" });
    document.body.append(toast);
    leave(toast, "fade");
    expect(document.body.childElementCount).toBe(0);
  });
});
