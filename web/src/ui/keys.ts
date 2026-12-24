// The two keys of a form that every view answers the same way.

// onEnter runs submit when Enter is pressed in field.
export function onEnter(field: HTMLElement, submit: () => void): void {
  field.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    submit();
  });
}

// onEscape runs leave when Escape is pressed anywhere in el, unless something in it took the key. The
// key is taken with it, so what is around el (the card, the page) stays open.
export function onEscape(el: HTMLElement, leave: () => void): void {
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    ev.preventDefault();
    leave();
  });
}
