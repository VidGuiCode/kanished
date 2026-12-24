// The page /my-boards of the personal code (FR-CODE): enter a code from another device, the two questions before
// anything changes here, and "Your personal code" with everything a person can do with it. The router takes the
// code of a link out of the address before it calls this page.
//
// The page shows one face at a time. The first face follows the state of the code (device/my-boards.ts), also
// when another tab changes it; a face that asks something stays until the person answered. What the person
// pressed belongs to the list that was on screen then (its id): when another code is in use by now, nothing
// changes and the page draws itself again. A code is only in the field, or in memory until the question is
// answered.
import { messageFor } from "../api/messages";
import { mayAllow } from "../device/ai";
import {
  codeState, copyBoards, deleteList, joinDeviceBoards, lookUpCode, sentCode, shownCode, stopCode, syncMyBoards, useCode, useNewCode, watchMyBoards,
} from "../device/my-boards";
import type { CodeResult, CodeState, FoundList, Left, NewCode } from "../device/my-boards";
import { compareNames, getRoom, listRooms } from "../device/rooms";
import { announce, announceAlert } from "../ui/announce";
import { renderBrandMark } from "../ui/brand";
import { askDialog, closeAllDialogs, confirmDialog } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { captureFocus, captureScroll, nothingFocused, restoreFocus } from "../ui/focus-keep";
import { hasTouchKeyboard } from "../ui/media";
import { renderHold } from "../ui/render-hold";
import { renderLoading } from "../ui/states";
import { closeToast, showToast } from "../ui/toast";
import { renderCodeField } from "./code-field";
import { CODE_SAVING, codeNotice, NOT_READY, RELOAD, reloadButton, renderCodeProblem, tryButton } from "./code-notice";
import { renderErrorPage } from "./error-page";
import { countWords } from "./online";
import { NEW_WORKS, NO_BOARDS, OLD_WORKS, onlyHereText, openNewCode, openSaveCode } from "./save-code";

// LINK_SEEN stands for the code of a link that went to the server with its code (router.ts).
export const LINK_SEEN = "#";

export interface MyBoardsOpts {
  navigate(path: string): void;
  // The code of the link that opened the page, "" when the link is broken, null without one. LINK_SEEN when the
  // code went to the server with the address.
  link: string | null;
}

type Failed = CodeResult & { ok: false };

const BLOCKED = ["code_storage", "list_newer"]; // this browser cannot keep a code now
const LASTING = ["code_changed", "code_off", "code_ended"]; // true as long as the state stays the same
const CHANGING = "Changing your code…";
const MANY_NAMES = 6; // more of them scroll
// Above the unsaved code of this browser, for a person who has just entered another one.
const OLD_CODE = "This browser uses this code now. Save it before you change to the other one.";

const button = (text: string, look: string, click: () => void): HTMLButtonElement => textButton(text, look, click, `code:${text}`);

// waiting returns the new code that the server has not confirmed, or null.
function waiting(): NewCode | null {
  const { id, changing } = codeState();
  return changing ? { id, old: shownCode() ?? "", code: sentCode() ?? "" } : null;
}

// Another tab can have made the refused code. Then the reader may take other codes for the "new" and the "old" one.
const LAST_REFUSED = "Your last new code does not work. “Show my code” shows the one that works.";

// cameOf says what came of a new code that is not waiting any more, on a page that still has “Show my code”.
const cameOf = (sent: NewCode | null): string =>
  shownCode() === sent?.code ? NEW_WORKS : codeState().refused !== null ? LAST_REFUSED : messageFor("code_changed"); // a third one

// whichWorks says it for a person who has left the list. used: the code that opened it at that moment. "" when nobody
// knows, when the list had ended, or when a third code came.
const whichWorks = (sent: NewCode | null, { used }: Left): string =>
  sent === null || used === undefined ? "" : used === sent.code ? NEW_WORKS : used === sent.old ? OLD_WORKS : "";

// askUnsent asks what to do with what is not in the list which this browser is about to leave: changes, and a new
// code that the server has not confirmed, which counts as one of them. A sync can end that while the question is
// open: then it says what came of it. When the code is not in use here any more, the question goes.
async function askUnsent(unsent: number): Promise<"again" | "anyway" | null> {
  const { id } = codeState();
  const box = h("div", { class: "save-code", role: "status" });
  let sent: NewCode | null = null; // the new code that is not confirmed
  // draw returns the title.
  const draw = (count: number): string => {
    const { changing } = codeState();
    sent = waiting() ?? sent;
    const n = count - (changing ? 1 : 0);
    const text = n === 1
      ? "1 change is not in your list yet. If you continue, it stays in this browser, but your other devices will not get it."
      : n > 0 ? `${n} changes are not in your list yet. If you continue, they stay in this browser, but your other devices will not get them.`
      : sent === null ? "Your changes are in your list now." : "";
    const code = changing ? "The server has not confirmed your new code yet. Keep both codes." : sent === null ? "" : cameOf(sent);
    if (text + code !== box.textContent) box.replaceChildren(...[text, code].filter(Boolean).map((part) => h("p", {}, part)));
    return n > 0 ? "Some changes are not saved in your list" : changing ? "Your new code is not confirmed" : "Go on now?";
  };
  const answer = askDialog<"again" | "anyway" | null>({
    title: draw(unsent),
    bodyClass: "save-code",
    content: [box],
    answers: [
      { label: "Cancel", look: "dialog-cancel", value: null },
      { label: "Continue anyway", look: "secondary-button", value: "anyway" },
      { label: "Try again", look: "dialog-confirm", value: "again" },
    ],
    start: 0,
  });
  const stop = watchMyBoards(() => {
    const s = codeState();
    if (s.state !== "on" || s.id !== id) return closeAllDialogs();
    box.closest(".dialog")?.querySelector("h2")?.replaceChildren(draw(s.waiting));
  });
  const given = await answer;
  stop();
  return given;
}

// leaving runs an operation that leaves the code in use, and asks when changes are not in its list. null: the
// person does not want to go on. sent is a new code of which the page still has to say whether it works: came says
// it, "" when there is nothing to say.
async function leaving(sent: NewCode | null, work: (o: { evenUnsent: boolean }) => Promise<CodeResult<Left> | null>): Promise<CodeResult<{ came: string }> | null> {
  for (let evenUnsent = false; ; ) {
    sent = waiting() ?? sent;
    const r = await work({ evenUnsent });
    if (r === null) return null;
    if (r.ok) return { ok: true, came: whichWorks(sent, r) };
    if (r.code !== "code_unsent") return r;
    const answer = await askUnsent(r.waiting ?? 0);
    if (answer === null) return null;
    evenUnsent = answer === "anyway";
  }
}

// isSaved reports whether the person has the code in use. When not, it is shown first. intro: see openSaveCode.
function isSaved(intro: string): Promise<boolean> {
  const { state, saved } = codeState();
  if (state !== "on" || saved) return Promise.resolve(true);
  return new Promise((resolve) => openSaveCode({ intro, onClosed: () => resolve(codeState().saved) }));
}

// A message that says which code works stays longer: after it nothing in this browser knows the two codes.
const longer = (came: string): { ms?: number } => (came === "" ? {} : { ms: 12_000 });
const listGone = (): string => `${messageFor("code_ended")} Your boards are still in this browser.`;
const boardName = (name: string): string => name || "Unnamed board";
const title = (text: string): HTMLElement => h("h2", { tabindex: "-1" }, text);

function nameList(names: string[]): HTMLElement {
  return h("ul", { class: "code-names", tabindex: names.length > MANY_NAMES ? "0" : null, "aria-label": "Names" }, ...names.map((n) => h("li", {}, n)));
}

interface Choice {
  name?: string; // what the button is about; with it the choice is a row of a list
  text: string;
  hint?: string;
  look?: string;
  pick(): void;
}

let choiceSeq = 0;

// choiceList shows buttons, each with a line that says what it does. A locked one does nothing but keeps the
// focus.
function choiceList(choices: Choice[], locked = false): { el: HTMLElement; lock(on: boolean): void } {
  let isLocked = false;
  const buttons: HTMLElement[] = [];
  const lock = (on: boolean): void => {
    isLocked = on;
    for (const b of buttons) b.setAttribute("aria-disabled", String(on));
  };
  const rows = choices.map(({ name, text, hint, look, pick }) => {
    const b = button(text, look ?? "secondary-button", () => (isLocked ? undefined : pick()));
    buttons.push(b);
    if (hint === undefined) return h("div", {}, b);
    const id = `code-choice-${++choiceSeq}`;
    b.setAttribute("aria-describedby", id);
    const line = h("p", { class: "hint", id }, hint);
    return name === undefined ? h("div", {}, b, line) : h("div", { class: "code-row" }, h("div", { class: "token-row-main" }, h("strong", { class: "token-row-name" }, name), line), b);
  });
  lock(locked);
  return { el: h("div", { class: choices[0]?.name === undefined ? "code-choices" : "code-rows" }, ...rows), lock };
}

// renderMyBoards renders the page into root.
export function renderMyBoards(root: HTMLElement, o: MyBoardsOpts): void {
  closeToast(); // what it says is about the page before
  const page = h("div", {});
  root.replaceChildren(page);
  let follows = true; // the face on screen follows the state
  let was: CodeState | null = null; // the state it shows
  let seen = ""; // all it shows
  let entry: { input: HTMLInputElement; around(): void } | null = null; // the field on screen
  let notice = ""; // why the last thing that was pressed did not work
  let passes = false; // a sync that works makes the notice old
  let news = ""; // which code works, after the page said that it does not know
  let sent = waiting(); // the new code that the page said that about
  let doing = ""; // what is under way

  const isHere = (): boolean => page.isConnected;
  const toStart = (): void => o.navigate("/");
  const head = (text: string): HTMLElement => h("div", { class: "tokens-head code-head" }, title(text), button("Back to start", "secondary-button", toStart));

  function show(...parts: (HTMLElement | null)[]): void {
    entry = null;
    const brand = h("div", { class: "problem-brand" }, renderBrandMark(20), h("h1", {}, "Kanished"));
    page.replaceChildren(brand, h("section", { class: "my-boards" }, ...parts));
  }
  const focusTitle = (): void => page.querySelector<HTMLElement>("h2")?.focus();
  // reveal brings a line into view that a phone may not show: what is under way, or why it did not work.
  const reveal = (el: Element | null): void => el?.scrollIntoView?.({ block: "nearest" });
  const look = (): string => JSON.stringify([codeState(), sentCode(), notice, news]);

  // ---- The face that follows the state -----------------------------------------------------------

  const hold = renderHold(page, () => follow(), { press: true });
  const stop = watchMyBoards(() => follow());
  function follow(): void {
    if (!isHere()) {
      stop();
      hold.destroy();
      return;
    }
    const { state, id, problem, changing, refused } = codeState();
    const before = news;
    const isOther = state !== was?.state || id !== was.id;
    if (isOther || (passes && problem === null)) notice = "";
    // The page promised to say which code works. A dialog that shows this code, or what the person just pressed,
    // says it itself.
    if (isOther || changing || refused !== null) news = "";
    else if (was?.changing === true && doing !== CHANGING && ![...document.querySelectorAll("[role=dialog] .code-box")].some((el) => el.textContent === shownCode())) {
      news = cameOf(sent);
    }
    if (news !== "" && news !== before) announce(news);
    if (!follows || look() === seen || hold.skip()) return;
    // Nobody pressed anything: the page stays where the person reads.
    const keepScroll = captureScroll(document.documentElement);
    // A text that is being typed stays: the code is asked about when the person sends it.
    if (entry !== null && entry.input.value !== "") redraw(entry.around);
    else home();
    keepScroll();
  }

  // redraw notes what a face shows and draws it. The focus stays on the same control, or goes to the heading.
  function redraw(draw: (s: CodeState) => void): void {
    const focus = captureFocus(page);
    was = codeState();
    sent = waiting();
    seen = look();
    draw(was);
    restoreFocus(page, focus);
    if (nothingFocused()) focusTitle();
  }

  // home draws the face for the state of the code.
  function home(): void {
    follows = true;
    redraw(face);
  }

  function face(s: CodeState): void {
    if (s.state === "on") yourCode(s);
    else if (s.state === "pending") {
      show(
        head("Your personal code"),
        h("p", { role: "status" }, s.problem === null || doing !== "" ? CODE_SAVING : NOT_READY),
        notice === "" ? null : codeNotice(notice),
        s.problem === null ? null : codeNotice(s.problem.message),
        h("div", { class: "code-actions" }, tryButton(() => void act(CODE_SAVING, syncMyBoards), doing !== ""), button("Enter another code", "secondary-button", () => enter(true))),
      );
    } else enter(false);
  }

  function fail(code: string, message: string): void {
    notice = message;
    passes = !LASTING.includes(code);
    home();
    reveal(page.querySelector(".code-notice"));
    announceAlert(message);
  }

  // act runs what a button of this face does. null: the page is gone.
  async function act<T>(what: string, work: () => Promise<CodeResult<T>>): Promise<CodeResult<T> | null> {
    notice = "";
    doing = what;
    home();
    reveal(page.querySelector("[role=status]"));
    const r = await work();
    doing = "";
    if (!isHere()) return null;
    if (follows) home();
    if (!r.ok && r.code !== "code_unsent") announceAlert(r.message);
    return r;
  }

  // ---- Your personal code ------------------------------------------------------------------------

  function yourCode(s: CodeState): void {
    const { id } = s;
    const busy = doing !== "";
    const refocus = (): void => {
      if (isHere() && nothingFocused()) focusTitle();
    };
    const showCode = button("Show my code", "", () => openSaveCode({ onClosed: refocus }));
    const notices = [notice, news].filter((text) => text !== "").map((text) => codeNotice(text));
    const made = waiting();
    if (made !== null) {
      const again = tryButton(() =>
        void act(CHANGING, () => useNewCode(made)).then((r) => {
          if (r?.ok === true) showToast({ text: NEW_WORKS });
          else if (r !== null && r.message !== codeState().problem?.message) fail(r.code, r.message);
        }), busy);
      const why = s.problem === null ? "" : ` ${s.problem.message}`;
      notices.push(codeNotice(`The server has not confirmed your new code yet. Keep both codes until this page shows which one works.${why}`, again));
    } else {
      if (s.problem !== null) notices.push(renderCodeProblem(s.problem));
      if (s.refused !== null) notices.push(codeNotice(`${LAST_REFUSED} ${s.refused}`));
    }
    const makeNew = (): void => {
      news = ""; // it is about the code before
      home();
      openNewCode({ onClosed: refocus });
    };
    const only = onlyHereText(s.onlyHere);
    const choices: Choice[] = [
      { name: "Another code", text: "Use another code", hint: "From another device. Your boards here stay.", pick: () => enter(true) },
      { name: "Your code here", text: "Stop using it here", hint: "Your boards here stay, and so does your list.", pick: () => void stopHere(id) },
      { name: "Your list", text: "Delete my list", hint: "No board is deleted. The code stops working.", look: "danger-button", pick: () => void deleteIt(id) },
    ];
    if (!s.changing) {
      choices.unshift({ name: "New code", text: "Make a new code", hint: "For when someone else knows your code. The old one stops working.", pick: makeNew });
    }
    if (only !== "") choices.unshift({ name: "Not added yet", text: "Add to my list", hint: only, pick: () => join(s, home) });
    show(
      head("Your personal code"),
      s.changing ? null : h("p", { class: "code-lead" }, s.boards === 0 ? NO_BOARDS : `It opens your list of ${countWords(s.boards, "board")} in any browser.`),
      s.saved ? null : h("p", { class: "code-unsaved" }, h("span", { class: "dot-ember", "aria-hidden": "true" }), "Not saved yet. Nobody can restore a lost code."),
      ...notices,
      showCode,
      busy ? h("p", { role: "status" }, doing) : null,
      choiceList(choices, busy).el,
    );
  }

  async function stopHere(id: string): Promise<void> {
    const made = sent; // a sync can end the waiting while a question is open
    if (!(await isSaved("Save your code before you stop using it here.")) || !isHere()) return;
    const text =
      "Your boards stay in this browser. On a shared computer, remove them on the start page, which changes no other device, and clear the browser history: it may still have your code.";
    const isSure = await askDialog({
      title: "Stop using your code here?",
      content: [h("p", {}, text)],
      answers: [
        { label: "Cancel", look: "dialog-cancel", value: false },
        { label: "Stop using it here", look: "dialog-confirm", value: true },
      ],
      start: 0,
    });
    if (!isSure) return;
    const r = await leaving(made, (how) => act("Your last changes are being saved…", () => stopCode(id, how)));
    if (r !== null) left(id, r, messageFor("code_off"), r.ok ? r.came : "");
  }

  async function deleteIt(id: string): Promise<void> {
    const question = {
      title: "Delete your list?",
      message: "The code stops working on every device. Your boards are not deleted and stay in the browsers that have them.",
      confirmLabel: "Delete list",
      danger: true,
    };
    if (!(await confirmDialog(question))) return;
    const r = await act("Your list is being deleted…", () => deleteList(id));
    if (r === null) return;
    // Without an answer nobody knows. The next sync finds out, and until then this must stay true.
    left(id, !r.ok && r.unsure === true ? { ...r, message: "The server did not confirm that your list is deleted." } : r, r.ok && r.gone === true ? listGone() : "Your list is deleted. Your boards are still in this browser.");
  }

  // came: which code works, for a person who had two of them.
  function left(id: string, r: CodeResult, done: string, came = ""): void {
    if (!r.ok) {
      const s = codeState();
      return fail(r.code, s.state === "on" && s.id === id ? `${r.message} This browser still uses your code.` : r.message);
    }
    toStart();
    showToast({ text: `${came} ${done}`.trim(), ...longer(came) });
  }

  // ---- Entering a code ---------------------------------------------------------------------------

  // enter shows the field. instead: the person wants to use another code than the one of this browser.
  function enter(instead: boolean): void {
    follows = !instead;
    const { state, problem } = codeState();
    if (state === "off" && problem !== null && BLOCKED.includes(problem.code)) {
      show(head("Enter your personal code"), codeNotice(problem.message, reloadButton()));
      return;
    }
    const field = renderCodeField();
    const send = h("button", { type: "submit", "data-focus-key": "code:send" }, "Show my boards");
    const cancel = button("Cancel", "secondary-button", home);
    const form = h("form", { class: "token-form", novalidate: true }, field.el, h("div", { class: "code-actions" }, send));
    let reloads = false;
    let busy = false;
    const submit = async (): Promise<void> => {
      if (reloads) return location.reload();
      if (busy) return;
      const code = field.read();
      if (code.kind !== "full") {
        field.error.show(code.message);
        field.input.focus();
        return;
      }
      const lock = (on: boolean): void => {
        busy = field.input.readOnly = on;
        send.setAttribute("aria-disabled", String(on));
      };
      field.error.clear();
      lock(true);
      send.textContent = "Looking for your boards…";
      const r = await lookUpCode(code.chars);
      if (!form.isConnected) return;
      lock(false);
      if (r.ok) {
        opened(r, false);
        return;
      }
      const isTyped = ["bad_code", "code_unknown"].includes(r.code);
      reloads = RELOAD.includes(r.code);
      send.textContent = isTyped ? "Show my boards" : reloads ? "Reload" : "Try again";
      field.error.show(r.message);
      if (isTyped) field.input.focus();
    };
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void submit();
    });
    const isInUse = (): boolean => ["on", "pending"].includes(codeState().state);
    const fresh = (): void =>
      openSaveCode({
        onClosed: () => {
          if (!isHere()) return;
          if (isInUse()) home();
          else if (nothingFocused()) focusTitle();
        },
      });
    // around draws what stands around the form, which stays: another tab can change the state while the person types.
    const around = (): void => {
      const now = codeState();
      const isEnded = now.state === "ended";
      const cancels = instead || isInUse();
      const news = cancels ? "" : isEnded ? listGone() : (now.problem?.message ?? "");
      const hasBoards = listRooms().some((r) => r.host === location.origin);
      const above = [
        head(isEnded ? "Enter your new code" : "Enter your personal code"),
        instead || notice === "" || notice === messageFor("code_ended") ? null : codeNotice(notice),
        news === "" ? null : codeNotice(news),
        hasTouchKeyboard() ? h("p", {}, "Easier: on your other device open “Your code”, show the QR code, and scan it with this device's camera.") : null,
      ];
      const below = isEnded
        ? h(
            "div",
            { class: "code-actions" },
            hasBoards ? button("Save my boards with a new code", "secondary-button", fresh) : null,
            button("Go on without a code", "secondary-button", () => void forget(now.id)),
          )
        : null;
      for (const el of [...(form.parentElement?.children ?? [])]) if (el !== form) el.remove();
      form.before(...above.filter((el) => el !== null));
      if (below !== null) form.after(below);
      if (cancels) send.after(cancel);
      else cancel.remove();
    };
    show(form);
    around();
    entry = { input: field.input, around };
    if (!nothingFocused()) return;
    if (hasTouchKeyboard()) focusTitle();
    else field.input.focus();
  }

  // forget puts the news of a list that has ended away.
  async function forget(id: string): Promise<void> {
    const r = await stopCode(id, { evenUnsent: true });
    if (isHere()) left(id, r, messageFor("code_off"));
  }

  function opened(r: { same: true } | { same: false; found: FoundList }, byLink: boolean): void {
    if (!r.same) return question(r.found, byLink);
    home();
    showToast({ text: "This browser already uses this code." });
  }

  // openLink opens the list of the link that brought the person here.
  async function openLink(code: string): Promise<void> {
    follows = false;
    show(renderLoading("Opening your list…"));
    const r = await lookUpCode(code);
    if (!isHere()) return;
    if (r.ok) opened(r, true);
    else if (r.code === "bad_code") broken();
    else linkFailed(r, code);
  }

  function linkFailed(r: Failed, code: string): void {
    const reloads = RELOAD.includes(r.code);
    problemPage("Your boards could not be opened", reloads ? `${r.message} Then open the link again.` : r.message, reloads || r.code === "code_unknown" ? undefined : () => void openLink(code), reloads);
  }

  const broken = (): void => problemPage("This link is incomplete", "Scan it again, or enter the code.");
  const wasSeen = (): void =>
    problemPage("This link was changed on its way", "The server may have seen your code. On your other device open “Your code”, then “Make a new code”. Enter the new code here.");

  function problemPage(heading: string, text: string, onRetry?: () => void, reloads = false): void {
    follows = false;
    const typeIt = button("Enter my code", "secondary-button", () => (["on", "pending"].includes(codeState().state) ? enter(true) : home()));
    page.replaceChildren(renderErrorPage({ title: heading, text, onRetry, actions: reloads ? [reloadButton(), typeIt] : [typeIt], onBack: toStart }));
  }

  // ---- The two questions -------------------------------------------------------------------------

  // ask shows a question. Its heading has the focus, and no choice stands out.
  function ask(heading: string, choices: Choice[], ...parts: (HTMLElement | null)[]) {
    follows = false;
    notice = "";
    const list = choiceList(choices);
    const status = h("p", { role: "status" });
    const error = fieldError({ message: "" });
    const more = h("div", {});
    show(title(heading), ...parts, status, list.el, error.el, more);
    focusTitle();
    return {
      isOpen: () => list.el.isConnected,
      run: (doingNow: string): void => {
        error.clear();
        more.replaceChildren();
        list.lock(true);
        status.textContent = doingNow;
        reveal(status);
      },
      // stop gives the choices back, with the reason why nothing changed.
      stop: (message = "", way: HTMLElement | null = null): void => {
        list.lock(false);
        status.textContent = "";
        error.show(message);
        if (way !== null) more.replaceChildren(way);
        if (message !== "") reveal(way ?? error.el);
      },
    };
  }

  // arrive ends the way of a code into this browser. all: how many boards it brought, 0 when that is not sure. came:
  // which code of the list before works. After that the text must not take the entered one for one of those.
  function arrive(all: number, came = ""): void {
    toStart();
    showToast({ text: came !== "" ? `${came} This browser now uses the code you entered.` : all === 0 ? "This browser uses your code now." : `${countWords(all, "board")} from the code ${all === 1 ? "is" : "are"} in this browser now.`, ...longer(came) });
    document.querySelector<HTMLElement>(".device-rooms-open")?.focus();
  }

  function question(found: FoundList, byLink: boolean): void {
    const { boards } = found.names;
    const isOne = boards.length === 1;
    // The code that this one would replace, "" without one.
    const present = (): string => (codeState().state === "on" && shownCode() !== found.code ? codeState().id : "");
    const replaces = present();
    const other = replaces === "" ? "" : " This browser then stops using your present code; the boards that are here stay.";
    const mine: Choice = {
      text: "This is my code",
      hint: `This browser keeps the code. Boards you add here then open on your other devices too.${other}`,
      pick: () => void use(),
    };
    const copy: Choice = { text: "Only copy the boards", hint: `${isOne ? "It opens" : "They open"} here from now on. The code is not kept, and boards you add later do not follow.`, pick: () => void take() };
    const cancel: Choice = { text: "Cancel", pick: toStart };
    const q = ask(
      `This code opens ${countWords(boards.length, "board")}.`,
      boards.length > 0 ? [mine, copy, cancel] : [mine, cancel],
      boards.length > 0 ? nameList(boards.map(boardName).sort(compareNames)) : null,
      byLink ? h("p", { class: "dialog-warning" }, "Did someone else send you this link? Then do not choose “This is my code”: they could open every board you add to it.") : null,
      boards.length === 0 ? null : h("p", {}, `If you go on, anyone who uses this browser can open ${isOne ? "this board" : "these boards"}.`),
    );

    const use = async (): Promise<void> => {
      if (!(await isSaved(OLD_CODE)) || !q.isOpen()) return;
      const r = await leaving(sent, async (how) => {
        // Another tab took a code into use, or another one: the question did not say that it goes. When the code
        // it named is not in use any more, there is nothing to ask.
        if (!["", replaces].includes(present())) {
          question(found, byLink);
          return null;
        }
        q.run("Getting your boards…");
        const done = await useCode(found, how);
        if (!q.isOpen()) return null;
        q.stop();
        return done;
      });
      if (r === null) return;
      if (!r.ok) return refused(r);
      const s = codeState();
      const end = (): void => {
        const now = codeState();
        arrive(now.problem === null ? now.boards : 0, r.came);
      };
      if (onlyHereText(s.onlyHere) === "") end();
      else join(s, end);
    };
    const refused = (r: Failed): void => {
      if (r.code === "code_changed" || r.code === "code_off") return fail(r.code, r.message);
      if (r.code !== "ai_board_here" || r.roomId === undefined) return q.stop(r.message);
      const { roomId } = r;
      const room = getRoom(roomId);
      const may = room !== null && mayAllow(room);
      const text = `An AI app in this list can open “${boardName(room?.name ?? "")}”, but this board is not in the list. Close the board for the AI app first, then enter the code again.`;
      if (may) q.stop(text, button("Open its AI page", "secondary-button", () => o.navigate(`/r/${roomId}/tokens`)));
      else q.stop(`${text} Do that on the device where you connected the AI app.`);
    };
    const take = async (): Promise<void> => {
      q.run("Copying the boards…");
      const r = await copyBoards(found);
      if (!q.isOpen()) return;
      if (r.ok) arrive(boards.length);
      else q.stop(r.message);
    };
  }

  // join asks whether what stays in this browser joins the list. shown is the state with what the question names:
  // nothing else joins. end runs after either answer.
  function join(shown: CodeState, end: () => void): void {
    const only = shown.onlyHere;
    const add = async (): Promise<void> => {
      q.run("Your list is being saved…");
      const r = await joinDeviceBoards(shown);
      if (!q.isOpen()) return;
      if (r.ok) end();
      else if (LASTING.includes(r.code)) fail(r.code, r.message);
      else q.stop(r.message);
    };
    const it = only.boards.length + only.apps.length === 1 ? "it" : "them";
    const q = ask(
      onlyHereText(only),
      [
        { text: `Add ${it}`, hint: `Then everyone with your code can open ${it}.`, pick: () => void add() },
        { text: `Do not add ${it}`, hint: `You can add ${it} later.`, pick: end },
      ],
      nameList([...only.boards.map((b) => boardName(b.name)).sort(compareNames), ...only.apps.map((a) => `${a.name || "Unnamed"} (AI app)`).sort(compareNames)]),
      h("p", {}, `Add ${it} to your list?`),
    );
  }

  // ---- Start -------------------------------------------------------------------------------------

  if (o.link === null) home();
  else if (o.link === "") broken();
  else if (o.link === LINK_SEEN) wasSeen();
  else void openLink(o.link);
}
