// The panel that shows a new token once (P3-02, P3-19): the token with its Copy button, the setup
// blocks and "Done". A token of a room (views/tokens.ts) and the token of an AI app
// (views/ai-access.ts) use the same panel. It never stores the token; wipe() empties every place that
// held it, also in nodes that are out of the page already.
import { announce } from "../ui/announce";
import { h } from "../ui/dom";
import type { Snippet } from "./snippets";

const COPY_HINT = "Press Ctrl+C (or ⌘C) to copy.";

export interface TokenOnce {
  el: HTMLElement;
  focusTitle(): void;
  focusCopy(): void; // the Copy button of the token
  wipe(): void; // takes the panel and every copy of the token away
}

// Each panel gets its own ids.
let seq = 0;

// renderTokenOnce builds the panel. address, when given, is a second field above the token: where an
// AI app connects to. fold puts each block behind its title, the first one open.
export function renderTokenOnce(o: {
  token: string;
  address?: string;
  lead: string;
  snippets: Snippet[];
  fold?: boolean;
  foot?: string;
  level?: "h3" | "h4"; // of the title: h4 inside a part that has a title of its own
  onDone: () => void;
}): TokenOnce {
  let { token, snippets } = o;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const heading = h(o.level ?? "h3", { id: `token-once-${++seq}`, class: "token-once-title", tabindex: "-1" }, "Copy your token now");

  // copyButton copies text() and says so for two seconds. Without the clipboard (an old browser, a
  // refused permission) it selects the text in target and shows how to copy by hand.
  function copyButton(label: string, text: () => string, target: HTMLElement): { button: HTMLButtonElement; note: HTMLElement } {
    // The visible word is "Copy" on every button; label says what it copies.
    const button = h("button", { type: "button", class: "token-copy secondary-button compact-button", "aria-label": label }, "Copy");
    const note = h("span", { class: "token-copy-note" });
    const byHand = (): void => {
      if (target instanceof HTMLInputElement) {
        target.focus();
        target.select();
      } else {
        const selection = window.getSelection();
        if (selection !== null) {
          const range = document.createRange();
          range.selectNodeContents(target);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      note.textContent = COPY_HINT;
      announce(COPY_HINT);
    };
    button.addEventListener("click", () => {
      const value = text();
      if (value === "") return;
      if (navigator.clipboard === undefined) {
        byHand();
        return;
      }
      void navigator.clipboard.writeText(value).then(() => {
        if (closed) return;
        note.textContent = "";
        button.textContent = "Copied";
        announce("Copied.");
        const timer = setTimeout(() => {
          timers.delete(timer);
          button.textContent = "Copy";
        }, 2000);
        timers.add(timer);
      }, byHand);
    });
    return { button, note };
  }

  // valueField is a read-only field with its Copy button.
  function valueField(cls: string, name: string, copyLabel: string, value: () => string) {
    const field = h("input", { type: "text", id: `${heading.id}-${cls}`, readonly: true, class: cls, "aria-label": name, spellcheck: "false" });
    field.value = value();
    field.addEventListener("focus", () => field.select());
    const copy = copyButton(copyLabel, value, field);
    return { field, copy, line: h("div", { class: "token-once-field" }, field, copy.button) };
  }

  const main = valueField("token-value", o.address === undefined ? "API token" : "Token", "Copy the token", () => token);
  const panel = h(
    "section",
    { class: "token-once", "aria-labelledby": heading.id },
    heading,
    h("p", { class: "token-once-lead" }, o.lead),
  );
  if (o.address !== undefined) {
    const address = o.address;
    const place = valueField("token-address", "Address", "Copy the address", () => address);
    const pair = (label: string, f: typeof place): HTMLElement =>
      h("div", { class: "token-once-pair" }, h("label", { class: "field-label", for: f.field.id }, label), f.line, f.copy.note);
    panel.append(pair("Address", place), pair("Token", main));
  } else {
    panel.append(main.line, main.copy.note);
  }
  const pres: HTMLElement[] = [];
  snippets.forEach((snippet, i) => {
    const pre = h("pre", { class: "token-snippet-text", tabindex: "0" });
    fillSnippet(pre, snippet.text);
    pres.push(pre);
    const copy = copyButton(snippet.copyLabel ?? `Copy: ${snippet.title}`, () => snippets[i]?.text ?? "", pre);
    let steps: HTMLElement | null = null;
    if (snippet.steps?.length === 1) {
      steps = h("p", { class: "token-snippet-steps" }, ...withCode(snippet.steps[0] ?? "")); // one step needs no number
    } else if (snippet.steps !== undefined) {
      steps = h("ol", { class: "token-snippet-steps" });
      for (const step of snippet.steps) steps.append(h("li", {}, ...withCode(step)));
    }
    const note = snippet.note === undefined ? null : h("p", { class: "hint token-snippet-note" }, snippet.note);
    if (o.fold === true) {
      const block = h(
        "details",
        { class: "token-snippet fold", open: i === 0 },
        h("summary", { class: "token-snippet-title" }, snippet.title),
        h("div", { class: "fold-body" }, steps, note, pre, h("div", { class: "token-snippet-copy" }, copy.button, copy.note)),
      );
      panel.append(block);
      return;
    }
    panel.append(
      h(
        "div",
        { class: "token-snippet" },
        h("div", { class: "token-snippet-head" }, h("h4", { class: "token-snippet-title" }, snippet.title), copy.button),
        steps,
        pre,
        copy.note,
        note,
      ),
    );
  });
  if (o.foot !== undefined) panel.append(h("p", { class: "hint token-once-foot" }, o.foot));
  const done = h("button", { type: "button", class: "token-done" }, "Done — I copied it");
  done.addEventListener("click", () => o.onDone());
  panel.append(done);

  return {
    el: panel,
    focusTitle: () => heading.focus(),
    focusCopy: () => main.copy.button.focus(),
    wipe: () => {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      token = "";
      snippets = [];
      main.field.value = "";
      for (const pre of pres) pre.textContent = "";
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
    const span = h("span", { class: "token-snippet-line" }, i < lines.length - 1 ? `${line}\n` : line);
    const indent = line.length - line.trimStart().length;
    if (indent > 0) {
      span.classList.add("is-indented");
      span.style.setProperty("--indent", String(indent));
    }
    pre.append(span);
  });
}
