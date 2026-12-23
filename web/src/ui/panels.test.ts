import { afterEach, describe, expect, it, vi } from "vitest";
import { h } from "./dom";
import { closeAllPanels, isTopPanel, layerAbove, registerPanel } from "./panels";

// The registry is module state: every test unregisters what it added.
const unregisters: Array<() => void> = [];
function register(close: () => void): () => void {
  const off = registerPanel(close);
  unregisters.push(off);
  return off;
}

afterEach(() => {
  for (const off of unregisters.splice(0)) off();
  closeAllPanels(); // nothing left over from an earlier test
});

describe("layerAbove (P2-FIX-50)", () => {
  it("sees an open dialog or menu, and not the copy of one that is leaving", () => {
    expect(layerAbove()).toBe(false);
    const menu = h("div", { class: "menu" });
    document.body.append(menu);
    expect(layerAbove()).toBe(true);
    menu.classList.add("is-leaving");
    expect(layerAbove()).toBe(false);
    const backdrop = h("div", { class: "dialog-backdrop is-leaving" }, h("div", { class: "dialog" }));
    document.body.append(backdrop);
    expect(layerAbove()).toBe(false);
    backdrop.classList.remove("is-leaving");
    expect(layerAbove()).toBe(true);
    menu.remove();
    backdrop.remove();
  });
});

describe("panels registry (P2-FIX-05)", () => {
  it("closeAllPanels calls every registered close once", () => {
    // A real panel removes itself from the registry inside its own close.
    const a = vi.fn();
    const b = vi.fn();
    let offA = (): void => {};
    let offB = (): void => {};
    offA = register(() => {
      a();
      offA();
    });
    offB = register(() => {
      b();
      offB();
    });
    closeAllPanels();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    closeAllPanels(); // nothing is open any more
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("a close that was unregistered is not called", () => {
    const close = vi.fn();
    const off = register(close);
    off();
    closeAllPanels();
    expect(close).not.toHaveBeenCalled();
  });

  it("a close that unregisters another one during closeAllPanels does not break the loop", () => {
    const order: string[] = [];
    let offSecond = (): void => {};
    register(() => {
      order.push("first");
      offSecond(); // the first panel takes the second one down with it
    });
    offSecond = register(() => order.push("second"));
    closeAllPanels();
    expect(order).toEqual(["first", "second"]); // the copy is iterated, nothing throws
  });
});

describe("isTopPanel (P2-FIX-05)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("is true only for the last panel in the document", () => {
    const card = document.createElement("div");
    card.className = "card-panel";
    const archived = document.createElement("div");
    archived.className = "side-panel archived-panel"; // the classes the side-panel frame sets
    document.body.append(card);
    expect(isTopPanel(card)).toBe(true);
    document.body.append(archived); // opened later, so it is on top
    expect(isTopPanel(card)).toBe(false);
    expect(isTopPanel(archived)).toBe(true);
    document.body.append(card); // pressing the button again brings the card panel back to the front
    expect(isTopPanel(card)).toBe(true);
    expect(isTopPanel(archived)).toBe(false);
  });

  it("counts every side panel by the frame's class, whatever its name (P2-FIX-29)", () => {
    const card = document.createElement("div");
    card.className = "card-panel";
    const later = document.createElement("div");
    later.className = "side-panel some-new-panel"; // a panel added after this list was written
    document.body.append(card, later);
    expect(isTopPanel(later)).toBe(true);
    expect(isTopPanel(card)).toBe(false);
  });

  it("is false for an element that is no panel", () => {
    const other = document.createElement("div");
    document.body.append(other);
    expect(isTopPanel(other)).toBe(false);
  });
});
