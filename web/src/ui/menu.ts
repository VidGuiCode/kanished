// Small accessible popover menu: role="menu" under the anchor button, arrow-key navigation,
// Escape / click-outside closes and refocuses the anchor. Only one menu at a time. An item can
// carry an icon, a short text at its right end (a count, a state) and a second small action; a
// menu can have a name, a head line and, on a phone, the form of a sheet at the bottom of the
// screen (P2-FIX-39).
import { h } from "./dom";
import { focusOr, refocus } from "./focus-keep";
import { renderIcon } from "./icon";
import type { IconName } from "./icon";
import { onLayoutChange } from "./media";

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

let current: {
  menu: HTMLElement;
  scrim: HTMLElement | null;
  anchor: HTMLElement;
  onDocDown: (ev: Event) => void;
  onKeyDown: (ev: Event) => void;
  stopLayout: () => void;
  fallbackFocus: (() => HTMLElement) | undefined;
} | null = null;

function closeCurrent(): void {
  const c = current;
  if (c === null) return;
  current = null;
  c.anchor.setAttribute("aria-expanded", "false");
  c.menu.remove();
  c.scrim?.remove();
  document.removeEventListener("pointerdown", c.onDocDown, true);
  document.removeEventListener("keydown", c.onKeyDown, true);
  c.stopLayout();
  // The anchor may have been rebuilt while the menu was open: fall back to its focus key
  // (P2-FIX-04b).
  if (c.fallbackFocus !== undefined) focusOr(c.anchor, c.fallbackFocus);
  else refocus(c.anchor, c.anchor.getAttribute("data-focus-key"));
}

// closeMenu closes the open menu, if any (a view that is replaced calls it, P2-FIX-05).
export function closeMenu(): void {
  closeCurrent();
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
    const b = h("button", { type: "button", role, class: cls.join(" "), disabled: item.disabled === true });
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
          item.dot !== undefined ? h("span", { class: `dot-${item.dot}`, "aria-hidden": "true" }) : null,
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
      { type: "button", role: "menuitem", class: `menu-side ${item.side.className ?? ""}`.trim() },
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
    document.body.append(scrim);
  }
  document.body.append(menu);
  if (o.sheet !== true) {
    // Position under the anchor, kept inside the viewport. An anchor low in the window (the last
    // items of a checklist, P2-FIX-40) has no room under it: the menu then opens above it, when
    // it fits there.
    const rect = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const gap = o.align === "end" ? 8 : 4;
    const wanted = o.align === "end" ? rect.right - mw : rect.left;
    const left = Math.max(8, Math.min(wanted, window.innerWidth - mw - 8));
    const below = rect.bottom + gap;
    const above = rect.top - gap - mh;
    const top = below + mh > window.innerHeight - 8 && above >= 8 ? above : below;
    menu.style.left = `${left + window.scrollX}px`;
    menu.style.top = `${top + window.scrollY}px`;
  }

  const enabled = () => buttons.filter((b) => !b.disabled);
  const onKeyDown = (ev: Event) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === "Escape") {
      ke.preventDefault();
      closeCurrent();
      return;
    }
    if (ke.key === "Tab") {
      closeCurrent(); // the focus moves on by itself, into the page behind (P2-REVIEW)
      return;
    }
    const list = enabled();
    if (list.length === 0) return;
    const idx = list.indexOf(document.activeElement as HTMLButtonElement);
    if (ke.key === "ArrowDown") {
      ke.preventDefault();
      list[(idx + 1 + list.length) % list.length]?.focus();
    } else if (ke.key === "ArrowUp") {
      ke.preventDefault();
      list[(idx - 1 + list.length) % list.length]?.focus();
    } else if (ke.key === "Home") {
      ke.preventDefault();
      list[0]?.focus();
    } else if (ke.key === "End") {
      ke.preventDefault();
      list[list.length - 1]?.focus();
    }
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
  current = { menu, scrim, anchor, onDocDown, onKeyDown, stopLayout, fallbackFocus: o.fallbackFocus };
  enabled()[0]?.focus();
}
