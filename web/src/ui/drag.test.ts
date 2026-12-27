import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableDrag } from "./drag";
import { h } from "./dom";

// jsdom has no PointerEvent: MouseEvent + defined pointerType/pointerId/isPrimary (P2-FIX-06).
function pe(type: string, x: number, y: number, pointerType = "mouse", pointerId = 1, isPrimary = true): Event {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1 });
  Object.defineProperty(e, "pointerType", { value: pointerType });
  Object.defineProperty(e, "pointerId", { value: pointerId });
  Object.defineProperty(e, "isPrimary", { value: isPrimary });
  return e;
}

function rect(el: Element, r: { left: number; right: number; top: number; bottom: number; width?: number; height?: number }): void {
  el.getBoundingClientRect = () =>
    ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width ?? r.right - r.left, height: r.height ?? r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
}

// buildBoard creates main.board with two columns and three cards, with mocked rects.
function buildBoard() {
  const board = h("main", { class: "board" });
  const mkCol = (id: string, left: number, right: number) => {
    const sec = h("section", { class: "column", "data-column-id": id });
    const header = h("header", { class: "column-header" }, h("h2", {}, id));
    const list = h("ol", { class: "cards" });
    sec.append(header, list);
    rect(sec, { left, right, top: 0, bottom: 600 });
    board.append(sec);
    return { sec, header, list };
  };
  const mkCard = (list: HTMLElement, cardId: string, top: number, bottom: number) => {
    const btn = h("button", { class: "card", "data-card-id": cardId }, cardId);
    rect(btn, { left: 0, right: 200, top, bottom });
    list.append(h("li", {}, btn));
    return btn;
  };
  const a = mkCol("colA", 0, 300);
  const b = mkCol("colB", 310, 610);
  const card1 = mkCard(a.list, "card1", 100, 140);
  const card2 = mkCard(a.list, "card2", 150, 190);
  mkCard(b.list, "card3", 100, 140);
  rect(board, { left: 0, right: 1000, top: 0, bottom: 600 });
  document.body.append(board);
  return { board, colA: a, colB: b, card1, card2 };
}

// The long press, the frame loop and the column dwell run on a fake clock: wait(ms) advances it,
// so a busy machine that fires real timers late cannot change the result (P2-FIX-26).
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
const wait = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
// advanceUntil moves the fake clock one 16 ms frame at a time until cond holds, and fails when it
// still does not after maxMs of fake time: the result depends on the clock, not on the machine.
async function advanceUntil(cond: () => boolean, what: string, maxMs = 3000): Promise<void> {
  for (let t = 0; !cond(); t += 16) {
    if (t >= maxMs) throw new Error(`no ${what} after ${maxMs} ms of fake time`);
    await vi.advanceTimersByTimeAsync(16);
  }
}

describe("enableDrag", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("mouse drag of a card to another column calls onCardDrop with cardId, columnId, after", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const onDragStateChange = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn(), onDragStateChange });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120)); // > 5 px → drag starts; x=400 → colB
    await wait(30); // let rAF run
    board.dispatchEvent(pe("pointermove", 400, 130));
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 130));
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    // colB's other cards: card3 (midpoint 120). pointer y=130 → index 1 → after card3.
    expect(onCardDrop).toHaveBeenCalledWith("card1", "colB", "card3");
    // The board hears of the same place, and shows the card there until the move is saved (P5-FIX-06).
    expect(onDragStateChange).toHaveBeenLastCalledWith(false, expect.objectContaining({ cardId: "card1", pos: { columnId: "colB", after: "card3" } }));
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(document.querySelector(".drop-placeholder")).toBeNull();
    cleanup();
  });

  it("movement under 5 px starts no drag and the click passes through", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    const click = vi.fn();
    board.addEventListener("click", click);
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 12, 121)); // < 5 px
    board.dispatchEvent(pe("pointerup", 12, 121));
    card1.click();
    await wait(10);
    expect(onCardDrop).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1); // click not swallowed
    expect(document.querySelector(".drag-ghost")).toBeNull();
  });

  it("click after a real drag is swallowed once (panel does not open)", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    const click = vi.fn();
    board.addEventListener("click", click);
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    board.dispatchEvent(pe("pointermove", 400, 130)); // real drop into colB
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 130));
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    card1.click(); // swallowed
    card1.click(); // passes
    expect(click).toHaveBeenCalledTimes(1);
  });

  it.each(["mouse", "keyboard"])("a missing drop click does not consume the next %s activation", async (input) => {
    vi.useFakeTimers();
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    const click = vi.fn();
    card1.addEventListener("click", click);
    try {
      card1.dispatchEvent(pe("pointerdown", 10, 120));
      board.dispatchEvent(pe("pointermove", 400, 120));
      await vi.advanceTimersByTimeAsync(32);
      board.dispatchEvent(pe("pointermove", 400, 130));
      await vi.advanceTimersByTimeAsync(32);
      board.dispatchEvent(pe("pointerup", 400, 130));
      expect(onCardDrop).toHaveBeenCalledTimes(1);

      // A render can remove the drop target before the browser dispatches click.
      if (input === "mouse") {
        card1.dispatchEvent(pe("pointerdown", 10, 120));
        board.dispatchEvent(pe("pointerup", 10, 120));
      } else {
        card1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      card1.click();
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("touch: only a drag stops the page from scrolling, with a listener that is there before the finger", async () => {
    const { board, card1 } = buildBoard();
    const listens = vi.spyOn(board, "addEventListener");
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop: vi.fn(), onColumnDrop: vi.fn() });
    expect(listens.mock.calls.filter(([type]) => type === "touchmove").map((c) => c[2])).toEqual([{ passive: false }]);
    const stops = (): boolean => !card1.dispatchEvent(new Event("touchmove", { bubbles: true, cancelable: true }));
    expect(stops()).toBe(false);
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    expect(stops()).toBe(false); // it can still be a scroll
    await wait(350);
    expect(stops()).toBe(true);
    board.dispatchEvent(pe("pointerup", 10, 120, "touch"));
    expect(stops()).toBe(false);
    cleanup();
  });

  it("touch: moving before 300 ms aborts (scroll), long press then move drags", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    // move before long press → no drag
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    board.dispatchEvent(pe("pointermove", 30, 120, "touch")); // > 8 px slop
    await wait(350);
    board.dispatchEvent(pe("pointerup", 30, 120, "touch"));
    expect(onCardDrop).not.toHaveBeenCalled();
    expect(document.querySelector(".drag-ghost")).toBeNull();

    // long press then move → drag
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350); // long press fires
    board.dispatchEvent(pe("pointermove", 400, 120, "touch"));
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 120, "touch"));
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    expect(onCardDrop.mock.calls[0]?.[1]).toBe("colB");
  });

  it("Escape cancels an active drag without a callback", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    expect(board.classList.contains("drag-active")).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onCardDrop).not.toHaveBeenCalled();
    expect(board.classList.contains("drag-active")).toBe(false);
    expect(document.querySelector(".drag-ghost")).toBeNull();
  });

  it("canEdit false → no drag", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => false, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 120));
    expect(onCardDrop).not.toHaveBeenCalled();
    expect(document.querySelector(".drag-ghost")).toBeNull();
  });

  it("column drag by the header calls onColumnDrop", async () => {
    const { board, colA, colB } = buildBoard();
    const onColumnDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop: vi.fn(), onColumnDrop });
    colA.header.dispatchEvent(pe("pointerdown", 150, 20));
    board.dispatchEvent(pe("pointermove", 500, 20)); // starts the drag
    await wait(30);
    board.dispatchEvent(pe("pointermove", 500, 20)); // updates the target index (past colB midpoint 460)
    await wait(30);
    board.dispatchEvent(pe("pointerup", 500, 20));
    expect(onColumnDrop).toHaveBeenCalledTimes(1);
    // other columns: colB (midpoint 460). x=500 → index 1 → after colB.
    expect(onColumnDrop).toHaveBeenCalledWith("colA", "colB");
    void colB;
  });

  it("drop at the same place sends nothing (isNoop)", async () => {
    const { board, card2 } = buildBoard();
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    // card2 is second in colA; dropping it after card1 (its current predecessor) is a noop.
    card2.dispatchEvent(pe("pointerdown", 10, 170));
    board.dispatchEvent(pe("pointermove", 100, 170)); // still colA, below card1 midpoint (120) → index 1 → after card1
    await wait(30);
    board.dispatchEvent(pe("pointerup", 100, 170));
    expect(onCardDrop).not.toHaveBeenCalled();
  });

  it("cleanup removes ghost, placeholder and listeners", async () => {
    const { board, card1 } = buildBoard();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop: vi.fn(), onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    expect(document.querySelector(".drag-ghost")).not.toBeNull();
    cleanup();
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(document.querySelector(".drop-placeholder")).toBeNull();
    expect(board.classList.contains("drag-active")).toBe(false);
    // listeners gone: a further move/up does nothing
    board.dispatchEvent(pe("pointermove", 500, 120));
    board.dispatchEvent(pe("pointerup", 500, 120));
  });
});

describe("enableDrag ignores other pointers (P2-FIX-06)", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("a second pointerdown during a drag does not change the drop", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350); // long press: the drag starts
    board.dispatchEvent(pe("pointermove", 400, 120, "touch"));
    await wait(30);

    // A second finger lands on the other column's header mid-drag: nothing changes.
    board.dispatchEvent(pe("pointerdown", 400, 20, "touch", 2, false));
    board.dispatchEvent(pe("pointermove", 400, 130, "touch", 2, false)); // ignored
    board.dispatchEvent(pe("pointermove", 400, 130, "touch"));
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 130, "touch")); // the first finger drops
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    expect(onCardDrop).toHaveBeenCalledWith("card1", "colB", "card3");
    cleanup();
  });

  it("pointermove and pointerup with another pointer id are ignored", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120, "mouse", 2, false)); // other pointer: no drag
    await wait(30);
    expect(document.querySelector(".drag-ghost")).toBeNull();
    board.dispatchEvent(pe("pointerup", 400, 120, "mouse", 2, false)); // and no drop either
    expect(onCardDrop).not.toHaveBeenCalled();
    cleanup();
  });

  it("a non-primary pointerdown starts nothing", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "mouse", 2, false));
    board.dispatchEvent(pe("pointermove", 400, 120, "mouse", 2, false));
    await wait(30);
    board.dispatchEvent(pe("pointerup", 400, 120, "mouse", 2, false));
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(onCardDrop).not.toHaveBeenCalled();
    cleanup();
  });
});

describe("enableDrag on the phone layout (P2-FIX-19)", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  // scrollable gives the board a working scrollLeft (jsdom keeps it at 0), clamped to [0, max]. What lies
  // in it moves along.
  function scrollable(board: HTMLElement, max: number): () => number {
    let left = 0;
    Object.defineProperty(board, "scrollLeft", {
      configurable: true,
      get: () => left,
      set: (v: number) => {
        left = Math.max(0, Math.min(max, v));
      },
    });
    for (const el of board.querySelectorAll("section, button.card")) {
      const at = el.getBoundingClientRect();
      el.getBoundingClientRect = () => new DOMRect(at.x - left, at.y, at.width, at.height);
    }
    return () => left;
  }

  it("holding a touch drag still near the right edge keeps scrolling and drops into the column now under it", async () => {
    const { board, card1 } = buildBoard();
    rect(board, { left: 0, right: 330, top: 0, bottom: 600 }); // phone width: colB starts at 310, off screen
    const scrollLeft = scrollable(board, 400);
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350); // long press
    board.dispatchEvent(pe("pointermove", 300, 130, "touch")); // x=300 is in colA and within 40 px of the edge
    await wait(30);
    const first = scrollLeft();
    expect(first).toBeGreaterThan(0);
    await wait(200); // no further pointermove: the frame loop keeps scrolling
    expect(scrollLeft()).toBeGreaterThan(first);
    expect(board.classList.contains("drag-active")).toBe(true);
    board.dispatchEvent(pe("pointerup", 300, 130, "touch"));
    // colB moved left by the scroll and now lies under x=300.
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    expect(onCardDrop.mock.calls[0]?.[1]).toBe("colB");
  });

  it("a snapping board scrolls one column, waits there, then goes on to the next column", async () => {
    const { board, card1 } = buildBoard();
    const colC = h("section", { class: "column", "data-column-id": "colC" }, h("ol", { class: "cards" }));
    rect(colC, { left: 620, right: 920, top: 0, bottom: 600 });
    board.append(colC);
    rect(board, { left: 0, right: 330, top: 0, bottom: 600 });
    const scrollLeft = scrollable(board, 1000);
    const realStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
      el === board ? ({ scrollSnapType: "x mandatory" } as CSSStyleDeclaration) : realStyle(el, pseudo),
    );
    const onCardDrop = vi.fn();
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350);
    board.dispatchEvent(pe("pointermove", 300, 130, "touch")); // right edge zone, then held still
    // colB (left 310) comes to the column start (0) and the scroll stops there.
    await advanceUntil(() => scrollLeft() === 310, "scroll to colB");
    await wait(200);
    expect(scrollLeft()).toBe(310); // waiting at colB
    // Still held: after the wait it goes on to colC (left 620).
    await advanceUntil(() => scrollLeft() === 620, "scroll to colC");
    board.dispatchEvent(pe("pointerup", 300, 130, "touch"));
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    expect(onCardDrop.mock.calls[0]?.[1]).toBe("colC");
  });

  it("a drop between two columns shows the one that took the card, also when the board is built again (P4-FIX-01)", async () => {
    const { board, colB, card1 } = buildBoard();
    rect(board, { left: 0, right: 330, top: 0, bottom: 600 });
    const scrollLeft = scrollable(board, 1000);
    const realStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
      el === board ? ({ scrollSnapType: "x mandatory" } as CSSStyleDeclaration) : realStyle(el, pseudo),
    );
    const onCardDrop = vi.fn();
    // The board draws its columns again when a drag ends. A column that is off the page has no place.
    const onDragStateChange = (on: boolean): void => {
      if (on) return;
      const again = colB.sec.cloneNode(true) as HTMLElement;
      rect(again, { left: 310 - scrollLeft(), right: 610 - scrollLeft(), top: 0, bottom: 600 });
      colB.sec.replaceWith(again);
      rect(colB.sec, { left: 0, right: 0, top: 0, bottom: 0 });
    };
    enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn(), onDragStateChange });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350);
    board.dispatchEvent(pe("pointermove", 300, 130, "touch"));
    await advanceUntil(() => scrollLeft() >= 100, "scroll towards colB");
    expect(scrollLeft()).toBeLessThan(310); // still on the way
    board.dispatchEvent(pe("pointerup", 300, 130, "touch"));
    expect(onCardDrop.mock.calls[0]?.[1]).toBe("colB");
    expect(scrollLeft()).toBe(310); // colB starts where a column in view starts
  });

  it("a list that goes on under the window scrolls the page (P2-FIX-50)", async () => {
    const { board, colA, card1, card2 } = buildBoard();
    // A turned phone: the window is 390 high, the list is as long as its cards.
    const height = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 390 });
    let y = 0;
    Object.defineProperty(document.documentElement, "scrollTop", { configurable: true, get: () => y, set: (v: number) => (y = Math.max(0, Math.min(500, v))) });
    const at = (el: Element, top: number, bottom: number): void => {
      el.getBoundingClientRect = () => new DOMRect(0, top - y, 200, bottom - top);
    };
    Object.defineProperty(colA.list, "scrollTop", { get: () => 0, set: () => undefined }); // the list itself does not scroll
    at(colA.list, 90, 880);
    at(card1, 100, 140);
    at(card2, 700, 740);
    try {
      const onCardDrop = vi.fn();
      enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
      card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
      await wait(350);
      board.dispatchEvent(pe("pointermove", 150, 386, "touch"));
      await advanceUntil(() => y >= 490, "scroll to the end of the list"); // its end at 880 is in the window then
      board.dispatchEvent(pe("pointerup", 150, 386, "touch"));
      expect(onCardDrop).toHaveBeenCalledWith("card1", "colA", "card2");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      delete (document.documentElement as { scrollTop?: unknown }).scrollTop;
    }
  });

  it("no scrolling away from the edges", async () => {
    const { board, card1 } = buildBoard();
    rect(board, { left: 0, right: 360, top: 0, bottom: 600 });
    const scrollLeft = scrollable(board, 400);
    enableDrag(board, { canEdit: () => true, onCardDrop: vi.fn(), onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350);
    board.dispatchEvent(pe("pointermove", 150, 130, "touch"));
    await wait(100);
    expect(scrollLeft()).toBe(0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

  // tabs builds two column tabs above the board, like the phone column switcher.
  function tabs(): { tabA: HTMLElement; tabB: HTMLElement; list: () => HTMLElement[] } {
    const nav = h("nav", { class: "column-tabs" });
    const tabA = h("button", { class: "column-tab", "data-column-id": "colA" }, "A");
    const tabB = h("button", { class: "column-tab", "data-column-id": "colB" }, "B");
    rect(tabA, { left: 0, right: 80, top: -60, bottom: -16 });
    rect(tabB, { left: 90, right: 170, top: -60, bottom: -16 });
    nav.append(tabA, tabB);
    document.body.prepend(nav);
    return { tabA, tabB, list: () => [tabA, tabB] };
  }

  it("a card dropped on a column tab goes to the tab's handler, not to onCardDrop", async () => {
    const { board, card1 } = buildBoard();
    const t = tabs();
    const onCardDrop = vi.fn();
    const onTabDrop = vi.fn();
    enableDrag(board, {
      canEdit: () => true,
      onCardDrop,
      onColumnDrop: vi.fn(),
      columnTabs: { list: t.list, onCardDrop: onTabDrop },
    });
    const click = vi.fn();
    board.addEventListener("click", click);
    card1.dispatchEvent(pe("pointerdown", 10, 120, "touch"));
    await wait(350);
    board.dispatchEvent(pe("pointermove", 130, -40, "touch")); // over tab B
    await wait(30);
    expect(t.tabB.classList.contains("drop-target")).toBe(true);
    expect(document.querySelector(".drop-placeholder")).toBeNull(); // no placeholder in a column
    board.dispatchEvent(pe("pointerup", 130, -40, "touch"));
    expect(onTabDrop).toHaveBeenCalledWith("card1", "colB");
    expect(onCardDrop).not.toHaveBeenCalled();
    expect(t.tabB.classList.contains("drop-target")).toBe(false);
    expect(document.querySelector(".drag-ghost")).toBeNull();
    card1.click(); // the click after the drop is swallowed
    expect(click).not.toHaveBeenCalled();
  });

  it("leaving a tab clears its mark and the drop lands in the column again", async () => {
    const { board, card1 } = buildBoard();
    const t = tabs();
    const onCardDrop = vi.fn();
    const onTabDrop = vi.fn();
    enableDrag(board, {
      canEdit: () => true,
      onCardDrop,
      onColumnDrop: vi.fn(),
      columnTabs: { list: t.list, onCardDrop: onTabDrop },
    });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 40, -40)); // mouse: starts the drag
    board.dispatchEvent(pe("pointermove", 40, -40)); // over tab A
    await wait(30);
    expect(t.tabA.classList.contains("drop-target")).toBe(true);
    board.dispatchEvent(pe("pointermove", 400, 130)); // back into colB
    await wait(30);
    expect(t.tabA.classList.contains("drop-target")).toBe(false);
    expect(document.querySelector(".drop-placeholder")).not.toBeNull();
    board.dispatchEvent(pe("pointerup", 400, 130));
    expect(onTabDrop).not.toHaveBeenCalled();
    expect(onCardDrop).toHaveBeenCalledWith("card1", "colB", "card3");
  });

  it("a hidden tab (no size) and a column drag ignore the tabs", async () => {
    const { board, colB } = buildBoard();
    const t = tabs();
    rect(t.tabB, { left: 0, right: 0, top: 0, bottom: 0 });
    const onTabDrop = vi.fn();
    const onColumnDrop = vi.fn();
    enableDrag(board, {
      canEdit: () => true,
      onCardDrop: vi.fn(),
      onColumnDrop,
      columnTabs: { list: t.list, onCardDrop: onTabDrop },
    });
    colB.header.querySelector("h2")?.dispatchEvent(pe("pointerdown", 400, 10));
    board.dispatchEvent(pe("pointermove", 41, -40)); // starts the drag
    board.dispatchEvent(pe("pointermove", 41, -40)); // over tab A, left of colA's midpoint
    await wait(30);
    expect(t.tabA.classList.contains("drop-target")).toBe(false);
    board.dispatchEvent(pe("pointerup", 41, -40));
    expect(onTabDrop).not.toHaveBeenCalled();
    expect(onColumnDrop).toHaveBeenCalledWith("colB", null);
  });
});

describe("enableDrag follows the pointer and the scroll", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("a list scrolled by the wheel during the drag is measured again: the card lands under the pointer", async () => {
    const { board, colB, card1 } = buildBoard();
    // colB holds card3 and nine more cards, 50 px apart. The list is laid out like in a browser:
    // the wheel moves the cards up and the placeholder pushes the cards after it down.
    for (let i = 4; i <= 12; i++) {
      colB.list.append(h("li", {}, h("button", { class: "card", "data-card-id": `card${i}` }, `card${i}`)));
    }
    let scrolled = 0;
    const live = (el: Element, height: number): void => {
      el.getBoundingClientRect = () => {
        const at = Array.from(colB.list.children).indexOf(el.closest("li") as HTMLElement);
        const top = 100 + at * 50 - scrolled;
        return { left: 310, right: 610, top, bottom: top + height, width: 300, height, x: 310, y: top, toJSON: () => ({}) } as DOMRect;
      };
    };
    for (const li of Array.from(colB.list.children)) {
      live(li, 40);
      live(li.firstElementChild as HTMLElement, 40);
    }
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 160));
    await wait(30);
    board.dispatchEvent(pe("pointermove", 400, 160)); // after card3
    await wait(30);
    live(document.querySelector(".drop-placeholder") as HTMLElement, 40);

    scrolled = 300; // the wheel: card9 is where card3 was
    colB.list.dispatchEvent(new Event("scroll")); // a scroll event does not bubble
    expect(document.querySelector(".drop-placeholder")?.previousElementSibling?.textContent).toBe("card9");
    board.dispatchEvent(pe("pointerup", 400, 160));
    expect(onCardDrop).toHaveBeenCalledWith("card1", "colB", "card9");
    cleanup();
  });

  it("a press released outside the board starts no drag when the mouse comes back", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    const outside = h("div", {});
    document.body.append(outside);
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    outside.dispatchEvent(pe("pointerup", 400, 5));
    // The button is down again for something else: the old press must be forgotten all the same.
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    expect(document.querySelector(".drag-ghost")).toBeNull();
    board.dispatchEvent(pe("pointerup", 400, 120));
    expect(onCardDrop).not.toHaveBeenCalled();
    cleanup();
  });

  it("a mouse that moves without its button ends the gesture, also when no release was seen", async () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    const idleMove = (x: number): Event => {
      const e = pe("pointermove", x, 120);
      Object.defineProperty(e, "buttons", { value: 0 });
      return e;
    };
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(idleMove(400)); // before a drag started
    board.dispatchEvent(pe("pointermove", 420, 120));
    await wait(30);
    expect(document.querySelector(".drag-ghost")).toBeNull();

    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await wait(30);
    expect(document.querySelector(".drag-ghost")).not.toBeNull();
    board.dispatchEvent(idleMove(410)); // during the drag
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(onCardDrop).not.toHaveBeenCalled();
    cleanup();
  });

  it("a release before the next frame drops where the pointer let go", () => {
    const { board, card1 } = buildBoard();
    const onCardDrop = vi.fn();
    const cleanup = enableDrag(board, { canEdit: () => true, onCardDrop, onColumnDrop: vi.fn() });
    card1.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 200, 120)); // starts the drag, still over colA
    board.dispatchEvent(pe("pointermove", 400, 130));
    board.dispatchEvent(pe("pointerup", 400, 130)); // no frame ran in between
    expect(onCardDrop).toHaveBeenCalledTimes(1);
    expect(onCardDrop).toHaveBeenCalledWith("card1", "colB", "card3");
    cleanup();
  });
});
