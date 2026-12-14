import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPendingFocus, focusAfterRender, hasLabelManager, onPanelClose, openLabelManager, rerenderPanel, setPanelHost } from "./panel-host";

afterEach(() => {
  setPanelHost(null);
});

describe("panel-host", () => {
  it("rerenderPanel calls the host and is a no-op without one", () => {
    const rerender = vi.fn();
    rerenderPanel();
    expect(rerender).not.toHaveBeenCalled();
    setPanelHost({ rerender, openLabelManager: null });
    rerenderPanel();
    expect(rerender).toHaveBeenCalledTimes(1);
  });

  it("setPanelHost(null) runs every registered reset once, in order", () => {
    const order: string[] = [];
    onPanelClose(() => order.push("first"));
    onPanelClose(() => order.push("second"));
    setPanelHost({ rerender: () => {}, openLabelManager: null });
    expect(order).toEqual([]); // opening resets nothing
    setPanelHost(null);
    expect(order).toEqual(["first", "second"]);
  });

  it("hasLabelManager follows the host; openLabelManager calls it when present", () => {
    const manager = vi.fn();
    expect(hasLabelManager()).toBe(false);
    openLabelManager(); // no host: nothing happens
    expect(manager).not.toHaveBeenCalled();
    setPanelHost({ rerender: () => {}, openLabelManager: null });
    expect(hasLabelManager()).toBe(false);
    setPanelHost({ rerender: () => {}, openLabelManager: manager });
    expect(hasLabelManager()).toBe(true);
    openLabelManager();
    expect(manager).toHaveBeenCalledTimes(1);
  });

  describe("the focus after an editor closed (P2-FIX-31)", () => {
    function panelWith(...keys: string[]): HTMLElement {
      const panel = document.createElement("div");
      for (const k of keys) {
        const b = document.createElement("button");
        b.setAttribute("data-focus-key", k);
        panel.append(b);
      }
      document.body.replaceChildren(panel);
      return panel;
    }

    it("focuses the first requested control the render shows, once", () => {
      const panel = panelWith("other", "panel:add-desc");
      expect(applyPendingFocus(panel)).toBe(false); // nothing was asked for
      focusAfterRender("panel:edit-desc", "panel:add-desc");
      expect(applyPendingFocus(panel)).toBe(true);
      expect(document.activeElement?.getAttribute("data-focus-key")).toBe("panel:add-desc");
      (panel.firstElementChild as HTMLElement).focus();
      expect(applyPendingFocus(panel)).toBe(false); // the request is used up
      expect(document.activeElement?.getAttribute("data-focus-key")).toBe("other");
    });

    it("waits for the render that shows the control and gives up after four renders", () => {
      focusAfterRender("checklist:menu:item1");
      const empty = panelWith();
      expect(applyPendingFocus(empty)).toBe(false);
      expect(applyPendingFocus(empty)).toBe(false);
      expect(applyPendingFocus(panelWith("checklist:menu:item1"))).toBe(true);

      focusAfterRender("gone");
      for (let i = 0; i < 4; i++) expect(applyPendingFocus(empty)).toBe(false);
      // The control shows up too late: nobody is waiting for it any more.
      expect(applyPendingFocus(panelWith("gone"))).toBe(false);
      expect(document.activeElement).toBe(document.body);
    });

    it("closing or opening the panel drops the request", () => {
      focusAfterRender("panel:edit-title");
      setPanelHost(null);
      expect(applyPendingFocus(panelWith("panel:edit-title"))).toBe(false);
      focusAfterRender("panel:edit-title");
      setPanelHost({ rerender: () => {}, openLabelManager: null });
      expect(applyPendingFocus(panelWith("panel:edit-title"))).toBe(false);
    });
  });
});
