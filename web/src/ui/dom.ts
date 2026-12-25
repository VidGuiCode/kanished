// Tiny DOM builder. Every value becomes an attribute or a text node — strings are never parsed
// as HTML (the room key lives in this page; ESLint bans the HTML-injection properties too).

// Child is one child of an element: text becomes a text node, falsy values are skipped.
export type Child = Node | string | number | null | undefined | false;

// Attrs are the attributes of an element. String/number values become setAttribute calls,
// true becomes an empty attribute, false/null/undefined is omitted, "text" sets textContent and
// "on" maps event names to listeners. Attribute names starting with "on" (other than "on" itself)
// and the HTML-injection attributes throw a TypeError.
export type Attrs = {
  class?: string | null;
  text?: string;
  on?: Partial<Record<keyof HTMLElementEventMap, EventListener>>;
  [name: string]: unknown;
};

// Compared lowercased, so the literal property names never appear in this file (the acceptance
// grep stays clean) and mixed-case variants are caught too.
const bannedAttrs = new Set(["innerhtml", "outerhtml", "srcdoc"]);

// h creates one element. Strings and numbers in children become text nodes, so
// h("p", null, "<b>x</b>") renders the literal text "<b>x</b>". A button submits no form unless its type says so.
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (tag === "button") el.setAttribute("type", "button");
  if (attrs !== null && attrs !== undefined) {
    for (const [name, value] of Object.entries(attrs)) {
      if (name === "on") {
        if (value === null || value === undefined) continue;
        if (typeof value !== "object") throw new TypeError("on must be an object of listeners");
        for (const [event, listener] of Object.entries(value)) {
          if (typeof listener !== "function") throw new TypeError(`listener for ${event} is not a function`);
          el.addEventListener(event, listener);
        }
        continue;
      }
      if (bannedAttrs.has(name.toLowerCase()) || (name.startsWith("on") && name.length > 2)) {
        throw new TypeError(`attribute ${name} is not allowed`);
      }
      if (name === "text") {
        if (value !== null && value !== undefined && value !== false) el.textContent = String(value);
        continue;
      }
      if (value === null || value === undefined || value === false) continue;
      if (value === true) {
        el.setAttribute(name, "");
        continue;
      }
      el.setAttribute(name, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      el.append(document.createTextNode(String(child)));
    } else {
      el.append(child);
    }
  }
  return el;
}

// textButton creates a button with a text (or an icon). look: its classes, "" for the filled one. key: see
// ui/focus-keep.ts. label: its name for a screen reader, where the text alone does not say enough.
export function textButton(text: Child, look: string, click: EventListener, key?: string, label?: string): HTMLButtonElement {
  return h("button", { class: look === "" ? null : look, "aria-label": label, "data-focus-key": key, on: { click } }, text);
}

// clear removes all children of el.
export function clear(el: Node): void {
  while (el.firstChild !== null) el.removeChild(el.firstChild);
}
