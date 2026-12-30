// What a Copy button says (P2-FIX-54): "Copied" for two seconds after it worked, and, when the
// browser does not let the page copy (no HTTPS, or refused), how to copy the selected text by hand on
// the device at hand. Used by the Share and the owner-key dialog.
import { announce } from "./announce";
import { renderIcon } from "./icon";
import { mediaMatches } from "./media";

const COPIED_MS = 2000;
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

// copyText copies text and then runs copied, or byHand when the browser does not let the page copy. A text
// that is still on its way goes to the clipboard as a promise: Safari takes nothing from a page that comes
// with it a moment after the press.
export function copyText(text: string | Promise<string>, copied: () => void, byHand: () => void): void {
  if (typeof text !== "string") {
    const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
    void (async () => navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]))()
      .catch(async () => navigator.clipboard.writeText(await text))
      .then(copied, () => text.then(byHand));
  } else if (navigator.clipboard === undefined) byHand();
  else void navigator.clipboard.writeText(text).then(copied, byHand);
}

// copyHint is the line for a link or a code that is selected but not copied: a touch screen has no Ctrl
// key. The pointer decides, not the width: a narrow window on a desktop still has a keyboard.
export function copyHint(what: "link" | "code" = "link"): string {
  return mediaMatches("(pointer: coarse)") ? `The ${what} is selected. Touch and hold it, then choose Copy.` : "Press Ctrl+C to copy.";
}

// showCopied turns the button into a tick and "Copied" (done: another word) for two seconds, then back into
// label. A second copy meanwhile starts the two seconds again.
export function showCopied(button: HTMLElement, label: string, done = "Copied", access = ""): void {
  clearTimeout(timers.get(button));
  button.replaceChildren(renderIcon("check"), done);
  announce(access ? `${done} ${access}.` : `${done}.`);
  timers.set(
    button,
    setTimeout(() => {
      button.textContent = label;
    }, COPIED_MS),
  );
}
