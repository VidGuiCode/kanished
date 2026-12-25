// Small accessible popover menu: role="menu" under the anchor button, arrow-key navigation,
// Escape / click-outside closes and refocuses the anchor. Only one menu at a time. An item can
// carry an icon, a short text at its right end (a count, a state) and a second small action; a
// menu can have a name, a head line and, on a phone, the form of a sheet at the bottom of the
// screen (P2-FIX-39).
import { h } from "./dom";
import { focusKeySelector, focusOr, refocus } from "./focus-keep";
import { renderDot, renderIcon } from "./icon";
import type { IconName } from "./icon";
import { leave } from "./motion";
import { enableSheetDrag } from "./sheet-drag";
import { onLayoutChange } from "./media";
import { dialogOpen, topPanel } from "./panels";

export type MenuItem = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  hint?: string;
  checked?: boolean; // present → role="menuitemcheckbox" with aria-checked (P2-12)
  radio?: boolean; // with checked: one of a set, role="menuitemradio"
  icon?: IconName;
  meta?: string; // a short text at the right end of the row: a count or a state
  dot?: "live" | "ember"; // a dot before the meta: teal for "online", ember for "this needs you"
  separator?: boolean; // a dividing line before this item
  current?: boolean; // the page this item opens is the one on screen
  className?: string; // a class of its own, for the stylesheet and the tests
  // A second, small action at the end of the row ("Not now" next to "Save owner key"). It is a
  // menu item of its own for the keyboard and a screen reader.
  side?: { label: string; onSelect: () => void; className?: string };
};

export type MenuOptions = {
  label?: string; // the menu's accessible name
  head?: HTMLElement; // a line above the items that is no item
  className?: string;
  align?: "start" | "end"; // which edge of the anchor the menu lines up with; default "start"
  sheet?: boolean; // a sheet at the bottom of the screen with a dimmed page behind it
  // What takes the focus when the anchor cannot: the layout changed and hides it (P2-FIX-53).
  fallbackFocus?: () => HTMLElement;
};

// moreButton is the button "⋯" that opens a menu of actions. label is its name for a screen reader, key: see
// ui/focus-keep.ts.
export function moreButton(look: string, label: string | undefined, key: string): HTMLButtonElement {
  return h("button", { class: `${look} icon-button`, "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": label, "data-focus-key": key }, "⋯");
}

// menuHead is the head line of a menu that is only a name.
export function menuHead(name: string): HTMLElement {
  return h("div", { class: "menu-head" }, h("strong", { class: "menu-head-name" }, name));
}

let current: {
  menu: HTMLElement;
  scrim: HTMLElement | null;
  anchor: HTMLElement;
  onDocDown: (ev: Event) => void;
  onKeyDown: (ev: KeyboardEvent) => void;
  stopLayout: () => void;
  fallbackFocus: (() => HTMLElement) | undefined;
  owner: HTMLElement | null; // the drawer the menu was opened from, or null on the plain page
} | null = null;

function closeCurrent(): void {
  const c = current;
  if (c === null) return;
  current = null;
  c.anchor.setAttribute("aria-expanded", "false");
  const key = c.anchor.getAttribute("data-focus-key");
  if (key !== null && !c.anchor.isConnected) {
    document.querySelector(focusKeySelector(key))?.setAttribute("aria-expanded", "false");
  }
  // A sheet goes down the way it came (P2-FIX-50); a small menu is just gone.
  if (c.scrim !== null) {
    leave(c.scrim, "fade");
    leave(c.menu, "down");
  } else c.menu.remove();
  document.removeEventListener("pointerdown", c.onDocDown, true);
  document.removeEventListener("keydown", c.onKeyDown, true);
  c.stopLayout();
  // The anchor may have been rebuilt while the menu was open: fall back to its focus key
  // (P2-FIX-04b).
  if (c.fallbackFocus !== undefined) focusOr(c.anchor, c.fallbackFocus);
  else refocus(c.anchor, key);
}

// closeMenuOf closes the menu that was opened from panel. A drawer calls it when it closes, so a
// menu never stands alone over the board after its card is gone (P2-FIX-50).
export function closeMenuOf(panel: HTMLElement): void {
  if (current?.owner === panel) closeCurrent();
}

// isMenuOpenFor reports whether the open menu belongs to the control with this focus key: a view
// that builds the control again gives it its aria-expanded.
export function isMenuOpenFor(focusKey: string): boolean {
  return current?.anchor.getAttribute("data-focus-key") === focusKey;
}

// closeMenu closes the open menu, if any (a view that is replaced calls it, P2-FIX-05).
export function closeMenu(): void {
  closeCurrent();
}

// placeMenu puts a menu that is in the page under its anchor and inside the window. An anchor low in
// the window (the last items of a checklist, P2-FIX-40) has no room under it: the menu then opens
// above it. Where it fits neither way it moves up as far as it must, and a menu that is higher than
// the window scrolls (a turned phone, very large text; P2-FIX-50).
export function placeMenu(menu: HTMLElement, anchor: HTMLElement, align: MenuOptions["align"] = "start"): void {
  menu.style.maxHeight = `${window.innerHeight - 16}px`;
  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const gap = align === "end" ? 8 : 4;
  const wanted = align === "end" ? rect.right - mw : rect.left;
  const left = Math.max(8, Math.min(wanted, window.innerWidth - mw - 8));
  const below = rect.bottom + gap;
  const above = rect.top - gap - mh;
  const lowest = window.innerHeight - mh - 8;
  const top = below <= lowest ? below : above >= 8 ? above : Math.max(8, lowest);
  menu.style.left = `${left + window.scrollX}px`;
  menu.style.top = `${top + window.scrollY}px`;
}

// moveInMenu answers the arrow keys, Home and End in an open menu: the focus moves to another of its
// buttons that can be pressed.
export function moveInMenu(ev: KeyboardEvent, buttons: HTMLButtonElement[]): void {
  const list = buttons.filter((b) => !b.disabled);
  const at = list.indexOf(document.activeElement as HTMLButtonElement);
  const last = list.length - 1;
  const targets: Record<string, number | undefined> = {
    ArrowDown: at < last ? at + 1 : 0,
    ArrowUp: at > 0 ? at - 1 : last,
    Home: 0,
    End: last,
  };
  const to = targets[ev.key];
  if (to === undefined) return;
  ev.preventDefault();
  list[to]?.focus();
}

// openMenu opens a menu under anchor. The anchor must have aria-haspopup="menu".
export function openMenu(anchor: HTMLElement, items: MenuItem[], o: MenuOptions = {}): void {
  closeCurrent();
  anchor.setAttribute("aria-expanded", "true");
  const classes = ["menu"];
  if (o.sheet === true) classes.push("menu-sheet");
  if (o.className !== undefined) classes.push(o.className);
  const menu = h("div", { class: classes.join(" "), role: "menu" });
  if (o.label !== undefined) menu.setAttribute("aria-label", o.label);
  // The grip says "this came up from the bottom", and a finger pulls the sheet down by it.
  if (o.sheet === true) menu.append(h("div", { class: "menu-grip", "aria-hidden": "true" }));
  if (o.head !== undefined) menu.append(o.head);
  const buttons: HTMLButtonElement[] = [];
  const select = (b: HTMLButtonElement, onSelect: () => void): void => {
    b.addEventListener("click", () => {
      closeCurrent();
      onSelect();
    });
    buttons.push(b);
  };
  for (const item of items) {
    if (item.separator === true) menu.append(h("div", { class: "menu-separator", role: "separator" }));
    const role = item.checked === undefined ? "menuitem" : item.radio === true ? "menuitemradio" : "menuitemcheckbox";
    const cls = ["menu-item"];
    if (item.danger === true) cls.push("danger");
    if (item.className !== undefined) cls.push(item.className);
    // The words of an item stand in one block, so a row with an icon or a meta text keeps the
    // label and its hint together between them.
    const words = h(
      "span",
      { class: "menu-words" },
      h("span", { class: "menu-label" }, item.label),
      item.hint !== undefined ? h("span", { class: "menu-hint" }, item.hint) : null,
    );
    const b = h("button", { role, class: cls.join(" "), disabled: item.disabled === true });
    if (item.icon !== undefined) {
      const icon = renderIcon(item.icon);
      icon.classList.add("menu-icon");
      b.append(icon);
    }
    b.append(words);
    if (item.meta !== undefined) {
      b.append(
        h(
          "span",
          { class: "menu-meta" },
          item.dot !== undefined ? renderDot(item.dot) : null,
          item.meta,
        ),
      );
    }
    if (item.checked !== undefined) b.setAttribute("aria-checked", String(item.checked));
    if (item.current === true) b.setAttribute("aria-current", "page");
    select(b, item.onSelect);
    if (item.side === undefined) {
      menu.append(b);
      continue;
    }
    const side = h(
      "button",
      { role: "menuitem", class: `menu-side ${item.side.className ?? ""}`.trim() },
      item.side.label,
    );
    select(side, item.side.onSelect);
    menu.append(h("div", { class: "menu-row", role: "none" }, b, side));
  }
  // A sheet dims the page behind it, and the dim takes every press that misses the sheet. It
  // closes on the click, not on the press: a finger's click arrives after the press, and with the
  // dim already gone it would land on the card or the button under it.
  let scrim: HTMLElement | null = null;
  if (o.sheet === true) {
    scrim = h("div", { class: "menu-scrim" });
    scrim.addEventListener("click", () => closeCurrent());
    // The strip with the grip and the head line pull the sheet down; a row is a button.
    enableSheetDrag(menu, { isHandle: (el) => el.closest(".menu-grip, .menu-head") !== null, close: () => closeCurrent() });
    document.body.append(scrim);
  }
  document.body.append(menu);
  if (o.sheet !== true) placeMenu(menu, anchor, o.align);

  const onKeyDown = (ke: KeyboardEvent) => {
    if (dialogOpen()) return; // a question that came up over the menu has the keys
    if (ke.key === "Escape") {
      ke.preventDefault();
      closeCurrent();
      return;
    }
    if (ke.key === "Tab") {
      closeCurrent(); // the focus moves on by itself, into the page behind (P2-REVIEW)
      return;
    }
    moveInMenu(ke, buttons);
  };
  const onDocDown = (ev: Event) => {
    const t = ev.target as Node | null;
    if (t !== null && (menu.contains(t) || anchor.contains(t) || t === scrim)) return;
    closeCurrent();
  };
  document.addEventListener("pointerdown", onDocDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  // The place and the form of a menu belong to the layout it was opened in: a turned phone or a
  // resized window closes it (P2-FIX-53).
  const stopLayout = onLayoutChange(closeCurrent);
  current = { menu, scrim, anchor, onDocDown, onKeyDown, stopLayout, fallbackFocus: o.fallbackFocus, owner: topPanel() };
  buttons.find((b) => !b.disabled)?.focus();
}
