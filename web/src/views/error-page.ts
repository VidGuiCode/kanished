// The one layout of every page that says "this cannot be opened" (P2-FIX-37): the Kanished name, a
// heading, one plain sentence and the ways on — "Try again" only where a retry can help, and
// "Back to start", so no such page is a dead end. The pages: a link the owner replaced
// (views/link-replaced.ts), a link without its key or with a broken one, a wrong key, a room that
// does not exist, a link that is not valid, a room that could not be loaded, an unknown address
// (views/not-found.ts), and a page opened without HTTPS (renderInsecurePage), where the start page
// cannot work either.
import { messageFor } from "../api/messages";
import { renderBrandMark } from "../ui/brand";
import { h, textButton } from "../ui/dom";

export type ErrorPageOpts = {
  title: string;
  text: string;
  // onRetry adds "Try again" as the first action. Leave it out when a retry cannot help.
  onRetry?: () => void;
  // actions are the page's own actions, placed before "Back to start".
  actions?: HTMLElement[];
  // onBack is "Back to start". Only a page that stands in for the whole app leaves it out.
  onBack?: () => void;
  // className is added to the box; backClassName to "Back to start".
  className?: string;
  backClassName?: string;
  // keepFocus leaves the focus where it is: for a page that takes the place of another one by itself.
  keepFocus?: boolean;
};

// renderBrandLine is the first line of a page outside a board.
export function renderBrandLine(): HTMLElement {
  return h("div", { class: "problem-brand" }, renderBrandMark(20), h("h1", {}, "Kanished"));
}

// renderErrorPage builds the page and returns its box; the caller puts it into the page. The
// first action takes the focus, so the way on is one key press away; one that removes something never does.
export function renderErrorPage(o: ErrorPageOpts): HTMLElement {
  const box = h("div", { class: o.className === undefined ? "problem-page" : `problem-page ${o.className}`, role: "alert" });
  box.append(
    renderBrandLine(),
    h("h2", {}, o.title),
    h("p", {}, o.text),
  );
  const actions = h("div", { class: "problem-actions" });
  if (o.onRetry !== undefined) {
    const { onRetry } = o;
    actions.append(textButton("Try again", "problem-retry secondary-button", () => onRetry()));
  }
  for (const action of o.actions ?? []) actions.append(action);
  if (o.onBack !== undefined) {
    const { onBack, backClassName } = o;
    actions.append(textButton("Back to start", `problem-back secondary-button${backClassName === undefined ? "" : ` ${backClassName}`}`, () => onBack()));
  }
  if (actions.childElementCount > 0) box.append(actions);
  const first = actions.querySelector<HTMLElement>("button:not(.link-replaced-remove)");
  queueMicrotask(() => {
    if (o.keepFocus !== true && first !== null && first.isConnected) first.focus();
  });
  return box;
}

// RoomProblem is what the page says when a room cannot be opened: the heading, the sentence and
// whether trying again can help.
export type RoomProblem = { title: string; text: string; retry: boolean };

// The failures that stay the same however often the link is opened. Each has its own heading and
// sentence; none offers "Try again".
const PERMANENT: Record<string, { title: string; text: string }> = {
  bad_link: { title: "This link is incomplete", text: "Copy the whole link, including the part after #, and open it again." },
  no_key: { title: "This link has no key", text: "Open this room with its whole link, including the part after #." },
  key_mismatch: { title: "This link's key does not match this room", text: "Ask for the link again and open all of it, including the part after #." },
  room_not_found: { title: "This room does not exist", text: "It may have been burned, or it expired after a time without activity." },
  unauthorized: { title: "This link is not valid", text: "It does not open this room — ask the owner for a new link." },
};

// roomProblem maps an error code (api/messages.ts, plus "no_key" for an address without a
// fragment) to the page's words. Every other code is a failure that can pass: the sentence is the
// code's plain-words message and the page offers "Try again".
export function roomProblem(code: string): RoomProblem {
  const permanent = PERMANENT[code];
  if (permanent !== undefined && Object.hasOwn(PERMANENT, code)) return { ...permanent, retry: false };
  return { title: "The room could not be opened", text: messageFor(code), retry: true };
}

// renderRoomProblem is the error page of a room that cannot be opened. onRetry is used only when
// a retry can help; a caller that knows its failure stays leaves it out. actions as in ErrorPageOpts; more is a
// sentence about them.
export function renderRoomProblem(code: string, o: { onRetry?: () => void; more?: string; actions?: HTMLElement[]; onBack: () => void }): HTMLElement {
  const p = roomProblem(code);
  return renderErrorPage({ title: p.title, text: `${p.text}${o.more ?? ""}`, onRetry: p.retry ? o.onRetry : undefined, actions: o.actions, onBack: o.onBack });
}

// canEncrypt says whether this browser page may encrypt at all. A browser gives WebCrypto only to
// a page opened over HTTPS or on the computer itself (localhost).
export function canEncrypt(): boolean {
  return (globalThis.crypto as Crypto | undefined)?.subtle !== undefined;
}

// renderInsecurePage is the page shown in place of the whole app when canEncrypt is false: no
// room could be created or read, and trying again would not change it.
export function renderInsecurePage(): HTMLElement {
  return renderErrorPage({
    title: "Kanished needs HTTPS",
    text:
      "This page was opened without HTTPS, so the browser does not offer the encryption that protects every room. " +
      "Open it at an address that starts with https://, or at http://localhost on the computer that runs the server.",
  });
}
