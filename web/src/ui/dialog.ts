// Accessible modal dialogs. window.confirm/prompt are never used (they are not styleable and
// jsdom has no showModal, so the dialog is plain DOM): an overlay with role="dialog",
// aria-modal, a focus trap, Escape to cancel and focus restored on close.
//
// One rule for every dialog (P2-FIX-32), kept in openDialog so a new dialog gets it for free:
//
//  - The dialog on top has the focus and keeps it. It takes it when it opens; a handler behind it
//    that moves the focus away (a picker that closes, a view that renders again) loses it back to
//    the dialog at once; and when the dialog rebuilds its own content and the focused control
//    goes, the focus lands on the dialog's first useful control, never on the page.
//  - Escape closes the dialog on top first, wherever the focus is. The listener sits on the
//    document in the capture phase, before any panel or view can read the key.
//  - A dialog never outlives the drawer it was opened from: when a card panel or a side panel
//    closes, its dialogs are cancelled (ui/drawer.ts calls closeDialogsOf).
//  - A question about something that cannot be undone starts on Cancel (confirmDialog with
//    danger), so one Enter never deletes.
import { listen } from "../listen";
import { h, textButton } from "./dom";
import { refocus } from "./focus-keep";
import { say } from "./form";
import { onEnter } from "./keys";
import { addLayer } from "./layers";
import { leave } from "./motion";
import { topPanel } from "./panels";
import { closeNote } from "./toast";
import { codePoints, trimAscii, trimName } from "../model/validate";

// Every dialog gets a unique id prefix, so a second dialog on top of the first never repeats the
// title, label or error ids (P2-FIX-05).
let idSeq = 0;

// InitialFocus is the dialog's first useful control: the element, or a function that finds it in
// content the dialog builds later (the Share dialog's first Copy button).
export type InitialFocus = HTMLElement | (() => HTMLElement | null);

type OpenDialog = {
  dialog: HTMLElement;
  cancel: () => void;
  initial: () => HTMLElement | null;
  // The control of the dialog that had the focus last; the focus returns to it.
  last: HTMLElement | null;
  // The drawer the dialog was opened from (the panel on top then), or null on the plain page.
  owner: HTMLElement | null;
};

// The dialogs that are open, newest last: the last one is on top. A view that is replaced closes
// them all.
const openDialogs: OpenDialog[] = [];

function topDialog(): OpenDialog | undefined {
  return openDialogs[openDialogs.length - 1];
}

// closeAllDialogs cancels every open dialog: a confirm resolves false, a prompt null (P2-FIX-05).
export function closeAllDialogs(): void {
  for (const dialog of Array.from(openDialogs)) dialog.cancel();
}

// closeDialogsOf cancels the dialogs that were opened from panel. A drawer calls it when it
// closes, so a question about a card never stands alone over the board (P2-FIX-32).
export function closeDialogsOf(panel: HTMLElement): void {
  for (const dialog of Array.from(openDialogs)) {
    if (dialog.owner === panel) dialog.cancel();
  }
}

// focusInto puts the focus into the dialog on top. back: on the control that had it last (the
// focus was taken away from it); otherwise, and when that control is gone, on the dialog's first
// useful control.
function focusInto(entry: OpenDialog, back: boolean): void {
  const last = back && entry.last !== null && entry.last.isConnected && entry.dialog.contains(entry.last) ? entry.last : null;
  const target = last ?? entry.initial() ?? focusableOf(entry.dialog)[0] ?? null;
  target?.focus();
}

// onFocusIn keeps the focus in the dialog on top. A focus that lands anywhere else was moved by
// code behind the dialog (the person cannot reach anything there), and goes straight back.
function onFocusIn(ev: FocusEvent): void {
  const top = topDialog();
  if (top === undefined) return;
  const target = ev.target;
  if (target instanceof HTMLElement && top.dialog.contains(target)) {
    top.last = target;
    return;
  }
  focusInto(top, true);
}

// onDocumentKeyDown answers Escape and Tab for the dialog on top, in the capture phase: before a
// panel's or a view's own Escape, and also while the focus is not in the dialog.
function onDocumentKeyDown(ev: KeyboardEvent): void {
  const top = topDialog();
  if (top === undefined) return;
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    top.cancel();
    return;
  }
  if (ev.key !== "Tab") return;
  const els = focusableOf(top.dialog);
  if (els.length === 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  // The focus can be on a text that Tab does not reach (tabindex="-1", for a dialog that is read from its
  // first sentence), so the next control is found by its place in the dialog, not by its number in the list.
  const active = document.activeElement;
  const from = top.dialog.contains(active) ? active : null;
  const beside = (where: number): HTMLElement[] =>
    from === null ? [] : els.filter((el) => (from.compareDocumentPosition(el) & where) !== 0);
  const next = ev.shiftKey
    ? (beside(Node.DOCUMENT_POSITION_PRECEDING).pop() ?? els[els.length - 1])
    : (beside(Node.DOCUMENT_POSITION_FOLLOWING)[0] ?? els[0]);
  next?.focus();
}

// watch adds the two document listeners while a dialog is open and removes them with the last.
let stops: (() => void)[] = [];
function watch(): void {
  for (const stop of stops) stop();
  stops = openDialogs.length === 0
    ? []
    : [listen(document, "keydown", onDocumentKeyDown, true), listen(document, "focusin", onFocusIn)];
}

// focusableOf lists what Tab may reach, in DOM order: buttons, inputs, selects, textareas, links
// and tabindex elements (a select or a textarea used to be skipped, so the Move dialog's Position
// list could not be reached, P2-FIX-05). A hidden one cannot take the focus: Tab stayed in front of it for
// ever (the link field of the owner-key dialog, P3-21).
function focusableOf(dialog: HTMLElement): HTMLElement[] {
  const els = dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]");
  return Array.from(els).filter((el) => !el.hasAttribute("disabled") && el.tabIndex !== -1 && el.closest("[hidden]") === null);
}

// openDialog builds the overlay, moves focus in and keeps it there (the rule at the top of this
// file). It returns the backdrop and a close() function that removes the overlay and restores
// focus. Exported for the multi-action dialogs of Phase 2 (Share, Owner key), which build their
// own body and buttons. initialFocus is the dialog's first useful control. A short message of before goes: on
// a phone it would lie over the buttons of the dialog.
export function openDialog(
  title: string,
  body: HTMLElement,
  initialFocus: InitialFocus,
  onEscape: () => void,
): {
  backdrop: HTMLElement;
  close: () => void;
} {
  closeNote();
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // The board rebuilds its buttons on every change, so the key finds the rebuilt opener when the
  // kept element is detached (P2-FIX-04b).
  const previousKey = previouslyFocused?.getAttribute("data-focus-key") ?? null;
  const titleId = `dialog-title-${++idSeq}`;
  const dialog = h(
    "div",
    { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId },
    h("h2", { id: titleId }, title),
    body,
  );
  const overlay = h("div", "dialog-backdrop", dialog);
  let closed = false;
  const entry: OpenDialog = {
    dialog,
    cancel: () => {
      close();
      onEscape();
    },
    initial: () => {
      const el = typeof initialFocus === "function" ? initialFocus() : initialFocus;
      return el !== null && el.isConnected && dialog.contains(el) ? el : null;
    },
    last: null,
    owner: topPanel(),
  };
  // A dialog that rebuilds its content (Share, once its links are ready) removes the control that
  // had the focus, and the browser then leaves the focus on the page. It goes to the dialog's
  // first useful control instead, also when the rebuild put the old control back (Share's Close
  // button, which had the focus only because no Copy button existed yet).
  const observer = new MutationObserver(() => {
    if (closed || topDialog() !== entry) return;
    if (!dialog.contains(document.activeElement)) focusInto(entry, false);
  });
  const close = () => {
    if (closed) return;
    closed = true;
    observer.disconnect();
    const at = openDialogs.indexOf(entry);
    if (at >= 0) openDialogs.splice(at, 1);
    gone();
    watch();
    leave(overlay, "fade");
    refocus(previouslyFocused, previousKey);
  };
  document.body.append(overlay);
  openDialogs.push(entry);
  const gone = addLayer(entry.cancel);
  watch();
  observer.observe(dialog, { childList: true, subtree: true });
  focusInto(entry, false);
  return { backdrop: overlay, close };
}

// Answer is one button of a question: its text, its classes and what the question resolves with.
export type Answer<T> = { label: string; look: string; value: T };

// askDialog asks a question with a button for each answer. The first one is Cancel, which Escape gives
// too; start is the button that has the focus first.
export function askDialog<T>(o: {
  title: string;
  content: (HTMLElement | null)[];
  answers: Answer<T>[];
  start: number;
  bodyClass?: string; // beside dialog-body
  actionsClass?: string; // beside dialog-actions
}): Promise<T> {
  return new Promise((resolve) => {
    const answer = (value: T): void => {
      dialog.close();
      resolve(value);
    };
    const buttons = o.answers.map((a) => textButton(a.label, a.look, () => answer(a.value)));
    const body = h("div", `dialog-body ${o.bodyClass ?? ""}`.trim(), ...o.content, h("div", `dialog-actions ${o.actionsClass ?? ""}`.trim(), ...buttons));
    const dialog = openDialog(o.title, body, () => buttons[o.start] ?? null, () => resolve((o.answers[0] as Answer<T>).value));
  });
}

export type ConfirmOpts = {
  title: string;
  message: string;
  confirmLabel: string;
  // cancelLabel replaces "Cancel" where both ways need their own words ("Go back to the token").
  cancelLabel?: string;
  danger?: boolean;
};

// confirmDialog asks a yes/no question. It resolves true on confirm, false on cancel or Escape.
// A question with `danger` is about something that cannot be undone: it starts with the focus on
// Cancel, so Enter right after it opened changes nothing (P2-FIX-32).
export function confirmDialog(opts: ConfirmOpts): Promise<boolean> {
  const danger = opts.danger === true;
  return askDialog({
    title: opts.title,
    content: [h("p", {}, opts.message)],
    answers: [
      { label: opts.cancelLabel ?? "Cancel", look: "dialog-cancel", value: false },
      { label: opts.confirmLabel, look: danger ? "dialog-confirm danger" : "dialog-confirm", value: true },
    ],
    start: danger ? 0 : 1,
  });
}

// openField opens a dialog with one field and two buttons. refuse shows why the text was not taken, which marks the
// field as invalid until the person types again. alert: the message is spoken when it is written.
export function openField(o: {
  title: string;
  lead?: HTMLElement;
  label: string;
  input: HTMLInputElement; // with its id
  confirmLabel: string;
  submit: () => void;
  onCancel: () => void;
  alert?: boolean;
}): { refuse: (text: string) => void; lock: (on: boolean) => void; close: () => void } {
  const { input } = o;
  const error = h("p", { class: "dialog-error", role: o.alert ? "alert" : null, id: `${input.id}-error` });
  say(error, "");
  input.className = "dialog-input";
  input.setAttribute("aria-describedby", error.id);
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
  onEnter(input, o.submit);
  const buttons = [
    textButton("Cancel", "dialog-cancel", () => {
      close();
      o.onCancel();
    }),
    textButton(o.confirmLabel, "dialog-confirm", o.submit),
  ];
  const label = h("label", { class: "dialog-label", for: input.id }, o.label);
  const { close } = openDialog(o.title, h("div", "dialog-body", o.lead, label, input, error, h("div", "dialog-actions", ...buttons)), input, o.onCancel);
  return {
    refuse: (text) => {
      say(error, text);
      input.setAttribute("aria-invalid", "true");
      input.focus();
    },
    lock: (on) => {
      for (const b of buttons) b.disabled = on;
    },
    close,
  };
}

export type PromptOpts = {
  title: string;
  label: string;
  initial?: string;
  maxCodePoints: number;
  confirmLabel: string;
  // Optional custom validation texts (defaults are the generic ones below).
  messages?: { empty?: string; tooLong?: string };
  // Optional custom validation: the message to show instead of accepting (P2-13).
  validate?: (value: string) => string | null;
  // An empty value resolves as "" instead of being refused (P2-13: "leave empty for no limit").
  allowEmpty?: boolean;
  // send runs after the validation, while the dialog is still open: the message of a refusal stays in
  // the dialog, null closes it.
  send?: (value: string) => Promise<string | null>;
  inputId?: string;
};

// promptDialog asks for a short text. It resolves the ASCII-trimmed value, or null on cancel or
// Escape. An empty or too-long value is refused with an inline message and the dialog stays open.
export function promptDialog(opts: PromptOpts): Promise<string | null> {
  return new Promise((resolve) => {
    // The label names the field and the error line is described by it, so a screen reader reads
    // the error with the field it belongs to (P2-FIX-05).
    const inputId = opts.inputId ?? `dialog-input-${++idSeq}`;
    const input = h("input", { type: "text", id: inputId, "aria-label": opts.label });
    if (opts.initial !== undefined) input.value = opts.initial;
    const done = (value: string | null) => {
      dialog.close();
      resolve(value);
    };
    const submit = async (): Promise<void> => {
      const value = opts.allowEmpty === true || input.value === opts.initial ? trimAscii(input.value) : trimName(input.value);
      const refused =
        value === "" && opts.allowEmpty !== true
          ? (opts.messages?.empty ?? "Please enter a text.")
          : codePoints(value) > opts.maxCodePoints
            ? (opts.messages?.tooLong ?? "This is too long.")
            : (opts.validate?.(value) ?? (await opts.send?.(value)) ?? null);
      if (refused === null) done(value);
      else dialog.refuse(refused);
    };
    const { title, label, confirmLabel } = opts;
    const dialog = openField({ title, label, input, confirmLabel, submit: () => void submit(), onCancel: () => done(null), alert: true });
  });
}
