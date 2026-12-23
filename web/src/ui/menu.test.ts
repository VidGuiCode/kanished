import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { closeMenu, openMenu } from "./menu";

function setup() {
  const anchor = document.createElement("button");
  anchor.setAttribute("aria-haspopup", "menu");
  document.body.append(anchor);
  const onSelect = vi.fn();
  return { anchor, onSelect };
}

function key(el: Element | Document, key: string): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

describe("openMenu", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("opens role=menu under the anchor, sets aria-expanded, focuses the first item", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [{ label: "A", onSelect }, { label: "B", onSelect }]);
    const menu = document.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(anchor.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toContain("A");
  });

  it("arrow keys, Home/End move focus; Enter selects and closes; Escape closes and refocuses anchor", () => {
    const { anchor, onSelect } = setup();
    const a = vi.fn();
    const b = vi.fn();
    openMenu(anchor, [
      { label: "A", onSelect: a },
      { label: "B", onSelect: b },
    ]);
    key(document, "ArrowDown");
    expect(document.activeElement?.textContent).toContain("B");
    key(document, "ArrowDown"); // wraps
    expect(document.activeElement?.textContent).toContain("A");
    key(document, "End");
    expect(document.activeElement?.textContent).toContain("B");
    key(document, "Home");
    expect(document.activeElement?.textContent).toContain("A");
    key(document, "ArrowUp"); // wraps to last
    expect(document.activeElement?.textContent).toContain("B");
    (document.activeElement as HTMLElement).click();
    expect(b).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(anchor);

    openMenu(anchor, [{ label: "A", onSelect }]);
    key(document, "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(anchor);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("Tab closes the open menu and lets the focus move on (P2-REVIEW)", () => {
    const { anchor } = setup();
    const onSelect = vi.fn();
    openMenu(anchor, [
      { label: "A", onSelect },
      { label: "B", onSelect },
    ]);
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
    expect(ev.defaultPrevented).toBe(false); // the browser moves the focus, not this menu
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("click outside closes without selecting", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [{ label: "A", onSelect }]);
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("disabled items are not focusable via arrows and do not fire", () => {
    const { anchor } = setup();
    const off = vi.fn();
    openMenu(anchor, [
      { label: "Off", onSelect: off, disabled: true, hint: "not now" },
      { label: "On", onSelect: vi.fn() },
    ]);
    expect(document.activeElement?.textContent).toContain("On"); // first enabled focused
    key(document, "ArrowDown"); // wraps to On again (Off skipped)
    expect(document.activeElement?.textContent).toContain("On");
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    const offBtn = menu.querySelector("button[disabled]");
    expect(offBtn).not.toBeNull();
    expect(offBtn?.textContent).toContain("not now");
    (offBtn as HTMLButtonElement).click();
    expect(off).not.toHaveBeenCalled();
  });

  it("returns the focus to a rebuilt anchor by its focus key (P2-FIX-04b)", () => {
    const anchor = document.createElement("button");
    anchor.setAttribute("aria-haspopup", "menu");
    anchor.setAttribute("data-focus-key", "col-menu:colA");
    document.body.append(anchor);
    openMenu(anchor, [{ label: "A", onSelect: vi.fn() }]);
    // The board rebuilds its buttons while the menu is open: the kept anchor is detached.
    anchor.remove();
    const rebuilt = document.createElement("button");
    rebuilt.setAttribute("aria-haspopup", "menu");
    rebuilt.setAttribute("data-focus-key", "col-menu:colA");
    document.body.append(rebuilt);
    key(document, "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(rebuilt);
  });

  it("closeMenu removes the open menu and refocuses its anchor (P2-FIX-05)", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [{ label: "A", onSelect }]);
    closeMenu();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(anchor);
    closeMenu(); // nothing open: harmless
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("a second menu replaces the first", () => {
    const { anchor } = setup();
    openMenu(anchor, [{ label: "A", onSelect: vi.fn() }]);
    openMenu(anchor, [{ label: "B", onSelect: vi.fn() }]);
    expect(document.querySelectorAll('[role="menu"]').length).toBe(1);
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("B");
  });

  it("a menu can have a name, a head line and a class of its own (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    const head = document.createElement("div");
    head.className = "menu-head";
    head.textContent = "Ana";
    openMenu(anchor, [{ label: "A", onSelect }], { label: "Room", head, className: "room-menu" });
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.getAttribute("aria-label")).toBe("Room");
    expect(menu.className).toBe("menu room-menu");
    // The head line is the first thing in the menu and no item: the arrow keys skip it.
    expect(menu.firstElementChild).toBe(head);
    expect(document.activeElement?.textContent).toBe("A");
    key(document, "ArrowUp");
    expect(document.activeElement?.textContent).toBe("A");
    // Without the options the menu has no name and one class.
    openMenu(anchor, [{ label: "B", onSelect }]);
    const plain = document.querySelector('[role="menu"]') as HTMLElement;
    expect(plain.hasAttribute("aria-label")).toBe(false);
    expect(plain.className).toBe("menu");
  });

  it("an item keeps its words together and can carry an icon, a meta text with a dot and a class (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [
      { label: "People", hint: "Who is here", icon: "people", meta: "2 online of 4", dot: "live", className: "menu-people", onSelect },
      { label: "Key", meta: "Not saved", dot: "ember", onSelect },
      { label: "Labels", meta: "6", onSelect },
      { label: "Plain", onSelect },
    ]);
    const items = Array.from(document.querySelectorAll<HTMLButtonElement>(".menu-item"));
    const [people, keyItem, labels, plain] = items;
    expect(people?.className).toBe("menu-item menu-people");
    expect(Array.from(people?.children ?? []).map((el) => el.getAttribute("class"))).toEqual([
      "icon icon-people menu-icon",
      "menu-words",
      "menu-meta",
    ]);
    expect(people?.querySelector(".menu-label")?.textContent).toBe("People");
    expect(people?.querySelector(".menu-hint")?.textContent).toBe("Who is here");
    expect(people?.querySelector(".menu-meta")?.textContent).toBe("2 online of 4");
    // The dot is a picture: the words beside it say the state.
    expect(people?.querySelector(".menu-meta .dot-live")?.getAttribute("aria-hidden")).toBe("true");
    expect(keyItem?.querySelector(".menu-meta .dot-ember")).not.toBeNull();
    expect(keyItem?.querySelector(".menu-icon")).toBeNull();
    expect(labels?.querySelector(".menu-meta")?.textContent).toBe("6");
    expect(labels?.querySelector(".menu-meta")?.childElementCount).toBe(0);
    expect(plain?.querySelector(".menu-meta")).toBeNull();
    expect(plain?.querySelector(".menu-hint")).toBeNull();
    expect(plain?.textContent).toBe("Plain");
  });

  it("a separator is a line before its item, and the page on screen is marked (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [
      { label: "A", onSelect },
      { label: "B", separator: true, current: true, onSelect },
    ]);
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(Array.from(menu.children).map((el) => el.getAttribute("role"))).toEqual(["menuitem", "separator", "menuitem"]);
    expect(menu.children[1]?.className).toBe("menu-separator");
    // The line is no stop for the arrow keys.
    key(document, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("B");
    expect(menu.children[2]?.getAttribute("aria-current")).toBe("page");
    expect(menu.children[0]?.hasAttribute("aria-current")).toBe(false);
  });

  it("a radio item is one of a set; a checked item without radio stays a checkbox (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [
      { label: "Manual", checked: true, radio: true, onSelect },
      { label: "Priority", checked: false, radio: true, onSelect },
      { label: "Done column", checked: true, onSelect },
    ]);
    const items = Array.from(document.querySelectorAll(".menu-item"));
    expect(items.map((b) => b.getAttribute("role"))).toEqual(["menuitemradio", "menuitemradio", "menuitemcheckbox"]);
    expect(items.map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false", "true"]);
  });

  it("a side action is a second item in the same row, with its own action (P2-FIX-39)", () => {
    const { anchor } = setup();
    const main = vi.fn();
    const side = vi.fn();
    const last = vi.fn();
    const items = (): Parameters<typeof openMenu>[1] => [
      { label: "Save owner key", onSelect: main, side: { label: "Not now", onSelect: side, className: "dismiss" } },
      { label: "Last", onSelect: last },
    ];
    openMenu(anchor, items());
    const row = document.querySelector(".menu-row") as HTMLElement;
    expect(row.getAttribute("role")).toBe("none");
    expect(Array.from(row.children).map((el) => el.className)).toEqual(["menu-item", "menu-side dismiss"]);
    expect(row.children[1]?.getAttribute("role")).toBe("menuitem");
    expect(row.children[1]?.getAttribute("type")).toBe("button");
    // The arrow keys stop on both.
    key(document, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("Not now");
    key(document, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("Last");

    (row.children[1] as HTMLButtonElement).click();
    expect(side).toHaveBeenCalledTimes(1);
    expect(main).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')).toBeNull();

    openMenu(anchor, items());
    (document.querySelector(".menu-row .menu-item") as HTMLButtonElement).click();
    expect(main).toHaveBeenCalledTimes(1);
    expect(side).toHaveBeenCalledTimes(1);

    // A side action without a class has only its own.
    openMenu(anchor, [{ label: "A", onSelect: main, side: { label: "B", onSelect: side } }]);
    expect(document.querySelector(".menu-row")?.children[1]?.className).toBe("menu-side");
  });

  it("align “end” lines the menu up with the right edge of its anchor, inside the window (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    anchor.getBoundingClientRect = () => ({ left: 700, right: 800, top: 10, bottom: 46, width: 100, height: 36, x: 700, y: 10, toJSON: () => ({}) });
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(240);
    try {
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu.style.left).toBe("560px"); // 800 - 240
      expect(menu.style.top).toBe("54px"); // 46 + 8
      // The default lines up with the left edge, 4 px under the anchor.
      openMenu(anchor, [{ label: "A", onSelect }]);
      const start = document.querySelector('[role="menu"]') as HTMLElement;
      expect(start.style.left).toBe("700px");
      expect(start.style.top).toBe("50px");
      // An anchor near the left edge: the menu stays 8 px inside the window.
      anchor.getBoundingClientRect = () => ({ left: 20, right: 120, top: 10, bottom: 46, width: 100, height: 36, x: 20, y: 10, toJSON: () => ({}) });
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect((document.querySelector('[role="menu"]') as HTMLElement).style.left).toBe("8px");
    } finally {
      width.mockRestore();
    }
  });

  it("a menu without room under its anchor opens above it, when it fits there (P2-FIX-40)", () => {
    const { anchor, onSelect } = setup();
    const at = (top: number): void => {
      anchor.getBoundingClientRect = () => ({ left: 700, right: 728, top, bottom: top + 24, width: 28, height: 24, x: 700, y: top, toJSON: () => ({}) });
    };
    const top = (): string => (document.querySelector('[role="menu"]') as HTMLElement).style.top;
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(180);
    const windowHeight = vi.spyOn(window, "innerHeight", "get").mockReturnValue(720);
    try {
      // Room under the anchor: 8 px under it (align "end").
      at(300);
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect(top()).toBe("332px"); // 300 + 24 + 8
      // The menu would end 8 px above the window's lower edge at most: 500 + 24 + 8 + 180 = 712.
      at(500);
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect(top()).toBe("532px");
      // One pixel lower it does not fit: it opens above, 8 px over the anchor.
      at(501);
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect(top()).toBe("313px"); // 501 - 8 - 180
      // The default gap is 4 px, above as below.
      at(600);
      openMenu(anchor, [{ label: "A", onSelect }]);
      expect(top()).toBe("416px"); // 600 - 4 - 180
      // No room above either (a menu taller than the space on both sides): it moves up until it
      // ends 8 px over the window's lower edge, and one higher than the window scrolls (P2-FIX-50).
      height.mockReturnValue(600);
      at(300);
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect(top()).toBe("112px"); // 720 - 8 - 600
      height.mockReturnValue(704);
      openMenu(anchor, [{ label: "A", onSelect }], { align: "end" });
      expect(top()).toBe("8px");
      expect((document.querySelector('[role="menu"]') as HTMLElement).style.maxHeight).toBe("704px");
    } finally {
      height.mockRestore();
      windowHeight.mockRestore();
    }
  });

  it("a sheet is not placed under its anchor and dims the page; a click on the dim closes it (P2-FIX-39)", () => {
    const { anchor, onSelect } = setup();
    openMenu(anchor, [{ label: "A", onSelect }], { sheet: true, className: "room-menu" });
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.className).toBe("menu menu-sheet room-menu");
    expect(menu.style.left).toBe("");
    expect(menu.style.top).toBe("");
    const scrim = document.querySelector(".menu-scrim") as HTMLElement;
    // The dim lies under the sheet in the page, so the sheet is painted over it.
    expect(scrim.nextElementSibling).toBe(menu);
    // The press on the dim does not close the sheet: the click that follows it does. With the dim
    // gone at the press, the click of a finger would land on what is under it.
    scrim.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    scrim.click();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector(".menu-scrim")).toBeNull();
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(anchor);
    expect(onSelect).not.toHaveBeenCalled();

    // Escape and an item close the dim with the sheet; a plain menu has none.
    openMenu(anchor, [{ label: "A", onSelect }], { sheet: true });
    key(document, "Escape");
    expect(document.querySelector(".menu-scrim")).toBeNull();
    openMenu(anchor, [{ label: "A", onSelect }], { sheet: true });
    (document.querySelector(".menu-item") as HTMLButtonElement).click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".menu-scrim")).toBeNull();
    openMenu(anchor, [{ label: "A", onSelect }]);
    expect(document.querySelector(".menu-scrim")).toBeNull();
  });

  it("a layout change closes the menu; a hidden anchor leaves the focus to the fallback (P2-FIX-53)", () => {
    let change: (ev: { matches: boolean }) => void = () => {};
    const removed = vi.fn();
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: (_: string, cb: typeof change) => {
        change = cb;
      },
      removeEventListener: removed,
    }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { anchor, onSelect } = setup();
    const other = document.createElement("button");
    document.body.append(other);
    openMenu(anchor, [{ label: "A", onSelect }], { fallbackFocus: () => other });
    anchor.hidden = true;
    change({ matches: true });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(other);
    expect(removed).toHaveBeenCalledTimes(1);

    // An anchor that is still there keeps the focus.
    anchor.hidden = false;
    openMenu(anchor, [{ label: "A", onSelect }], { fallbackFocus: () => other });
    change({ matches: false });
    expect(document.activeElement).toBe(anchor);
  });
});
