// What the start page and the page of the personal code both say when the list of the boards is not up to date.
import { messageFor } from "../api/messages";
import { shownCode, syncMyBoards } from "../device/my-boards";
import { announce, announceAlert } from "../ui/announce";
import { h, textButton } from "../ui/dom";
import { codeGroups } from "./code-field";

export const CODE_SAVING = "Your code is being saved…";
// In its place when the last try failed: then nothing is on its way, and the answer can have got lost.
export const NOT_READY = "Your code is not ready yet.";
// With one of these the page is older than the server or what this browser stored: only a new page helps.
export const RELOAD: readonly string[] = ["list_newer", "outdated_client"];
const OFFLINE = ["network", "timeout"];
// The problems that have a sentence of their own.
const NAMED = [...RELOAD, "list_full", "ai_full", "rate_limited", "code_busy", "ai_busy", "code_storage", "browser_storage", "storage_full", "storage_unavailable"];

// listGone says that the list has ended.
export const listGone = (): string => `${messageFor("code_ended")} Your boards are still in this browser.`;

// unsavedCode shows, when a list has ended, the code that the person had not saved: what forgets it is beside it,
// and this browser has the only copy. Nothing without one.
export function unsavedCode(): HTMLElement[] {
  const code = shownCode();
  return code === null
    ? []
    : [
        h("p", {}, "You had not saved this code. Keep it, in case the server has your list again later:"),
        h("p", { class: "code-box", translate: "no" }, ...codeGroups(code)),
      ];
}

// codeNotice is a box that says what is wrong, with what belongs to it and the way on.
export function codeNotice(text: string, ...more: HTMLElement[]): HTMLElement {
  return h("div", "code-notice", h("p", {}, text), ...more);
}

export function reloadButton(): HTMLButtonElement {
  return textButton("Reload", "secondary-button", () => location.reload());
}

// renderCodeProblem says why the list was not brought up to date (codeState().problem) and offers the way on. A
// page that watches the state draws itself again without the box when that worked.
export function renderCodeProblem({ code, message }: { code: string; message: string }): HTMLElement {
  if (RELOAD.includes(code)) return codeNotice(message, reloadButton());
  const text = OFFLINE.includes(code) ? "The server cannot be reached. Your boards are still in this browser." : NAMED.includes(code) ? message : "Your list could not be updated.";
  return codeNotice(text, tryAgain());
}

// renderCodeSaving is the box of a first code that the server has not confirmed yet.
export function renderCodeSaving(problem: { message: string } | null): HTMLElement {
  return codeNotice(problem === null ? CODE_SAVING : `${NOT_READY} ${problem.message}`, tryAgain());
}

// tryButton is “Try again”. busy: it runs already. Then it does nothing but keeps the focus, which a disabled
// button loses.
export function tryButton(click: () => void, busy = false): HTMLButtonElement {
  const el = textButton("", "secondary-button", () => (el.getAttribute("aria-disabled") === "true" ? undefined : click()), "code:problem");
  setBusy(el, busy);
  return el;
}

function setBusy(el: HTMLButtonElement, on: boolean): void {
  el.setAttribute("aria-disabled", String(on));
  el.textContent = on ? "Trying…" : "Try again";
}

function tryAgain(): HTMLButtonElement {
  const again = tryButton(() => {
    setBusy(again, true);
    announce("Trying…");
    void syncMyBoards().then((r) => {
      setBusy(again, false);
      if (!r.ok && again.isConnected) announceAlert(r.message);
    });
  });
  return again;
}
