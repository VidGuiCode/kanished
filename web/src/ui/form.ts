// What the forms with a submit button share: the start page, the join page and the page of the personal code.
import { h } from "./dom";
import type { Attrs, Child } from "./dom";

// say puts a text into a line that is hidden while it is empty.
export function say(el: HTMLElement, text: string): void {
  el.textContent = text;
  el.style.display = text === "" ? "none" : "";
}

// submitForm is a form that calls submit and never leaves the page.
export function submitForm(look: string, submit: () => Promise<void>, ...children: Child[]): HTMLFormElement {
  const form = h("form", { class: look, novalidate: true }, ...children);
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void submit();
  });
  return form;
}

// TextField is a labelled field with its error line, which the views put into their form.
export interface TextField {
  label: HTMLElement;
  input: HTMLInputElement;
  error: HTMLElement; // spoken when show writes it
  show(message: string): void; // "" takes the message away
}

// textField builds a text field. id is the id of the input.
export function textField(id: string, label: string, attrs: Attrs): TextField {
  const error = h("p", { class: "field-error", id: `${id}-error`, role: "alert" });
  const show = (message: string): void => say(error, message);
  show("");
  return { label: h("label", { for: id }, label), input: h("input", { id, type: "text", "aria-describedby": error.id, ...attrs }), error, show };
}
