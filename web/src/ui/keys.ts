// The two keys of a form that every view answers the same way.

// onEnter runs submit when Enter is pressed in field. when: which Enter counts, in a text box of several lines.
export function onEnter(field: HTMLElement, submit: () => void, when?: (ev: KeyboardEvent) => boolean): void {
  field.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || when?.(ev) === false) return;
    ev.preventDefault();
    submit();
  });
}

// The two rules of a text box: Shift+Enter makes a new line and Enter submits, or Enter makes a new line and
// Ctrl+Enter or Cmd+Enter submits.
export const withoutShift = (ev: KeyboardEvent): boolean => !ev.shiftKey;
export const withCtrl = (ev: KeyboardEvent): boolean => ev.ctrlKey || ev.metaKey;

// onEscape runs leave when Escape is pressed anywhere in el, unless something in it took the key. The
// key is taken with it, so what is around el (the card, the page) stays open. when: whether it counts now.
export function onEscape(el: HTMLElement, leave: () => void, when?: () => boolean): void {
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.defaultPrevented || when?.() === false) return;
    ev.preventDefault();
    leave();
  });
}
