// The field for a personal code (FR-CODE-03). A person types 28 characters from another screen, so the field helps
// while they type and never changes their text: a line under it shows the code as it is read (code-text.ts), and a
// counter how far they are, and at the end whether the code has a typing mistake (its check bits, crypto/code.ts;
// nothing is sent). The code stays in this field: it is in no name, address or log.
import { announce } from "../ui/announce";
import { h } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import type { FieldError } from "../ui/field-error";
import { isPersonalCode, LENGTH, readLoose, readTyped } from "./code-text";
import type { Typed } from "./code-text";

const GROUP = 4;

// codeGroups writes a code in groups of 4, "7K3M-9QTX-…", and lets a line break only between them.
export function codeGroups(code: string): HTMLElement[] {
  const groups = code.replaceAll("-", "").match(/.{1,4}/gu) ?? [];
  return groups.flatMap((group, i) =>
    i === groups.length - 1 ? [h("span", {}, group)] : [h("span", {}, `${group}-`), h("wbr", {})],
  );
}

export interface CodeField {
  el: HTMLElement;
  input: HTMLInputElement;
  read(): Typed;
  error: FieldError;
}

let fieldSeq = 0;

// renderCodeField builds the label, the field, the code as it is read, the counter and the error line. It
// sends nothing and checks nothing by itself: the form asks read() when the person goes on.
export function renderCodeField(): CodeField {
  const id = `code-field-${++fieldSeq}`;
  // It starts as a password field, so that a browser knows it as one and a password manager can fill the saved
  // code, and shows its text before it is on the page: the person compares it with another screen.
  const input = h("input", {
    type: "password",
    id,
    class: "code-input",
    "data-focus-key": "code:input",
    autocomplete: "current-password",
    autocapitalize: "characters",
    autocorrect: "off",
    spellcheck: "false",
    enterkeyhint: "go",
    "aria-describedby": `${id}-hint ${id}-count ${id}-error`,
  });
  input.type = "text";
  // In the place of the code until something is typed, so that nothing moves then.
  const hint = h("p", { id: `${id}-hint`, class: "code-preview code-hint" }, "Capitals, spaces and dashes do not matter.");
  const preview = h("p", { class: "code-preview", "aria-hidden": "true", translate: "no" });
  const count = h("p", { id: `${id}-count`, class: "hint code-count" });
  // judges: at the end the check bits have their say. Not beside an error: that says already what is wrong.
  const paint = (judges = true): void => {
    const { chars, bad } = readLoose(input.value);
    hint.hidden = chars !== "";
    preview.hidden = chars === "";
    preview.replaceChildren(...codeGroups([...chars].slice(0, LENGTH + GROUP).join("")));
    const n = [...chars].length;
    const far = `${n} of ${LENGTH} characters`;
    count.textContent = bad === undefined ? far : "";
    count.className = "hint code-count";
    if (judges && n === LENGTH) void verdict(input.value, far);
  };
  const verdict = async (text: string, far: string): Promise<void> => {
    const isRight = await isPersonalCode(text);
    if (input.value !== text || input.hasAttribute("aria-invalid")) return;
    count.textContent = `${far}. ${isRight ? "It looks right." : "At least one is wrong."}`;
    count.classList.add(isRight ? "is-right" : "is-wrong");
    announce(count.textContent);
  };
  const line = fieldError({ message: "" }, input);
  line.el.id = `${id}-error`;
  const mark = (invalid: boolean): void => void (invalid ? input.setAttribute("aria-invalid", "true") : input.removeAttribute("aria-invalid"));
  const error: FieldError = {
    el: line.el,
    show: (message) => {
      line.show(message);
      mark(true);
      paint(false);
    },
    clear: () => {
      line.clear();
      mark(false);
    },
  };
  input.addEventListener("input", () => {
    mark(false);
    paint();
  });
  paint();
  const el = h("div", { class: "code-field" }, h("label", { class: "field-label", for: id }, "Personal code"), input, hint, preview, count, line.el);
  return { el, input, read: () => readTyped(input.value), error };
}
