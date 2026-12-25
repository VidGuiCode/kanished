// The picker of a card section (assignees, labels): a button beside the section's heading that shows
// a list of checkboxes under it. Escape and a click outside the section close it and leave the card
// open.
import { listen } from "../../listen";
import { h } from "../../ui/dom";
import { focusKeySelector, nothingFocused } from "../../ui/focus-keep";
import { cardSection } from "./context";
import { onPanelClose, rerenderPanel } from "./panel-host";

export interface SectionPicker {
  isOpen(): boolean;
  // start begins a render of the section for a card; the picker does not go along to another card.
  start(cardId: string): void;
  // toggle builds the button. onOpen runs before the render that shows the picker.
  toggle(label: string, className: string, onOpen?: () => void): HTMLElement;
  // check builds one checkbox; onChange sends what the person chose.
  check(id: string, className: string, checked: boolean, onChange: (on: boolean) => void): HTMLInputElement;
  onKeyDown(ev: KeyboardEvent): void;
  // finish ends a render: the click outside is watched only while the picker is open.
  finish(): void;
}

// sectionPicker makes the picker of the section named name, once for the page: at most one card panel
// is open, so the state is kept here between its renders. parts selects what the open picker shows,
// first the control that takes the focus when it opens.
export function sectionPicker(name: string, parts: string, first: string): SectionPicker {
  let isOpen = false;
  let cardId = "";
  let stopWatch: (() => void) | null = null;
  const toggleInDom = (): HTMLElement | null =>
    cardSection(name)?.querySelector<HTMLElement>(focusKeySelector(`${name}:toggle`)) ?? null;

  const finish = (): void => {
    if (!isOpen) {
      stopWatch?.();
      stopWatch = null;
    } else if (stopWatch === null) {
      // Capture: the picker goes before the clicked control answers, so it still closes when that
      // control rebuilds the card. The click that opened the picker is past this phase already.
      stopWatch = listen(document, "click", onClick, true);
    }
  };
  // A click outside takes the picker out of the card and leaves the rest of the card as it is. A
  // rebuild here would replace the control under the click, and a tick or a press on it would be
  // lost (P2-FIX-53). The focus stays where the click put it; it goes to the toggle only when nothing
  // has it.
  const onClick = (ev: Event): void => {
    const target = ev.target;
    const section = cardSection(name);
    if (!(target instanceof Element) || section === null || section.contains(target)) return;
    // A layer above the card (the Labels panel, a question, a toast) leaves the picker open.
    if (target.closest(".side-panel, .drawer-backdrop, .dialog-backdrop, .toast") !== null) return;
    isOpen = false;
    for (const el of section.querySelectorAll(parts)) el.remove();
    const toggle = toggleInDom();
    toggle?.setAttribute("aria-expanded", "false");
    if (nothingFocused()) toggle?.focus({ preventScroll: true });
    finish();
  };
  // Closing the panel discards the picker and its click listener.
  onPanelClose(() => {
    isOpen = false;
    cardId = "";
    finish();
  });
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape") return;
    ev.preventDefault(); // the panel must not close too (card-panel respects defaultPrevented)
    isOpen = false;
    rerenderPanel();
    toggleInDom()?.focus();
  };

  return {
    isOpen: () => isOpen,
    start: (id) => {
      if (cardId !== id) isOpen = false;
      cardId = id;
    },
    toggle: (label, className, onOpen) => {
      const click = (): void => {
        isOpen = !isOpen;
        if (isOpen) onOpen?.();
        rerenderPanel();
        (isOpen ? cardSection(name)?.querySelector<HTMLElement>(first) : toggleInDom())?.focus();
        // All of it, above the bar at the lower edge of the card, not only the control with the focus.
        if (isOpen) cardSection(name)?.querySelector(parts)?.scrollIntoView?.({ block: "nearest" });
      };
      const attrs = { class: className, "aria-expanded": String(isOpen), "data-focus-key": `${name}:toggle`, on: { click } };
      return h("button", attrs, label);
    },
    check: (id, className, checked, onChange) => {
      const box = h("input", { type: "checkbox", class: className, "data-focus-key": `${name}:check:${id}` });
      box.checked = checked;
      box.addEventListener("change", () => onChange(box.checked));
      box.addEventListener("keydown", onKeyDown);
      return box;
    },
    onKeyDown,
    finish,
  };
}
