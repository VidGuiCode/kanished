// Modal drawers (P2-FIX-30): the backdrop and its click, the inert page, the stack of two drawers,
// Tab kept inside the top drawer and the focus after a close. jsdom has no layout and does not act
// on `inert`, so these tests read the attribute and the focus; e2e/drawers.spec.ts proves in a
// browser that the page behind really cannot be clicked or reached with Tab.
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllDialogs, confirmDialog } from "./dialog";
import { h } from "./dom";
import { openDrawer, raiseDrawer } from "./drawer";
import { closeAllPanels } from "./panels";

afterEach(() => {
  closeAllPanels(); // a failing test must not leave a drawer open
  document.body.replaceChildren();
});

// page builds what is on the page before a drawer opens: the app with one button, and the two live
// regions of ui/announce.ts.
function page() {
  const opener = h("button", { type: "button", class: "opener" }, "Open");
  const app = h("div", { id: "app" }, opener);
  const polite = h("div", { class: "sr-only", "aria-live": "polite" });
  const alert = h("div", { class: "sr-only alert-region", role: "alert" });
  document.body.append(app, polite, alert);
  return { app, opener, polite, alert };
}

// drawer opens a drawer with the given controls. Its close does what a real drawer's close does:
// it runs once, releases the drawer and counts.
function drawer(className: string, ...children: HTMLElement[]) {
  const panel = h("aside", { class: className }, ...children);
  const onClose = vi.fn();
  let release = (): void => {};
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    release();
    onClose();
  };
  release = openDrawer(panel, close);
  const backdrop = panel.previousElementSibling as HTMLElement;
  return { panel, backdrop, close, onClose };
}

function button(text: string, attrs: Record<string, unknown> = {}): HTMLButtonElement {
  return h("button", { type: "button", ...attrs }, text);
}

// tab presses Tab on the document and reports whether the drawer handled it (preventDefault).
function tab(shift = false): boolean {
  const ev = new KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(ev);
  return ev.defaultPrevented;
}

function click(el: HTMLElement, detail: number): void {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
}

function inert(el: Element): boolean {
  return el.hasAttribute("inert");
}

describe("openDrawer", () => {
  it("puts the backdrop and then the drawer at the end of the body and marks the drawer modal", () => {
    page();
    const { panel, backdrop } = drawer("side-panel members-panel", button("Close"));
    const last = Array.from(document.body.children).slice(-2);
    expect(last).toEqual([backdrop, panel]);
    expect(backdrop.className).toBe("drawer-backdrop");
    expect(panel.getAttribute("aria-modal")).toBe("true");
  });

  it("makes the page inert while the drawer is open, but not the live regions, and gives it back", () => {
    const { app, polite, alert } = page();
    const d = drawer("side-panel members-panel", button("Close"));
    expect(inert(app)).toBe(true);
    // An inert live region is silent: an error spoken while a drawer is open would be lost.
    expect(inert(polite)).toBe(false);
    expect(inert(alert)).toBe(false);
    expect(inert(d.panel)).toBe(false);
    expect(inert(d.backdrop)).toBe(false); // it must take the click that closes

    d.close();
    expect(inert(app)).toBe(false);
    expect(d.panel.isConnected).toBe(false);
    expect(d.backdrop.isConnected).toBe(false);
  });

  it("a toast stays usable while a drawer is open: its Undo must take a click (P2-FIX-34)", () => {
    page();
    // The toast of an archive shows before the drawer opens, and one can appear while it is open.
    const before = h("div", { class: "toast" }, button("Undo"));
    document.body.append(before);
    const d = drawer("side-panel archived-panel", button("Close"));
    expect(inert(before)).toBe(false);
    const during = h("div", { class: "toast toast-alert" });
    document.body.append(during);
    expect(inert(during)).toBe(false);
    d.close();
    expect(inert(before)).toBe(false);
  });

  it("only the backdrop of the top drawer dims: one under another drawer is marked covered (P2-FIX-35)", () => {
    page();
    const first = drawer("side-panel archived-panel", button("Close"));
    expect(first.backdrop.classList.contains("is-covered")).toBe(false);
    const second = drawer("card-panel", button("Close"));
    expect(first.backdrop.className).toBe("drawer-backdrop is-covered");
    expect(second.backdrop.className).toBe("drawer-backdrop");
    // The card closes: Archived is on top again and its backdrop dims again.
    second.close();
    expect(first.backdrop.className).toBe("drawer-backdrop");
    first.close();
  });

  it("leaves what opens above the drawer alone: a dialog and a menu stay usable", () => {
    const { app } = page();
    const first = drawer("side-panel archived-panel", button("Close"));
    // A confirm dialog and a menu opened from the drawer are added to the body after it.
    const dialog = h("div", { class: "dialog-backdrop" }, h("div", { class: "dialog" }));
    const menu = h("div", { class: "menu", role: "menu" });
    document.body.append(dialog, menu);

    // A second drawer opens while they are there: the page and the first drawer are inert, the
    // dialog and the menu are not.
    const second = drawer("card-panel", button("Close"));
    expect(inert(app)).toBe(true);
    expect(inert(first.panel)).toBe(true);
    expect(inert(dialog)).toBe(false);
    expect(inert(menu)).toBe(false);
    second.close();
    first.close();
  });

  it("does not take back an inert it did not set", () => {
    const { app } = page();
    const frozen = h("div", { class: "frozen", inert: "" });
    document.body.append(frozen);
    const d = drawer("card-panel", button("Close"));
    expect(inert(app)).toBe(true);
    d.close();
    expect(inert(app)).toBe(false);
    expect(inert(frozen)).toBe(true);
  });

  it("registers the close: closeAllPanels closes the drawer", () => {
    page();
    const d = drawer("card-panel", button("Close"));
    closeAllPanels();
    expect(d.onClose).toHaveBeenCalledTimes(1);
    expect(d.panel.isConnected).toBe(false);
    closeAllPanels(); // released: not closed a second time
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("a second call of the release does nothing", () => {
    const { app } = page();
    const panel = h("aside", { class: "card-panel" });
    const release = openDrawer(panel, () => {});
    release();
    const other = drawer("side-panel labels-panel", button("Close"));
    release(); // must not take the page back from the drawer that is open now
    expect(inert(app)).toBe(true);
    expect(other.panel.isConnected).toBe(true);
    other.close();
  });

  it("forgets a drawer whose panel left the document without its close", () => {
    const { app } = page();
    const stale = drawer("card-panel", button("Close"));
    stale.panel.remove(); // a view wiped it; its close never ran
    const d = drawer("side-panel labels-panel", button("Close"));
    expect(stale.backdrop.isConnected).toBe(false); // no orphan backdrop stays over the page
    d.close();
    // Nothing is open: the page is usable, although the stale drawer never released it.
    expect(inert(app)).toBe(false);
    expect(document.querySelectorAll(".drawer-backdrop")).toHaveLength(0);
  });
});

describe("the backdrop", () => {
  it("a click closes the drawer with the drawer's own close", () => {
    page();
    const d = drawer("side-panel members-panel", button("Close"));
    click(d.backdrop, 1);
    expect(d.onClose).toHaveBeenCalledTimes(1);
    expect(d.panel.isConnected).toBe(false);
  });

  it("a click from the keyboard or from code (detail 0) closes too", () => {
    page();
    const d = drawer("side-panel members-panel", button("Close"));
    d.backdrop.click();
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("the second click of a double click closes nothing: the first one opened the drawer", () => {
    page();
    const d = drawer("card-panel", button("Close"));
    click(d.backdrop, 2);
    click(d.backdrop, 3);
    expect(d.onClose).not.toHaveBeenCalled();
    expect(d.panel.isConnected).toBe(true);
    click(d.backdrop, 1); // a click of its own closes
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("a click inside the drawer closes nothing", () => {
    page();
    const inside = button("Rename");
    const d = drawer("side-panel members-panel", inside);
    click(inside, 1);
    click(d.panel, 1);
    expect(d.onClose).not.toHaveBeenCalled();
  });

  it("a press that starts in the drawer and ends on the backdrop is no click on the backdrop", () => {
    // Selecting text and letting go outside, or a drag that leaves the drawer: the browser sends
    // the click to the common ancestor of the two targets, the body, never to the backdrop.
    page();
    const d = drawer("card-panel", button("Close"));
    d.panel.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    d.backdrop.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    click(document.body, 1);
    expect(d.onClose).not.toHaveBeenCalled();
    expect(d.panel.isConnected).toBe(true);
  });

  it("a drag over the backdrop closes nothing; a click after it does", () => {
    // Pressing on a card that shows behind the backdrop and moving it: with a mouse the browser
    // sends a click when the button comes up over the backdrop, far from where it went down.
    page();
    const d = drawer("side-panel members-panel", button("Close"));
    const at = (type: string, x: number, y: number): void => {
      d.backdrop.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, detail: 1 }));
    };
    at("pointerdown", 100, 200);
    at("click", 240, 210);
    expect(d.onClose).not.toHaveBeenCalled();
    expect(d.panel.isConnected).toBe(true);

    // A hand is never perfectly still: a few pixels are still a click.
    at("pointerdown", 100, 200);
    at("click", 103, 204);
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("a drag does not make the next click from the keyboard or from code a drag", () => {
    page();
    const d = drawer("side-panel members-panel", button("Close"));
    d.backdrop.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 200 }));
    d.backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 300, clientY: 200, detail: 1 }));
    expect(d.onClose).not.toHaveBeenCalled();
    d.backdrop.click(); // no press before it: the old press is forgotten
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the wheel from scrolling the page under it", () => {
    page();
    const d = drawer("card-panel", button("Close"));
    const wheel = new Event("wheel", { bubbles: true, cancelable: true });
    d.backdrop.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    // The wheel inside the drawer scrolls the drawer.
    const inside = new Event("wheel", { bubbles: true, cancelable: true });
    d.panel.dispatchEvent(inside);
    expect(inside.defaultPrevented).toBe(false);
  });
});

describe("a drawer on a drawer", () => {
  it("the lower drawer is inert under the upper one, and usable again when the upper one closes", () => {
    const { app } = page();
    const archived = drawer("side-panel archived-panel", button("Open card"));
    const card = drawer("card-panel", button("Close"));

    // Body order is screen order: Archived, then the card with its own backdrop between them.
    expect(Array.from(document.body.children).slice(-4)).toEqual([archived.backdrop, archived.panel, card.backdrop, card.panel]);
    expect(inert(app)).toBe(true);
    expect(inert(archived.panel)).toBe(true);
    expect(inert(card.panel)).toBe(false);

    card.close();
    expect(inert(archived.panel)).toBe(false);
    expect(inert(app)).toBe(true); // Archived is still open
    archived.close();
    expect(inert(app)).toBe(false);
  });

  it("a click on the upper backdrop closes only the upper drawer", () => {
    page();
    const archived = drawer("side-panel archived-panel", button("Open card"));
    const card = drawer("card-panel", button("Close"));
    click(card.backdrop, 1);
    expect(card.onClose).toHaveBeenCalledTimes(1);
    expect(archived.onClose).not.toHaveBeenCalled();
    expect(archived.panel.isConnected).toBe(true);
  });

  it("the backdrop of a drawer that is not on top closes nothing", () => {
    // It lies under the upper backdrop, so a pointer cannot reach it; a click from code must not
    // close a drawer that is covered either.
    page();
    const archived = drawer("side-panel archived-panel", button("Open card"));
    const card = drawer("card-panel", button("Close"));
    click(archived.backdrop, 1);
    expect(archived.onClose).not.toHaveBeenCalled();
    expect(card.onClose).not.toHaveBeenCalled();
  });

  it("closing the lower drawer first keeps the upper one modal", () => {
    // "Manage labels" in a card opened from Archived: Archived closes under the card (P2-FIX-29).
    const { app } = page();
    const archived = drawer("side-panel archived-panel", button("Open card"));
    const card = drawer("card-panel", button("Close"));
    archived.close();
    expect(card.panel.isConnected).toBe(true);
    expect(inert(card.panel)).toBe(false);
    expect(inert(app)).toBe(true);
    click(card.backdrop, 1);
    expect(card.onClose).toHaveBeenCalledTimes(1);
    expect(inert(app)).toBe(false);
  });

  it("raiseDrawer puts a drawer on top, with its backdrop under it", () => {
    page();
    const card = drawer("card-panel", button("Close"));
    const labels = drawer("side-panel labels-panel", button("Close"));
    raiseDrawer(card.panel);
    expect(Array.from(document.body.children).slice(-4)).toEqual([labels.backdrop, labels.panel, card.backdrop, card.panel]);
    expect(inert(labels.panel)).toBe(true);
    expect(inert(card.panel)).toBe(false);
    click(card.backdrop, 1); // the raised drawer is the one its backdrop closes
    expect(card.onClose).toHaveBeenCalledTimes(1);
    expect(labels.onClose).not.toHaveBeenCalled();

    raiseDrawer(h("aside", { class: "card-panel" })); // not an open drawer: nothing happens
    expect(document.body.lastElementChild).toBe(labels.panel);
  });
});

describe("Tab stays in the top drawer", () => {
  it("goes from the last stop to the first, and with Shift from the first to the last", () => {
    page();
    const a = button("Close");
    const b = h("input", { type: "text" });
    const c = button("Save");
    drawer("card-panel", a, b, c);

    c.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(a);

    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(c);
  });

  it("leaves a Tab between two stops of the drawer to the browser", () => {
    page();
    const a = button("Close");
    const b = h("input", { type: "text" });
    const c = button("Save");
    drawer("card-panel", a, b, c);
    a.focus();
    expect(tab()).toBe(false);
    b.focus();
    expect(tab()).toBe(false);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(b);
  });

  it("brings a focus that is outside the drawer back into it", () => {
    const { opener } = page();
    const a = button("Close");
    const c = button("Save");
    drawer("card-panel", a, c);
    opener.focus(); // jsdom lets an inert button take the focus; a browser leaves it on the body
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(a);
    opener.focus();
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(c);
  });

  it("skips what Tab cannot reach: disabled, hidden, tabindex -1, a link without href, an unchecked radio", () => {
    page();
    const first = button("Close");
    const real = button("Real last");
    const hiddenBox = h("div", { hidden: true }, button("Hidden"));
    const cssHidden = button("Hidden by CSS");
    cssHidden.checkVisibility = () => false; // jsdom has no layout: stand in for display: none
    const radios = h(
      "div",
      {},
      h("input", { type: "radio", name: "colour", value: "red" }),
      h("input", { type: "radio", name: "colour", value: "blue" }),
    );
    (radios.children[0] as HTMLInputElement).checked = true;
    drawer(
      "side-panel labels-panel",
      first,
      real,
      radios,
      button("Disabled", { disabled: true }),
      button("No tab stop", { tabindex: "-1" }),
      h("a", {}, "No link"),
      hiddenBox,
      cssHidden,
    );

    // The checked radio is the last stop: the unchecked one after it is not.
    const checked = radios.children[0] as HTMLInputElement;
    checked.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(checked);
  });

  it("a radio group with nothing checked is a stop, and so are a link and a tabindex 0 element", () => {
    page();
    const first = button("Close");
    const link = h("a", { href: "https://example.com/" }, "Docs");
    const custom = h("div", { tabindex: "0" }, "Custom");
    const radio = h("input", { type: "radio", name: "colour", value: "red" });
    drawer("side-panel labels-panel", first, link, custom, radio);
    radio.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(radio);
  });

  it("a drawer with no stop keeps the focus where it is", () => {
    const { opener } = page();
    drawer("card-panel", h("p", {}, "Nothing to press"));
    opener.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it("only the top drawer counts", () => {
    page();
    const lower = button("Open card");
    drawer("side-panel archived-panel", lower);
    const a = button("Close");
    const b = button("Archive");
    const card = drawer("card-panel", a, b);
    b.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(a); // not the lower drawer's button

    card.close();
    lower.focus();
    expect(tab()).toBe(true); // the one stop of Archived: Tab stays on it
    expect(document.activeElement).toBe(lower);
  });

  it("leaves Tab to a dialog or a menu that is open above the drawer", () => {
    page();
    drawer("card-panel", button("Close"), button("Delete card"));
    const confirm = button("Delete card");
    const dialog = h("div", { class: "dialog-backdrop" }, h("div", { class: "dialog" }, confirm));
    const item = button("Open");
    const menu = h("div", { class: "menu", role: "menu" }, item);
    document.body.append(dialog, menu);

    confirm.focus();
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(confirm);
    item.focus();
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(item);
  });

  it("does nothing once every drawer is closed, and ignores other keys", () => {
    const { opener } = page();
    const a = button("Close");
    const d = drawer("card-panel", a, button("Save"));
    a.focus();
    const other = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    a.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);

    d.close();
    opener.focus();
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});

describe("the focus after a drawer closed", () => {
  it("goes back to what had it in the drawer below, when the closing drawer's opener cannot take it", async () => {
    page();
    const row = button("Old banner copy");
    drawer("side-panel archived-panel", button("Close"), row);
    row.focus(); // the row that opens the card
    const card = drawer("card-panel", button("Close"));
    (card.panel.querySelector("button") as HTMLElement).focus();

    card.close(); // its own focus return (a header button, inert under Archived) does nothing
    await Promise.resolve();
    expect(document.activeElement).toBe(row);
  });

  it("finds the opener again by its focus key when the drawer below was rebuilt", async () => {
    page();
    const row = button("Old banner copy", { "data-focus-key": "archived:card:c1" });
    const archived = drawer("side-panel archived-panel", button("Close"), row);
    row.focus();
    const card = drawer("card-panel", button("Close"));
    (card.panel.querySelector("button") as HTMLElement).focus();

    // Another person's change rebuilt the Archived list while the card was open.
    const rebuilt = button("Old banner copy", { "data-focus-key": "archived:card:c1" });
    row.replaceWith(rebuilt);

    card.close();
    await Promise.resolve();
    expect(document.activeElement).toBe(rebuilt);
    archived.close();
  });

  it("falls to the first stop of the drawer below when the opener is gone", async () => {
    page();
    const close = button("Close");
    const row = button("Old banner copy");
    drawer("side-panel archived-panel", close, row);
    row.focus();
    const card = drawer("card-panel", button("Close"));
    (card.panel.querySelector("button") as HTMLElement).focus();
    row.remove(); // the card was restored: its row left the list

    card.close();
    await Promise.resolve();
    expect(document.activeElement).toBe(close);
  });

  it("does not move a focus that is already in the drawer below, or in a dialog above it", async () => {
    page();
    const close = button("Close");
    const row = button("Old banner copy");
    drawer("side-panel archived-panel", close, row);
    row.focus();
    const card = drawer("card-panel", button("Close"));
    card.close();
    close.focus(); // the closing drawer's own focus return found a place in the drawer below
    await Promise.resolve();
    expect(document.activeElement).toBe(close);

    // A dialog opened over the drawer keeps its focus too.
    const second = drawer("card-panel", button("Close"));
    const confirm = button("Delete");
    document.body.append(h("div", { class: "dialog-backdrop" }, confirm));
    second.close();
    confirm.focus();
    await Promise.resolve();
    expect(document.activeElement).toBe(confirm);
  });

  it("leaves the focus to the closing drawer when no drawer is left", async () => {
    const { opener } = page();
    opener.focus();
    const d = drawer("card-panel", button("Close"));
    d.close();
    opener.focus(); // what a drawer's own close does
    await Promise.resolve();
    expect(document.activeElement).toBe(opener);
  });
});

describe("a dialog goes with the drawer it was opened from (P2-FIX-32)", () => {
  it("closing the drawer cancels its question; a question asked from the page stays", async () => {
    page();
    const fromPage = confirmDialog({ title: "Page", message: "m", confirmLabel: "Yes" });
    const card = drawer("card-panel", button("Delete card"));
    const fromCard = confirmDialog({ title: "Delete card?", message: "m", confirmLabel: "Delete card", danger: true });
    expect(document.querySelectorAll(".dialog").length).toBe(2);
    card.close(); // someone else deleted the card, or the panel closed some other way
    await expect(fromCard).resolves.toBe(false);
    expect(document.querySelectorAll(".dialog").length).toBe(1);
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Page");
    closeAllDialogs();
    await expect(fromPage).resolves.toBe(false);
  });

  it("with two drawers open, only the dialog of the closing drawer goes", async () => {
    page();
    const archived = drawer("side-panel archived-panel", button("Delete"));
    const fromArchived = confirmDialog({ title: "Delete for good?", message: "m", confirmLabel: "Delete", danger: true });
    closeAllDialogs();
    await expect(fromArchived).resolves.toBe(false);
    const card = drawer("card-panel", button("Delete card"));
    const fromCard = confirmDialog({ title: "Delete card?", message: "m", confirmLabel: "Delete card", danger: true });
    archived.close(); // not the drawer the question was asked from
    expect(document.querySelectorAll(".dialog").length).toBe(1);
    card.close();
    await expect(fromCard).resolves.toBe(false);
    expect(document.querySelector(".dialog")).toBeNull();
  });
});
