// The panel that shows a new token once (P3-02, P3-19): the token with its Copy button, the setup
// blocks and "Done". A token of a room (views/tokens.ts) and the token of an AI app
// (views/ai-access.ts) use the same panel. It never stores the token; wipe() empties every place that
// held it, also in nodes that are out of the page already.
import { announce } from "../ui/announce";
import { copyText, showCopied } from "../ui/copy";
import { h, textButton } from "../ui/dom";
import type { Child } from "../ui/dom";
import type { Snippet } from "./snippets";

const COPY_HINT = "Press Ctrl+C (or ⌘C) to copy.";

export interface TokenOnce {
  el: HTMLElement;
  focusTitle(): void;
  focusCopy(): void; // the Copy button of the token
  wipe(): void; // takes the panel and every copy of the token away
}

// copyButton copies text() and says so for two seconds. Without the clipboard (an old browser, a
// refused permission) it selects the text in target and shows how to copy by hand.
function copyButton(label: string, text: () => string, target: HTMLElement): { button: HTMLButtonElement; note: HTMLElement } {
  // The visible word is "Copy" on every button; label says what it copies.
  const button = textButton("Copy", "token-copy secondary-button compact-button", () => {
    const value = text();
    if (value === "") return;
    const copied = (): void => {
      if (!button.isConnected) return;
      note.textContent = "";
      showCopied(button, "Copy");
    };
    copyText(value, copied, byHand);
  }, undefined, label);
  const note = h("span", "token-copy-note");
  const byHand = (): void => {
    if (target instanceof HTMLInputElement) {
      target.focus();
      target.select();
    } else {
      getSelection()?.selectAllChildren(target);
    }
    note.textContent = COPY_HINT;
    announce(COPY_HINT);
  };
  return { button, note };
}

// fold is a line that opens what stands behind it.
export function fold(title: string, open: boolean, ...body: Child[]): HTMLElement {
  return h("details", { class: "token-snippet fold", open }, h("summary", "token-snippet-title", title), h("div", "fold-body", ...body));
}

// snippetParts builds what a setup block has under its title. wipe empties every place that held its text.
export function snippetParts({ title, steps = [], text, copyLabel }: Snippet): { parts: Child[]; wipe(): void } {
  let value = text;
  const pre = h("pre", { class: "token-snippet-text", tabindex: "0" });
  fillSnippet(pre, text);
  const copy = copyButton(copyLabel ?? `Copy: ${title}`, () => value, pre);
  const list = steps.length === 1
    ? h("p", "token-snippet-steps", ...withCode(steps[0] ?? "")) // one step needs no number
    : steps.length > 0 && h("ol", "token-snippet-steps", ...steps.map((step) => h("li", {}, ...withCode(step))));
  return {
    parts: [list, pre, h("div", "token-snippet-copy", copy.button, copy.note)],
    wipe: () => {
      value = pre.textContent = "";
    },
  };
}

// Each panel gets its own ids.
let seq = 0;

// renderTokenOnce builds the panel. address, when given, is a second field above the token: where an
// AI app connects to. Each setup block is behind its title, the first one open.
export function renderTokenOnce(o: {
  token: string;
  address?: string;
  lead: string;
  snippets: Snippet[];
  level?: "h3" | "h4"; // of the title: h4 inside a part that has a title of its own
  onDone: () => void;
}): TokenOnce {
  let { token } = o;
  const heading = h(o.level ?? "h3", { id: `token-once-${++seq}`, class: "token-once-title", tabindex: "-1" }, "Copy your token now");

  // valueField is a read-only field with its Copy button.
  function valueField(cls: string, name: string, copyLabel: string, value: () => string) {
    const field = h("input", { type: "text", id: `${heading.id}-${cls}`, readonly: true, class: cls, "aria-label": name, spellcheck: "false" });
    field.value = value();
    field.addEventListener("focus", () => field.select());
    const copy = copyButton(copyLabel, value, field);
    return { field, copy, line: h("div", "token-once-field", field, copy.button) };
  }

  const main = valueField("token-value", o.address === undefined ? "API token" : "Token", "Copy the token", () => token);
  const panel = h(
    "section",
    { class: "token-once", "aria-labelledby": heading.id },
    heading,
    h("p", "token-once-lead", o.lead),
  );
  if (o.address !== undefined) {
    const address = o.address;
    const place = valueField("token-address", "Address", "Copy the address", () => address);
    const pair = (label: string, f: typeof place): HTMLElement =>
      h("div", "token-once-pair", h("label", { class: "field-label", for: f.field.id }, label), f.line, f.copy.note);
    panel.append(pair("Address", place), pair("Token", main));
  } else {
    panel.append(main.line, main.copy.note);
  }
  const blocks = o.snippets.map(snippetParts);
  o.snippets.forEach(({ title }, i) => panel.append(fold(title, i === 0, ...(blocks[i]?.parts ?? []))));
  const done = textButton("Done — I copied it", "token-done", () => {
    o.onDone();
    announce("The token is hidden. It is not shown again.");
  });
  panel.append(done);

  return {
    el: panel,
    focusTitle: () => heading.focus(),
    focusCopy: () => {
      panel.closest("details")?.setAttribute("open", "");
      main.copy.button.focus();
    },
    wipe: () => {
      token = "";
      main.field.value = "";
      for (const block of blocks) block.wipe();
      panel.remove();
    },
  };
}

// withCode shows the parts of a text between backticks as code.
function withCode(text: string): (string | HTMLElement)[] {
  return text.split("`").map((part, i) => (i % 2 === 1 ? h("code", {}, part) : part));
}

// fillSnippet writes a setup text into its box, one element per line. A line that starts with
// spaces (the JSON blocks) carries their number, so a part that wraps keeps the indent instead of
// starting at the left edge (app.css, .token-snippet-line). The text of the box stays the text of
// the snippet, line breaks and spaces included, for a copy by hand.
function fillSnippet(pre: HTMLElement, text: string): void {
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const span = h("span", "token-snippet-line", i < lines.length - 1 ? `${line}\n` : line);
    const indent = line.length - line.trimStart().length;
    if (indent > 0) {
      span.classList.add("is-indented");
      span.style.setProperty("--indent", String(indent));
    }
    pre.append(span);
  });
}
