// The two dialogs that show a personal code (FR-CODE-01, FR-CODE-02, FR-CODE-06; PROTOCOL.md §9.6).
//  - openSaveCode, "Your personal code": the code in use. Without one it makes the first code, and shows it only
//    when the server has the list, so that a phone that scans it at once finds the boards.
//  - openNewCode, "Your new code": a code that takes the place of the one in use. The person saves it first,
//    then it is sent. It has no QR code, because it does not work yet.
// The code counts as saved when it was copied or downloaded, or when the person says so; of the other ways nobody
// knows whether they worked. "Copy code" is the filled button until one way was used, then the last button is.
// The code stands only in the dialog: in no address, log or attribute.
import { messageFor } from "../api/messages";
import {
  codeState, createCode, joinDeviceBoards, markCodeSaved, prepareNewCode, sentCode, shownCode, syncMyBoards, useNewCode, watchMyBoards,
} from "../device/my-boards";
import type { CodeResult, CodeState, NewCode, OnlyHere } from "../device/my-boards";
import { localToday } from "../model/dates";
import { announce, announceAlert } from "../ui/announce";
import { copyHint, copyText, showCopied } from "../ui/copy";
import { closeAllDialogs, confirmDialog, openDialog } from "../ui/dialog";
import { h, textButton as button } from "../ui/dom";
import { downloadBlob } from "../ui/download";
import { fieldError } from "../ui/field-error";
import { qrToggle } from "../ui/qr-toggle";
import { renderLoading } from "../ui/states";
import { formatDate } from "../ui/time";
import { showToast } from "../ui/toast";
import { codeGroups } from "./code-field";
import { CODE_SAVING, NOT_READY } from "./code-notice";
import { countWords } from "../ui/text";

export const CODE_WARNING = "Whoever has this code can open every board in your list. Nobody can restore a lost code.";
export const NO_BOARDS = "Your list has no boards.";
// What came of a new code.
export const NEW_WORKS = "The new code works now. Your other devices need it.";
export const OLD_WORKS = "Your new code does not work. Your old code still works.";
const KEEP_BOTH = "Keep both codes until the page “Your personal code” shows which one works.";
const NOT_THIS_ONE = "Another new code was made meanwhile. The one you had here will not work.";
const OLD_STAYS = "The new code will not work. Your old code stays.";

// onlyHereText says how much of this browser is not in the list of the code in use, "" when nothing is. Other
// devices can have it all the same: it can come from the list of another code.
export function onlyHereText({ boards, apps }: OnlyHere): string {
  const parts = [boards.length > 0 ? countWords(boards.length, "board") : "", apps.length > 0 ? countWords(apps.length, "AI app") : ""];
  const all = boards.length + apps.length;
  return all === 0 ? "" : `${parts.filter((p) => p !== "").join(" and ")} here ${all === 1 ? "is" : "are"} not in your list.`;
}

// whyGone says what became of the list that a dialog is about, when this browser does not use it any more.
const whyGone = ({ state }: CodeState): string => messageFor(state === "ended" ? "code_ended" : state === "on" ? "code_changed" : "code_off");

const actions = (...buttons: HTMLElement[]): HTMLElement => h("div", "dialog-actions", ...buttons);

// shell opens a dialog whose content comes in steps. ended runs once, however the dialog closes.
function shell(title: string, ended: () => void) {
  const body = h("div", "dialog-body save-code");
  let first: HTMLElement | null = null;
  let open = true;
  const end = (): void => {
    if (!open) return;
    open = false;
    ended();
  };
  const dialog = openDialog(title, body, () => first, end);
  return {
    isOpen: () => open,
    // fill shows the next step; focus is where a person starts to read or act.
    fill: (focus: HTMLElement, ...parts: (HTMLElement | null)[]): void => {
      if (!open) return;
      first = focus;
      body.replaceChildren(...parts.filter((p) => p !== null));
      focus.focus();
    },
    close: (): void => {
      dialog.close();
      end();
    },
  };
}

type Box = { el: HTMLElement; calm(): void };

// codeBox shows a code with the ways to keep it. main: "Copy code" is the filled button of the dialog, until calm.
// kept: the code was copied or downloaded. tried: a way was used of which nobody knows whether it worked.
// name tells two codes apart that show together: on the screen, for a screen reader, and in what is saved, or a
// password manager takes the second one for a new password of the first.
function codeBox(code: string, o: { name?: "old" | "new"; qr: boolean; main: boolean; kept?(): void; tried?(): void }): Box {
  const [title, mark] = o.name === undefined ? ["Your personal code", ""] : [`Your ${o.name} code`, ` ${o.name}`];
  const groups = h("p", { class: "code-box", "aria-hidden": "true", translate: "no", on: { copy: () => o.tried?.() } }, ...codeGroups(code));
  const spoken = h("p", { class: "sr-only", translate: "no" }, `The code: ${code.split("-").map((group) => [...group].join(" ")).join(", ")}`);
  const note = h("p", { class: "share-copy-note", role: "status" });
  const now = new Date();
  const day = localToday(now);

  const byHand = (): void => {
    getSelection()?.selectAllChildren(groups);
    note.textContent = copyHint("code");
  };
  const copy = button("Copy code", o.main ? "share-copy" : "", () => {
    const copied = (): void => {
      showCopied(copy, "Copy code");
      note.textContent = "";
      o.kept?.();
    };
    copyText(code, copied, byHand);
  });
  const ways: HTMLElement[] = [copy];

  const qr = qrToggle("", `${location.origin}/my-boards#c=${code.replaceAll("-", "")}`, "QR code of your personal code", {
    note: "Scan it with your phone's camera.",
    shown: o.tried,
  });
  if (o.qr) ways.push(qr.button);

  const download = button("Download file", "", () => {
    const text = [`${title} for ${location.origin}/my-boards`, code, `Saved on ${formatDate(now.getTime())}`, CODE_WARNING];
    downloadBlob(`kanished${mark && `-${o.name}`}-code-${day}.txt`, new Blob([`${text.join("\n\n")}\n`], { type: "text/plain" }));
    showCopied(download, "Download file", "Downloaded");
    o.kept?.();
  });
  ways.push(download);

  const Credential = window.PasswordCredential;
  if (Credential !== undefined) {
    ways.push(button("Save in password manager", "", () => {
      const id = `My boards ${day} ${now.toTimeString().slice(0, 5)}${mark}`;
      const store = async (): Promise<void> => void (await navigator.credentials.store(new Credential({ id, password: code })));
      store().then(() => {
        note.textContent = "If your browser does not ask, copy the code.";
        o.tried?.();
      }, () => {
        note.textContent = "That did not work. Copy the code.";
      });
    }));
  }
  return {
    el: h("div", mark === "" ? {} : { role: "group", "aria-label": title }, mark && h("h3", {}, title), groups, spoken, h("div", "share-actions", ...ways), note, qr.box),
    calm: () => copy.classList.remove("share-copy"),
  };
}

// lastButton is the last button of a dialog with a code that the person does not have yet. First it is the quiet
// "I wrote it down"; after that (wrote says whether it could be noted), or after ready, it is the filled button that
// goes on, with text or another name. After ask it is filled too, but the person says with it that the code is saved
// before it goes on. The second half of a double click does nothing, and neither does an Enter key that is still
// down.
function lastButton(text: string, box: Box, wrote: () => boolean | Promise<boolean>, go: () => void): { el: HTMLButtonElement; ready(as?: string): void; ask(): void } {
  let isReady = false;
  const ready = (as = text, goesOn = true): void => {
    isReady = goesOn;
    el.textContent = as;
    el.className = "dialog-confirm";
    box.calm();
  };
  const el = button("I wrote it down", "secondary-button", async (ev) => {
    if ((ev as MouseEvent).detail > 1) return;
    if (isReady) go();
    else if (await wrote()) {
      ready();
      announce(text); // the button with the focus has another name now
    }
  });
  el.addEventListener("keydown", (ev) => {
    if (ev.repeat && ev.key === "Enter") ev.preventDefault();
  });
  return { el, ready, ask: () => ready("I saved it", false) };
}

const warning = (text: string): HTMLElement => h("p", "ai-warning", text);
const lead = (...text: (string | false | undefined)[]): HTMLElement => h("p", { tabindex: "-1" }, text.filter(Boolean).join(" "));

// openSaveCode shows the code of this browser, after it made one when there is none. onClosed runs when the
// dialog has closed; codeState().saved then says whether the person has the code. intro: a first sentence that
// says why the code is shown, when it stands in the way of something else that the person wants to do.
export function openSaveCode(o: { intro?: string; onClosed?(): void } = {}): void {
  let shown: { id: string; code: string; changing: boolean } | null = null;
  let working = false;
  let failed: (CodeResult & { ok: false }) | null = null;
  let told = ""; // what stands in the dialog while there is no code, so that it is not said twice
  const stop = watchMyBoards(() => draw());
  const d = shell("Your personal code", () => {
    stop();
    o.onClosed?.();
  });
  const close = (): void => d.close();

  // draw follows the state: the server can confirm the first code later, and another tab can change the code.
  function draw(): void {
    if (working || !d.isOpen()) return;
    const s = codeState();
    const code = shownCode();
    if (shown !== null && (s.state !== "on" || s.id !== shown.id)) {
      stop();
      tell(whyGone(s));
    } else if (s.state === "on" && code !== null) {
      if (shown?.code !== code || shown.changing !== s.changing) show(s, code);
    } else if (s.state === "pending") {
      const again = button("Try again", "secondary-button", () => void work(CODE_SAVING, syncMyBoards));
      const why = s.problem?.message ?? "";
      if (told === `pending ${why}`) return;
      told = `pending ${why}`;
      d.fill(again, h("p", { role: "status" }, why === "" ? CODE_SAVING : NOT_READY), why === "" ? null : h("p", "state-error-inline", why), actions(button("Close", "dialog-cancel", close), again));
      if (why !== "") announceAlert(why);
    } else {
      const { code: why = "", message = messageFor("code_not_saved") } = failed ?? s.problem ?? {};
      if (why === "code_only_here") tell(message, "Add them to my list", () => joinDeviceBoards(s), "Then everyone with your code can open them.");
      else if (why === "code_no_board") tell(message);
      else tell(message, "Try again", async () => ({ ok: true }));
    }
  }

  // tell says why there is no code. first runs before the next try.
  function tell(message: string, way = "", first?: () => Promise<CodeResult>, hint = ""): void {
    if (told === message) return;
    told = message;
    const cancel = button("Close", "dialog-cancel", close);
    const go = button(way, "secondary-button", () =>
      void work("Creating your code…", async () => {
        const r = (await first?.()) ?? { ok: true };
        return r.ok ? createCode() : r;
      }),
    );
    const parts = [h("p", "state-error-inline", message), hint === "" ? null : h("p", {}, hint)];
    if (first === undefined) d.fill(cancel, ...parts, actions(cancel));
    else d.fill(go, ...parts, actions(cancel, go));
    announceAlert(message);
  }

  async function work(doing: string, run: () => Promise<CodeResult>): Promise<void> {
    working = true;
    told = "";
    const cancel = button("Close", "dialog-cancel", close);
    d.fill(cancel, renderLoading(doing), actions(cancel));
    const r = await run();
    working = false;
    failed = r.ok ? null : r;
    draw();
  }

  function show({ id, boards, onlyHere, saved, changing }: CodeState, code: string): void {
    // A new code that was not confirmed has come to its end, or another tab made one.
    const news = shown === null ? "" : shown.code !== code ? NEW_WORKS : shown.changing && !changing ? OLD_WORKS : "";
    shown = { id, code, changing };
    const error = fieldError({ message: "" });
    const footer = actions();
    const later = button(o.intro === undefined ? "Save later" : "Cancel", "dialog-cancel", close);
    // noted notes that the person has the code. Then there is nothing left to do later.
    const noted = async (): Promise<boolean> => {
      if (saved) return true;
      const r = await markCodeSaved(id);
      error.show(r.ok ? "" : r.message);
      if (!r.ok) return false;
      later.remove();
      return (saved = true);
    };
    const kept = async (): Promise<void> => ((await noted()) ? last.ready() : undefined);
    const tried = (): void => last.ready(saved ? "Done" : "I saved it");
    // While a new code is not confirmed, nobody knows which one works: no phone may scan one of them.
    const next = changing ? sentCode() : null;
    const hasOne = next === null;
    const box = codeBox(code, {
      name: hasOne ? undefined : "old", qr: !changing, main: !changing,
      ...(saved ? {} : { kept, tried }), // when it is saved there is no last button, and "Copy code" stays the filled one
    });
    const last = lastButton("Done", box, noted, async () => (saved || (await noted()) ? close() : undefined));
    if (saved) footer.append(button("Close", "dialog-cancel", close));
    else footer.append(later, last.el);
    const first = lead(
      news || o.intro,
      !hasOne ? "The server has not confirmed your new code yet. Keep both codes." : boards === 0 ? NO_BOARDS : `This code opens ${countWords(boards, "board")} in any browser.`,
      hasOne && onlyHereText(onlyHere),
    );
    d.fill(
      first, first, box.el,
      hasOne ? null : codeBox(next, { name: "new", qr: false, main: false }).el,
      warning(hasOne ? CODE_WARNING : "Whoever has the code that works can open every board in your list. Nobody can restore a lost code."), error.el, footer,
    );
  }

  const { state } = codeState();
  if (state === "on") draw();
  else if (state === "pending") void work(CODE_SAVING, syncMyBoards);
  else void work("Creating your code…", createCode);
}

// openNewCode shows a code that is to take the place of the one in use, and sends it when the person says that
// it is saved. made: one that the person came back to. used: how the person kept it. "tried": a way was used of
// which nobody knows whether it worked.
export function openNewCode(o: { made?: NewCode; used?: "tried" | "saved"; onClosed?(): void } = {}): void {
  const place = location.pathname;
  const isHere = (): boolean => location.pathname === place;
  let { made, used } = o;
  let busy = false; // it is on its way
  let sent = false; // the person was told what came of it, or will be
  // now says which code works. "unsure": the server has not said yet whether the new one does. "other": another
  // new one waits or works. "gone": the list is not in use here any more.
  const now = (): "new" | "old" | "unsure" | "other" | "gone" => {
    const s = codeState();
    const code = shownCode();
    if (code === made?.code) return "new";
    if (s.state !== "on" || s.id !== made?.id) return "gone";
    if (s.changing) return sentCode() === made.code ? "unsure" : "other";
    return code === made.old ? "old" : "other";
  };
  let stop = (): void => {};
  const d = shell("Your new code", () => void leave());

  // leave: a person who can have kept a new code that was never sent must know that it is worth nothing.
  async function leave(): Promise<void> {
    stop();
    if (used !== undefined && !sent) {
      if (isHere() && now() === "old") {
        // Another tab can change the code while the question is open. Then there is nothing to keep.
        const end = watchMyBoards(() => (now() === "old" ? undefined : closeAllDialogs()));
        const keeps = await confirmDialog({ title: "Keep your old code?", message: OLD_STAYS, cancelLabel: "Go back", confirmLabel: "Keep the old code" });
        end();
        if (!keeps && isHere() && now() !== "gone") return openNewCode({ ...o, made, used });
      }
      // When the old code went meanwhile, the page says so.
      if (now() !== "old") showToast({ text: "The new code will not work." });
      else if (!isHere()) showToast({ text: OLD_STAYS });
    }
    o.onClosed?.();
  }

  function tell(message: string): void {
    sent = true;
    const close = button("Close", "dialog-cancel", d.close);
    d.fill(close, h("p", "state-error-inline", message), actions(close));
    announceAlert(message);
  }

  function show(code: NewCode): void {
    const error = fieldError({ message: "" });
    let said = "old"; // which code works, as the dialog says it
    const lock = (on: boolean): void => {
      busy = on;
      for (const b of [cancel, confirm]) b.setAttribute("aria-disabled", String(on)); // it keeps the focus
    };
    const cancel = button("Cancel", "dialog-cancel", () => (busy ? undefined : d.close()));
    const kept = (): boolean => {
      if (used !== "saved") last.ready(); // later the button can say something else
      used = "saved";
      return true;
    };
    const tried = (): void => {
      if (used === "saved") return;
      used = "tried";
      last.ask();
    };
    const works = (): void => {
      d.close();
      showToast({ text: NEW_WORKS });
    };
    // Every sync asks about a new code that has no answer yet, and another tab can change the code. The dialog
    // must not go on saying what is not true any more. When the list goes before the new code was sent, there is
    // nothing to do here: leave says that it is worth nothing.
    stop = watchMyBoards(() => {
      const is = now();
      if (busy || is === said) return;
      if (is === "gone" && !sent) return d.close();
      said = is;
      if (is === "new") works();
      else tell(is === "old" ? OLD_WORKS : is === "unsure" ? KEEP_BOTH : is === "other" ? NOT_THIS_ONE : whyGone(codeState()));
    });
    const box = codeBox(code.code, { qr: false, main: true, kept, tried });
    const last = lastButton("Use the new code", box, kept, () => (busy ? undefined : void send()));
    const confirm = last.el;
    if (used === "saved") last.ready();
    else if (used === "tried") last.ask();
    const send = async (): Promise<void> => {
      sent = true;
      error.clear();
      lock(true);
      confirm.textContent = "Changing your code…";
      const r = await useNewCode(code);
      const is = now();
      if (r.ok || is === "new") return works();
      lock(false);
      said = is;
      const wasRefused = r.code === "code_pending" ? OLD_WORKS : `${r.message} Nothing changed. Your old code still works.`;
      const text = is === "other" ? NOT_THIS_ONE : is === "gone" ? r.message : is === "old" ? wasRefused : `${r.message} ${KEEP_BOTH}`;
      if (!d.isOpen()) showToast({ text, alert: true });
      else if (is === "other" || is === "gone") tell(text);
      else {
        error.show(text);
        confirm.textContent = "Try again";
        cancel.textContent = "Close";
        confirm.focus();
      }
    };
    const first = lead("Save it first. Then your old code stops, and your other devices need this one.");
    const others = h("p", {}, "Anyone who already opened your list still has the boards in it.");
    d.fill(first, first, box.el, warning(CODE_WARNING), others, error.el, actions(cancel, confirm));
  }

  if (made !== undefined) {
    if (now() === "other") tell(NOT_THIS_ONE);
    else show(made);
    return;
  }
  const wait = button("Cancel", "dialog-cancel", d.close);
  d.fill(wait, renderLoading("Creating your code…"), actions(wait));
  void prepareNewCode().then((r) => {
    if (!d.isOpen()) return;
    if (r.ok) show((made = r));
    else tell(r.message);
  });
}
