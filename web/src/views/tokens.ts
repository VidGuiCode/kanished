// The API tokens page (P3-02, FR-TOKEN-01/02/05/06/07): a view inside the room, opened from the
// board header by an edit or owner link. It creates a token (name, rights, kind — the web connector
// kind for the owner only, OQ-08), shows it once with copy buttons and setup lines, lists the
// room's tokens and revokes them. Every new token also joins the board as an agent member.
//
// The token secret is made in this browser and only its hash is sent. The token string exists in
// this view's memory and in the "Copy your token now" panel until "Done" is pressed: it is never
// stored, logged or put in a URL (hard rule 10).
//
// Nothing here is rebuilt on a board change: the page is built once and each part is written when
// its own data changes, so typing, the shown token and the focus stay where they are.
//
// Leaving the page while the token is on screen asks first (P3-FIX-03): the token cannot be shown
// again. Every way out goes through the view's leave(): "Back to board", Escape, and — through the
// board — the browser's Back button and "Rooms".
import { ApiClient, ApiError } from "../api/client";
import type { TokenInfo } from "../api/client";
import { errorCode, messageFor, rateLimitText } from "../api/messages";
import { importKey, open, seal } from "../crypto/aead";
import { hashSecret, newId, newSecret } from "../crypto/secrets";
import { formatToken } from "../crypto/token";
import { T_MEMBER_JOINED } from "../model/types";
import { wellFormed } from "../model/json";
import { codePoints, trimAscii } from "../model/validate";
import type { RoomSession } from "../room/session";
import { announce, announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { clear, h } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { focusOr, nothingFocused } from "../ui/focus-keep";
import { renderEmpty, renderError, renderLoading } from "../ui/states";
import { formatDateTime } from "../ui/time";
import { snippetsFor } from "./snippets";

export const MAX_TOKEN_NAME = 40; // code points: the name is also the token's member name (§4.3)
export const TOKEN_NAME_ERROR = "Give the token a name (up to 40 characters).";
export const UNREADABLE_TOKEN_NAME = "(name could not be read)";
export const WEB_TRADE_OFF = "The server decrypts this room in memory while it answers this AI app.";
export const WEB_OWNER_ONLY = "Only the owner can create a web connector token.";
export const MEMBER_NOT_ADDED = "The token works, but it could not be added as a member of the room.";
const COPY_HINT = "Press Ctrl+C (or ⌘C) to copy.";

const KIND_TEXT: Record<TokenInfo["kind"], string> = { local: "Local", web: "Web connector" };
const RIGHTS_TEXT: Record<TokenInfo["rights"], string> = { read: "Read only", edit: "Read and edit" };

// Each view gets its own id prefix, so two of them never repeat an id.
let viewSeq = 0;

// tokenName decrypts the name of a token (PROTOCOL.md §9: purpose token-name, plaintext
// {"name":"…"}). Any failure — a blob that does not decrypt, text that is not JSON, a name that is
// not a string — gives UNREADABLE_TOKEN_NAME; it never throws.
export async function tokenName(key: CryptoKey, roomId: string, nameBlob: string): Promise<string> {
  try {
    const plain = await open(key, roomId, "token-name", nameBlob);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const name = (parsed as Record<string, unknown>).name;
      if (typeof name === "string" && name !== "") return name;
    }
  } catch {
    // Not readable with this room key: the row still shows, with the fallback name.
  }
  return UNREADABLE_TOKEN_NAME;
}

// CreateTokenInput is what the create form holds.
export type CreateTokenInput = { name: string; kind: "local" | "web"; rights: "read" | "edit" };

// CreateTokenResult is the outcome of createTokenFlow. On success it carries the token string
// (shown once) and whether the token joined the board as a member; addMember sends the same
// member event again and never creates a second token. A refusal names the place of its message:
// the name field or the form.
export type CreateTokenResult =
  | { ok: true; token: string; tokenId: string; name: string; memberAdded: boolean; addMember: () => Promise<boolean> }
  | { ok: false; field: "name" | "form"; message: string; retry?: boolean };

// createTokenFlow creates one API token (PROTOCOL.md §6.1, §9): a fresh secret whose hash goes to
// the server, the name sealed with the room key, then member.joined for "tok_<tokenId>" and the
// token string for origin. The secret is wiped as soon as the string is built.
export async function createTokenFlow(
  session: RoomSession,
  api: ApiClient,
  input: CreateTokenInput,
  origin: string = location.origin,
): Promise<CreateTokenResult> {
  const name = wellFormed(trimAscii(input.name)); // sealed here, not by session.send
  if (name === "" || codePoints(name) > MAX_TOKEN_NAME) return { ok: false, field: "name", message: TOKEN_NAME_ERROR };
  const secret = newSecret();
  let tokenId: string;
  try {
    const key = await importKey(session.link.key);
    const secretHash = await hashSecret(secret);
    const nameBlob = await seal(key, session.roomId, "token-name", new TextEncoder().encode(JSON.stringify({ name })));
    ({ tokenId } = await api.createToken(session.roomId, { secretHash, kind: input.kind, rights: input.rights, nameBlob }));
  } catch (err) {
    secret.fill(0);
    const wait = rateLimitText(err);
    if (wait !== null) return { ok: false, field: "form", message: wait, retry: true };
    // Only these server sentences name the required role or the configured token limit.
    const message = err instanceof ApiError && (err.code === "forbidden" || err.code === "token_limit_reached") && err.message !== ""
      ? err.message
      : messageFor(errorCode(err));
    return { ok: false, field: "form", message };
  }
  // One event id for the first send and every retry, so a retry can never add a second member.
  const eventId = newId(16);
  const addMember = async (): Promise<boolean> => {
    try {
      const res = await session.send(T_MEMBER_JOINED, { memberId: `tok_${tokenId}`, name, kind: "agent" }, eventId);
      return res.ok;
    } catch {
      return false;
    }
  };
  const memberAdded = await addMember();
  const token = formatToken({ kind: input.kind, url: origin, roomId: session.roomId, tokenId, secret, key: session.link.key });
  secret.fill(0);
  return { ok: true, token, tokenId, name, memberAdded, addMember };
}

export const LEAVE_TITLE = "Did you copy the token?";
export const LEAVE_MESSAGE = "It is not shown again.";
// The same step away while the server still makes the token (P2-FIX-53).
export const LEAVE_CREATING_TITLE = "Leave before the token is shown?";
export const LEAVE_CREATING_MESSAGE =
  "The token is still being created. If you leave now, you never see it and have to revoke it in the list.";

// TokensView is what renderTokensView returns: the cleanup function of the page, with the two
// questions the board has for it.
export type TokensView = {
  (): void;
  // leave is "the user wants to go": it runs then (default: onBack) at once, or — while a token
  // is on screen or being created — after the user answered "Leave" to the question. "Go back to
  // the token" and "Stay" keep the page and run nothing.
  leave(then?: () => void): void;
  // holdsToken is true while the "Copy your token now" panel is on screen, and before that while
  // the token is being created.
  holdsToken(): boolean;
};

// renderTokensView renders the API tokens page into root and returns its cleanup function. onBack
// is "Back to board".
export function renderTokensView(root: HTMLElement, session: RoomSession, api: ApiClient, onBack: () => void): TokensView {
  clear(root);
  const id = `tokens-${++viewSeq}`;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // The room key as a WebCrypto key, imported once for the names in the list.
  let roomKey: Promise<CryptoKey> | null = null;
  const key = (): Promise<CryptoKey> => (roomKey ??= importKey(session.link.key));

  const title = h("h2", { id: `${id}-title`, class: "tokens-title", tabindex: "-1" }, "API tokens");
  const back = h("button", { type: "button", class: "tokens-back secondary-button" }, "Back to board");
  back.addEventListener("click", () => leave());
  const memberSlot = h("div", { class: "tokens-member-slot" });
  const createSlot = h("div", { class: "tokens-create-slot" });
  const listSlot = h("div", { class: "tokens-list-slot" });
  const page = h(
    "section",
    { class: "tokens-page", "aria-labelledby": title.id },
    h("div", { class: "tokens-head" }, title, back),
    h(
      "p",
      { class: "tokens-lead" },
      "API tokens let AI apps read and change this board through MCP. Each token appears as a member of the room.",
    ),
    // One way first, so nobody has to choose before they know the choices (P3-FIX-03).
    h(
      "div",
      { class: "tokens-recommended" },
      h("h3", { class: "tokens-recommended-title" }, "Recommended: Claude Code with the local bridge"),
      h("p", {}, "Create a local token below, then run the line it shows in a terminal. The room key stays on your computer."),
      h(
        "p",
        { class: "hint tokens-program" },
        "The line needs the ",
        h("code", {}, "kanished"),
        " program, which is built from Kanished's source code: see “The kanished program” in the README.",
      ),
    ),
    memberSlot,
    createSlot,
    h("h3", { class: "tokens-list-title" }, "Active tokens"),
    listSlot,
  );
  root.append(page);
  // Escape leaves the page like "Back to board". A dialog, a menu and a side panel take the key
  // before it gets here, and they are not inside the page.
  page.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.defaultPrevented) return;
    ev.preventDefault();
    leave();
  });

  // ---- The create form -------------------------------------------------------------------------
  const nameInput = h("input", { type: "text", id: `${id}-name`, class: "token-name-input", autocomplete: "off" });
  const nameSlot = { message: "" };
  const formSlot = { message: "" };
  const nameErr = fieldError(nameSlot, nameInput);
  const formErr = fieldError(formSlot);

  // radio builds one choice. The words before " — " are the choice, the rest explains it; together
  // they are the label's text.
  const radio = (group: string, value: string, label: string, checked: boolean): { input: HTMLInputElement; label: HTMLElement } => {
    const input = h("input", { type: "radio", name: `${id}-${group}`, value });
    input.checked = checked;
    const cut = label.indexOf(" — ");
    const text =
      cut < 0
        ? [h("span", { class: "token-option-name" }, label)]
        : [h("span", { class: "token-option-name" }, label.slice(0, cut)), h("span", { class: "token-option-detail" }, label.slice(cut))];
    return { input, label: h("label", { class: "token-option" }, input, h("span", { class: "token-option-text" }, ...text)) };
  };
  const rightsRead = radio("rights", "read", "Read only", false);
  const rightsEdit = radio("rights", "edit", "Read and edit", true);
  const kindLocal = radio("kind", "local", "Local — used with the kanished bridge; the server never sees the room key", true);
  const kindWeb = radio("kind", "web", "Web connector — for claude.ai, Cursor and other apps that connect by URL", false);
  // The trade-off of a web connector token is on the page before one is created (FR-TOKEN-05).
  const tradeOff = h("p", { id: `${id}-trade-off`, class: "token-trade-off" }, WEB_TRADE_OFF);
  const webBox = h("div", { class: "token-option-box" }, kindWeb.label, tradeOff);
  if (session.role === "owner") {
    kindWeb.input.setAttribute("aria-describedby", tradeOff.id);
  } else {
    // OQ-08: only the owner creates a web connector token.
    const ownerOnly = h("p", { id: `${id}-owner-only`, class: "token-owner-only" }, WEB_OWNER_ONLY);
    kindWeb.input.disabled = true;
    kindWeb.input.setAttribute("aria-describedby", ownerOnly.id);
    webBox.classList.add("is-disabled");
    webBox.append(ownerOnly);
  }
  const create = h("button", { type: "button", class: "token-create" }, "Create token");
  const form = h(
    "div",
    { class: "token-form panel-form" },
    h("h3", { class: "token-form-title" }, "New token"),
    h("label", { class: "field-label", for: nameInput.id }, "Name"),
    nameInput,
    nameErr.el,
    h(
      "fieldset",
      { class: "token-choice token-choice-rights" },
      h("legend", { class: "field-label" }, "Rights"),
      rightsRead.label,
      rightsEdit.label,
    ),
    h(
      "fieldset",
      { class: "token-choice token-choice-kind" },
      h("legend", { class: "field-label" }, "Kind"),
      h("div", { class: "token-option-box" }, kindLocal.label),
      webBox,
    ),
    formErr.el,
    create,
  );

  let creating = false;
  let givenUp = false; // the user agreed to leave without the token that is being created
  const submit = async (): Promise<void> => {
    if (creating) return;
    formErr.clear();
    const input: CreateTokenInput = {
      name: nameInput.value,
      kind: kindWeb.input.checked && !kindWeb.input.disabled ? "web" : "local",
      rights: rightsRead.input.checked ? "read" : "edit",
    };
    creating = true;
    givenUp = false;
    create.disabled = true;
    create.textContent = "Creating…";
    const result = await createTokenFlow(session, api, input);
    creating = false;
    create.disabled = false;
    create.textContent = "Create token";
    if (closed) return;
    if (!result.ok) {
      // The form keeps what was typed and chosen.
      if (result.field === "name") {
        nameErr.show(result.message);
        nameInput.focus();
      } else {
        formErr.show(result.message);
        if (result.retry) create.textContent = "Try again";
        if (nothingFocused()) create.focus(); // the button lost the focus while it was disabled
      }
      return;
    }
    // The form starts over for the next token: no name, and the default choices again, so a second
    // token is never a web connector token by leftover.
    nameErr.clear();
    nameInput.value = "";
    rightsEdit.input.checked = true;
    kindLocal.input.checked = true;
    showOnce(result.token, input.kind, input.rights);
    if (!result.memberAdded) showMemberRetry(result.addMember);
    void loadList();
  };
  create.addEventListener("click", () => void submit());
  nameInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void submit();
    }
  });
  createSlot.append(form);

  // showMemberRetry shows the one case where a token exists without its board member: the member
  // event was refused. Retry sends the same event again; a second token is never created.
  function showMemberRetry(addMember: () => Promise<boolean>): void {
    clear(memberSlot);
    const retry = h("button", { type: "button", class: "token-member-retry secondary-button compact-button" }, "Retry");
    retry.addEventListener("click", () => {
      retry.disabled = true;
      void addMember().then((ok) => {
        if (closed) return;
        retry.disabled = false;
        if (ok) {
          clear(memberSlot);
          announce("The token was added as a member of the room.");
        } else {
          announceAlert(MEMBER_NOT_ADDED);
        }
      });
    });
    memberSlot.append(h("p", { class: "token-member-note" }, `${MEMBER_NOT_ADDED} `, retry));
    announceAlert(MEMBER_NOT_ADDED);
  }

  // ---- The token, shown once -------------------------------------------------------------------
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

  // hideOnce is set while the "Copy your token now" panel is open; it removes every copy of the
  // token from this view and from the page.
  let hideOnce: (() => void) | null = null;
  // focusToken puts the focus on the shown token's Copy button.
  let focusToken: (() => void) | null = null;

  // endOnce hides the token and brings the form back.
  function endOnce(): void {
    hideOnce?.();
    createSlot.append(form);
  }

  // leave: see TokensView. One question at a time, whatever asks.
  let asking = false;
  const holdsToken = (): boolean => hideOnce !== null || (creating && !givenUp);
  function leave(then: () => void = onBack): void {
    if (closed) return;
    if (!holdsToken()) {
      then();
      return;
    }
    if (asking) return;
    asking = true;
    const shown = hideOnce !== null;
    void confirmDialog({
      title: shown ? LEAVE_TITLE : LEAVE_CREATING_TITLE,
      message: shown ? LEAVE_MESSAGE : LEAVE_CREATING_MESSAGE,
      confirmLabel: "Leave",
      cancelLabel: shown ? "Go back to the token" : "Stay",
      danger: true, // starts on "Go back to the token": one Enter loses nothing
    }).then(
      (yes) => {
        asking = false;
        if (closed) return;
        if (!yes) {
          focusToken?.();
          return;
        }
        givenUp = creating;
        endOnce();
        then();
      },
      () => {
        asking = false;
      },
    );
  }

  // showOnce replaces the form with the "Copy your token now" panel until Done is pressed.
  function showOnce(tokenString: string, kind: "local" | "web", rights: "read" | "edit"): void {
    hideOnce?.();
    let token = tokenString;
    let snippets = snippetsFor(kind, token, location.origin);
    const heading = h("h3", { id: `${id}-once-title`, class: "token-once-title", tabindex: "-1" }, "Copy your token now");
    const field = h("input", { type: "text", readonly: true, class: "token-value", "aria-label": "API token", spellcheck: "false" });
    field.value = token;
    field.addEventListener("focus", () => field.select());
    const fieldCopy = copyButton("Copy the token", () => token, field);
    const panel = h(
      "section",
      { class: "token-once", "aria-labelledby": heading.id },
      heading,
      h(
        "p",
        { class: "token-once-lead" },
        `It is shown only once. Anyone with this token can ${rights === "read" ? "read" : "read and change"} this board.`,
      ),
      h("div", { class: "token-once-field" }, field, fieldCopy.button),
      fieldCopy.note,
    );
    const pres: HTMLElement[] = [];
    snippets.forEach((snippet, i) => {
      const pre = h("pre", { class: "token-snippet-text", tabindex: "0" });
      fillSnippet(pre, snippet.text);
      pres.push(pre);
      const copy = copyButton(snippet.copyLabel ?? `Copy: ${snippet.title}`, () => snippets[i]?.text ?? "", pre);
      const block = h(
        "div",
        { class: "token-snippet" },
        h("div", { class: "token-snippet-head" }, h("h4", { class: "token-snippet-title" }, snippet.title), copy.button),
      );
      if (snippet.steps !== undefined) {
        const steps = h("ol", { class: "token-snippet-steps" });
        for (const step of snippet.steps) steps.append(h("li", {}, step));
        block.append(steps);
      }
      block.append(pre, copy.note);
      if (snippet.note !== undefined) block.append(h("p", { class: "hint token-snippet-note" }, snippet.note));
      panel.append(block);
    });
    const done = h("button", { type: "button", class: "token-done" }, "Done — I copied it");
    panel.append(done);
    hideOnce = () => {
      hideOnce = null;
      // Nothing keeps the token: the variables are emptied, the nodes that showed it are emptied
      // and removed, and the form comes back.
      focusToken = null;
      token = "";
      snippets = [];
      field.value = "";
      for (const pre of pres) pre.textContent = "";
      panel.remove();
    };
    focusToken = () => fieldCopy.button.focus();
    done.addEventListener("click", () => {
      endOnce();
      focusOr(back, () => title); // a phone hides "Back to board": the arrow in the bar does it
      announce("The token is hidden. It is not shown again.");
    });
    form.remove();
    createSlot.append(panel);
    heading.focus();
  }

  // ---- The list --------------------------------------------------------------------------------
  let listRun = 0;
  let listShown = false; // rows or the empty line are on the page (a refresh keeps them meanwhile)

  // loadList reads the tokens and builds the rows. The first load shows the loading state; a
  // refresh after a create or a revoke keeps the rows until the new ones are there.
  async function loadList(): Promise<void> {
    const run = ++listRun;
    if (!listShown) {
      clear(listSlot);
      listSlot.append(renderLoading("Loading the tokens…"));
    }
    let rows: { info: TokenInfo; name: string }[];
    try {
      const tokens = await api.listTokens(session.roomId);
      const k = await key();
      rows = await Promise.all(tokens.map(async (info) => ({ info, name: await tokenName(k, session.roomId, info.nameBlob) })));
    } catch (err) {
      if (closed || run !== listRun) return;
      listShown = false;
      clear(listSlot);
      listSlot.append(renderError(err, () => void loadList()));
      return;
    }
    if (closed || run !== listRun) return;
    listShown = true;
    clear(listSlot);
    if (rows.length === 0) {
      listSlot.append(renderEmpty("No API tokens yet."));
      return;
    }
    const list = h("ul", { class: "token-list" });
    for (const row of rows) list.append(tokenRow(row.info, row.name));
    listSlot.append(list);
  }

  // tokenRow builds one row: name, kind, rights, created, last used and Revoke.
  function tokenRow(info: TokenInfo, name: string): HTMLElement {
    const revoke = h(
      "button",
      { type: "button", class: "token-revoke danger-button compact-button", "aria-label": `Revoke the token “${name}”` },
      "Revoke",
    );
    const problem = h("span", { class: "token-row-error" });
    const doRevoke = async (): Promise<void> => {
      clear(problem);
      revoke.disabled = true;
      revoke.textContent = "Revoking…";
      try {
        await api.revokeToken(session.roomId, info.tokenId);
      } catch (err) {
        if (closed) return;
        // Already revoked from somewhere else: the list just has to catch up.
        if (!(err instanceof ApiError && err.status === 404 && err.code === "not_found")) {
          revoke.disabled = false;
          revoke.textContent = "Revoke";
          const message = rateLimitText(err) ?? messageFor(errorCode(err));
          const retry = h("button", { type: "button", class: "retry-button" }, "Try again");
          retry.addEventListener("click", () => void doRevoke());
          problem.append(h("span", { class: "state-error-inline" }, message), retry);
          announceAlert(message);
          return;
        }
      }
      void session.checkTokens(); // the agent of this token is "(revoked)" from now on (P2-FIX-36)
      if (closed) return;
      // The row goes with the refresh; the heading takes the focus its button had.
      title.focus();
      announce(`The token “${name}” was revoked.`);
      void loadList();
    };
    revoke.addEventListener("click", () => {
      void (async () => {
        let yes: boolean;
        try {
          // The question names the token once: in its title (P3-FIX-03).
          yes = await confirmDialog({
            title: name === UNREADABLE_TOKEN_NAME ? "Revoke this token?" : `Revoke the token “${name}”?`,
            message: "AI apps that use it stop working at once.",
            confirmLabel: "Revoke",
            danger: true,
          });
        } catch {
          return;
        }
        if (yes && !closed) await doRevoke();
      })();
    });
    return h(
      "li",
      { class: "token-row", "data-token-id": info.tokenId },
      h(
        "div",
        { class: "token-row-main" },
        h("span", { class: "token-row-name" }, name),
        h(
          "span",
          { class: "token-row-facts" },
          h("span", { class: "token-row-kind" }, KIND_TEXT[info.kind]),
          " · ",
          h("span", { class: "token-row-rights" }, RIGHTS_TEXT[info.rights]),
        ),
        h(
          "span",
          { class: "token-row-dates" },
          h("span", { class: "token-row-created" }, `Created: ${formatDateTime(info.createdAt)}`),
          h("span", { class: "token-row-used" }, `Last used: ${info.lastUsedAt === null ? "Never" : formatDateTime(info.lastUsedAt)}`),
        ),
      ),
      revoke,
      problem,
    );
  }

  void loadList();
  // The page replaced the board: its heading takes the focus, so a screen reader says where it is.
  queueMicrotask(() => {
    if (!closed && title.isConnected) title.focus();
  });

  const cleanup = (): void => {
    closed = true;
    hideOnce?.();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    clear(root);
  };
  return Object.assign(cleanup, { leave, holdsToken });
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
