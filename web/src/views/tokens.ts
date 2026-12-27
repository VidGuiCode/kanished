// The API tokens page (P3-02, FR-TOKEN-01/02/05/06/07): a view inside the room, opened from the
// board header by an edit or owner link. It begins with the question which AI app to connect, and the connected ones
// follow (views/ai-access.ts). Its private way creates a local token (name, rights) and shows it once with a
// copy button and the setup line. Below, the page lists the room's other tokens and revokes them: an AI app that
// this browser manages stands once on the page, among the connected apps (P3-FIX-10).
// Every new token also joins the board as an agent member.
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
import { ApiClient, ApiError, isNotFound } from "../api/client";
import type { TokenInfo } from "../api/client";
import { errorCode, errorText, messageFor, rateLimitText } from "../api/messages";
import { importKey, open, seal } from "../crypto/aead";
import { hashSecret, newId, newSecret } from "../crypto/secrets";
import { formatToken } from "../crypto/token";
import { T_MEMBER_JOINED } from "../model/types";
import { encodeUtf8, isObject, wellFormed } from "../model/json";
import { codePoints, trimName } from "../model/validate";
import type { RoomSession } from "../room/session";
import { announce, announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { clear, h, nextId, textButton } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { focusOr, nothingFocused } from "../ui/focus-keep";
import { onEnter, onEscape } from "../ui/keys";
import { inlineError, renderEmpty, renderError, renderLoading } from "../ui/states";
import { formatDateTime } from "../ui/time";
import { appTokens } from "../device/ai";
import { KIND_TEXT } from "./members";
import { renderTokenOnce } from "./token-once";
import { radioLabel } from "./ai-ways";
import { renderAiAccess } from "./ai-access";
import { localSnippet } from "./snippets";
import type { TokenOnce } from "./token-once";

export const MAX_TOKEN_NAME = 40; // code points: the name is also the token's member name (§4.3)
export const TOKEN_NAME_ERROR = "Give the token a name (up to 40 characters).";
export const UNREADABLE_TOKEN_NAME = "(name could not be read)";
export const MEMBER_NOT_ADDED = "The token works, but it could not be added as a member of the room.";

const RIGHTS_TEXT: Record<TokenInfo["rights"], string> = { read: "Read only", edit: "Read and edit" };

// tokenName decrypts the name of a token (PROTOCOL.md §9: purpose token-name, plaintext
// {"name":"…"}). Any failure — a blob that does not decrypt, text that is not JSON, a name that is
// not a string — gives UNREADABLE_TOKEN_NAME; it never throws.
export async function tokenName(key: CryptoKey, roomId: string, nameBlob: string): Promise<string> {
  try {
    const plain = await open(key, roomId, "token-name", nameBlob);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (isObject(parsed) && typeof parsed.name === "string" && parsed.name) return parsed.name;
  } catch {
    // Not readable with this room key: the row still shows, with the fallback name.
  }
  return UNREADABLE_TOKEN_NAME;
}

// CreateTokenInput is what the create form holds.
export type CreateTokenInput = { name: string; rights: "read" | "edit" };

// CreateTokenResult is the outcome of createTokenFlow. On success it carries the token string
// (shown once) and whether the token joined the board as a member; addMember sends the same
// member event again and never creates a second token. A refusal names the place of its message:
// the name field or the form.
export type CreateTokenResult =
  | { ok: true; token: string; tokenId: string; name: string; memberAdded: boolean; addMember: () => Promise<boolean> }
  | { ok: false; field: "name" | "form"; message: string; retry?: boolean };

// createTokenFlow creates one local API token (PROTOCOL.md §6.1, §9): a fresh secret whose hash goes
// to the server, the name sealed with the room key, then member.joined for "tok_<tokenId>" and the
// token string for origin. The secret is wiped as soon as the string is built.
export async function createTokenFlow(
  session: RoomSession,
  api: ApiClient,
  input: CreateTokenInput,
  origin: string = location.origin,
): Promise<CreateTokenResult> {
  const name = wellFormed(trimName(input.name)); // sealed here, not by session.send
  if (!name || codePoints(name) > MAX_TOKEN_NAME) return { ok: false, field: "name", message: TOKEN_NAME_ERROR };
  const secret = newSecret();
  let tokenId: string;
  try {
    const key = await importKey(session.link.key);
    const secretHash = await hashSecret(secret);
    const nameBlob = await seal(key, session.roomId, "token-name", encodeUtf8(JSON.stringify({ name })));
    ({ tokenId } = await api.createToken(session.roomId, { secretHash, kind: "local", rights: input.rights, nameBlob }));
  } catch (err) {
    secret.fill(0);
    const wait = rateLimitText(err);
    if (wait !== null) return { ok: false, field: "form", message: wait, retry: true };
    // Only these server sentences name the required role or the configured token limit.
    const message = err instanceof ApiError && (err.code === "forbidden" || err.code === "token_limit_reached") && err.message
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
  const token = formatToken({ kind: "local", url: origin, roomId: session.roomId, tokenId, secret, key: session.link.key });
  secret.fill(0);
  return { ok: true, token, tokenId, name, memberAdded, addMember };
}

export const LEAVE_TITLE = "Did you copy the token?";
export const LEAVE_MESSAGE = "It is not shown again.";
// The same step away while the server still makes the token (P2-FIX-53).
export const LEAVE_CREATING_TITLE = "Leave before the token is shown?";
export const LEAVE_CREATING_MESSAGE =
  "The token is still being created. If you leave now, you never see it and have to revoke it in the list.";
export const LEAVE_CREATING_AI_MESSAGE =
  "The token is still being created. If you leave now, you never see it. You can make a new one here later.";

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
// is "Back to board"; onCode opens the page of the personal code.
export function renderTokensView(root: HTMLElement, session: RoomSession, api: ApiClient, onBack: () => void, onCode?: () => void): TokensView {
  clear(root);
  const id = nextId("tokens");
  let closed = false;
  // The room key as a WebCrypto key, imported once for the names in the list.
  let roomKey: Promise<CryptoKey> | null = null;
  const key = (): Promise<CryptoKey> => (roomKey ??= importKey(session.link.key));

  const title = h("h2", { id: `${id}-title`, class: "tokens-title", tabindex: "-1" }, "Connect an AI app");
  const back = textButton("Back to board", "tokens-back secondary-button", () => leave());
  const memberSlot = h("div", "tokens-member-slot");
  const createSlot = h("div");
  const bridge = h("div", "ai-home", memberSlot, createSlot);
  const listSlot = h("div", "tokens-list-slot");
  const lead = h(
    "p",
    "tokens-lead",
    "Let AI apps read and change this board. Each one appears as a member of the room.",
  );
  // While an AI app is being connected, its steps are alone on the page.
  const local = h(
    "div",
    "tokens-local",
    h("h3", "tokens-list-title", "Active tokens"),
    listSlot,
  );
  const ai = renderAiAccess(session, {
    local: bridge,
    onCode,
    onRead: () => drawList(),
    onStep: (active) => {
      local.hidden = active;
      lead.hidden = active;
    },
    onChanged: () => {
      void session.checkTokens();
      void loadList(false);
    },
  });
  const page = h(
    "section",
    { class: "tokens-page", "aria-labelledby": title.id },
    h("div", "tokens-head", title, back),
    lead,
    ai.el,
    local,
  );
  root.append(page);
  // Escape leaves the page like "Back to board". A dialog, a menu and a side panel take the key
  // before it gets here, and they are not inside the page.
  onEscape(page, () => leave());

  // ---- The create form -------------------------------------------------------------------------
  const nameInput = h("input", { type: "text", id: `${id}-name`, class: "token-name-input", autocomplete: "off" });
  const nameSlot = { message: "" };
  const formSlot = { message: "" };
  const nameErr = fieldError(nameSlot, nameInput);
  const formErr = fieldError(formSlot);

  const right = (value: "read" | "edit"): HTMLInputElement => h("input", { type: "radio", name: `${id}-rights`, value });
  const [rightsRead, rightsEdit] = [right("read"), right("edit")];
  rightsEdit.checked = true;
  const create = textButton("Create token", "token-create", () => void submit());
  const form = h(
    "div",
    "token-form panel-form",
    h("h3", "token-form-title", "New local token"),
    h("label", { class: "field-label", for: nameInput.id }, "Name"),
    nameInput,
    nameErr.el,
    h(
      "fieldset",
      "token-choice token-choice-rights",
      h("legend", "field-label", "Rights"),
      radioLabel(rightsRead, RIGHTS_TEXT.read),
      radioLabel(rightsEdit, RIGHTS_TEXT.edit),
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
      rights: rightsRead.checked ? "read" : "edit",
    };
    creating = true;
    ai.lock(true);
    givenUp = false;
    create.disabled = true;
    create.textContent = "Creating…";
    const result = await createTokenFlow(session, api, input);
    creating = false;
    ai.lock(result.ok); // until Done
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
    // The form starts over for the next token: no name, and the default choice again.
    nameErr.clear();
    nameInput.value = "";
    rightsEdit.checked = true;
    showOnce(result.token, input.rights);
    if (!result.memberAdded) showMemberRetry(result.addMember);
    void loadList(false);
  };
  onEnter(nameInput, () => void submit());
  createSlot.append(form);

  // showMemberRetry shows the one case where a token exists without its board member: the member
  // event was refused. Retry sends the same event again; a second token is never created.
  function showMemberRetry(addMember: () => Promise<boolean>): void {
    const retry = textButton("Retry", "token-member-retry secondary-button compact-button", () => {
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
        if (nothingFocused()) (ok ? title : retry).focus(); // it lost the focus while it was disabled
      });
    });
    memberSlot.replaceChildren(h("p", "token-member-note", `${MEMBER_NOT_ADDED} `, retry));
    announceAlert(MEMBER_NOT_ADDED);
  }

  // ---- The token, shown once -------------------------------------------------------------------
  // once is the open "Copy your token now" panel.
  let once: TokenOnce | null = null;

  // endOnce hides the token and brings the form back.
  function endOnce(): void {
    if (!once) return;
    once.wipe();
    once = null;
    ai.lock(false);
    createSlot.append(form);
  }

  // leave: see TokensView. One question at a time, whatever asks.
  let asking = false;
  const holdsToken = (): boolean => once !== null || (creating && !givenUp) || ai.holds() !== null;
  function leave(then: () => void = onBack): void {
    if (closed) return;
    if (!holdsToken()) {
      then();
      return;
    }
    if (asking) return;
    asking = true;
    const shown = once !== null || ai.holds() === "token";
    const creatingText = ai.holds() === "making" ? LEAVE_CREATING_AI_MESSAGE : LEAVE_CREATING_MESSAGE;
    void confirmDialog({
      title: shown ? LEAVE_TITLE : LEAVE_CREATING_TITLE,
      message: shown ? LEAVE_MESSAGE : creatingText,
      confirmLabel: "Leave",
      cancelLabel: shown ? "Go back to the token" : "Stay",
      danger: true, // starts on "Go back to the token": one Enter loses nothing
    }).then((yes) => {
      asking = false;
      if (closed) return;
      if (!yes) {
        if (ai.holds() === "token") ai.focusToken();
        else once?.focusCopy();
        return;
      }
      givenUp = creating;
      endOnce();
      ai.giveUp();
      then();
    });
  }

  // showOnce replaces the form with the "Copy your token now" panel until Done is pressed.
  function showOnce(token: string, rights: "read" | "edit"): void {
    once?.wipe();
    once = renderTokenOnce({
      token,
      lead: `It is shown only once. Anyone with this token can ${rights === "read" ? "read" : "read and change"} this board.`,
      snippets: [localSnippet(token, ai.kind())],
      onDone: () => {
        endOnce();
        focusOr(back, () => title); // a phone hides "Back to board": the arrow in the bar does it
      },
    });
    form.remove();
    createSlot.append(once.el);
    once.focusTitle();
  }

  // ---- The list --------------------------------------------------------------------------------
  let listRun = 0;
  let rows: { info: TokenInfo; name: string }[] = [];
  const active = ({ info }: { info: TokenInfo }): boolean => !session.isRevoked(`tok_${info.tokenId}`);
  let listShown = false; // rows or the empty line are on the page (a refresh keeps them meanwhile)
  // Revoke and its error line, by token id. A refresh makes the rows new but keeps these two: the question may be
  // open or the request on its way, and its failure has to show in the row that is on the page (P3-REVIEW).
  const actions = new Map<string, HTMLElement[]>();

  // loadList reads the tokens and builds the rows. The first load shows the loading state; a
  // refresh after a create or a revoke keeps the rows until the new ones are there. asked: the person
  // waits for the list, so a failure gives the focus to its Try again. A refresh leaves it alone.
  async function loadList(asked: boolean): Promise<void> {
    const run = ++listRun;
    const pressed = !listShown && listSlot.contains(document.activeElement); // Try again, which goes now
    if (!listShown) {
      listSlot.replaceChildren(renderLoading("Loading the tokens…"));
    }
    try {
      const tokens = await api.listTokens(session.roomId);
      const k = await key();
      const read = await Promise.all(tokens.map(async (info) => ({ info, name: await tokenName(k, session.roomId, info.nameBlob) })));
      if (closed || run !== listRun) return;
      rows = read.filter(active); // the answer can be older than a revoke
    } catch (err) {
      if (closed || run !== listRun) return;
      listShown = false;
      const inside = listSlot.contains(document.activeElement);
      listSlot.replaceChildren(renderError(err, () => void loadList(true), asked || pressed || inside));
      return;
    }
    listShown = true;
    drawList(pressed);
  }

  // drawList builds the rows. A token of an app that stands among the connected ones is left out.
  function drawList(pressed = false): void {
    if (closed || !listShown) return;
    const above = appTokens();
    const others = rows.filter(({ info }) => !above.has(info.tokenId));
    ai.setListed(others.some(({ info }) => info.kind === "web"));
    const focused = listSlot.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    listSlot.replaceChildren(
      others.length === 0 ? renderEmpty(above.size > 0 ? "No other tokens." : "No API tokens yet.") : h("ul", "token-list", ...others.map((row) => tokenRow(row.info, row.name))),
    );
    // A button that moved to its new row lost the focus. When it is gone, like Try again of the list, the heading has it.
    focused?.focus({ preventScroll: true });
    if ((pressed || focused) && nothingFocused()) title.focus();
  }

  // revokeActions builds the Revoke button of a token and the line for its error.
  // A web AI app is disconnected here as above, but from this board alone.
  function revokeActions(info: TokenInfo, name: string): HTMLElement[] {
    const isApp = info.kind === "web";
    const word = isApp ? "Disconnect" : "Revoke";
    const kind = isApp ? "AI app" : "token";
    const what = name === UNREADABLE_TOKEN_NAME ? `this ${kind}` : `the ${kind} “${name}”`;
    const revoke = textButton(word, "token-revoke danger-button compact-button", () => {
      // The question names the token once: in its title (P3-FIX-03).
      void confirmDialog({
        title: `${word} ${what}?`,
        message: isApp ? "The AI app can't open this board any more." : "AI apps that use it stop working at once.",
        confirmLabel: word,
        danger: true,
      }).then((yes) => {
        if (closed) return;
        if (yes) void doRevoke();
        else if (!revoke.isConnected) title.focus(); // the row went while the question was open
      });
    }, undefined, `${word} ${what}`);
    const problem = h("span", "token-row-error");
    const doRevoke = async (): Promise<void> => {
      clear(problem);
      revoke.disabled = true;
      revoke.textContent = isApp ? "Disconnecting…" : "Revoking…";
      try {
        await api.revokeToken(session.roomId, info.tokenId);
      } catch (err) {
        if (closed) return;
        // Already revoked from somewhere else: the list just has to catch up.
        if (!isNotFound(err)) {
          revoke.disabled = false;
          revoke.textContent = word;
          const message = errorText(err);
          const retry = textButton("Try again", "retry-button", () => void doRevoke());
          problem.append(inlineError(message), retry);
          announceAlert(message);
          // The button that was pressed was disabled or is gone. Without the focus on the page Escape does not leave it.
          if (nothingFocused() || document.activeElement === revoke) focusOr(retry, () => title);
          return;
        }
      }
      session.tokenRevoked(info.tokenId); // the agent of this token is "(revoked)" from now on (P2-FIX-36)
      if (closed) return;
      actions.delete(info.tokenId);
      // The row goes with the refresh; the heading takes the focus its button had.
      title.focus();
      announce(`The ${kind} “${name}” ${isApp ? "is disconnected" : "was revoked"}.`);
      void loadList(false);
      if (isApp) ai.refresh();
    };
    return [revoke, problem];
  }

  // tokenRow builds one row: name, kind, rights, created, last used and Revoke.
  function tokenRow(info: TokenInfo, name: string): HTMLElement {
    const own = actions.get(info.tokenId) ?? revokeActions(info, name);
    actions.set(info.tokenId, own);
    return h(
      "li",
      { class: "token-row", "data-token-id": info.tokenId },
      h(
        "div",
        "token-row-main",
        h("span", "token-row-name", name),
        h(
          "span",
          {},
          h("span", "token-row-kind", KIND_TEXT[info.kind]),
          " · ",
          h("span", "token-row-rights", RIGHTS_TEXT[info.rights]),
        ),
        h(
          "span",
          "token-row-dates",
          h("span", "token-row-created", `Created: ${formatDateTime(info.createdAt)}`),
          h("span", "token-row-used", `Last used: ${info.lastUsedAt === null ? "Never" : formatDateTime(info.lastUsedAt)}`),
        ),
      ),
      ...own,
    );
  }

  // A token can be revoked while the page is open, but not by it: in the Share dialog over the page, together with a
  // link. When the session knows of a revoke, the row goes (P5-FIX-06).
  const unsubscribe = session.subscribe(() => {
    if (rows.every(active)) return;
    rows = rows.filter(active);
    drawList();
  });

  void loadList(true);
  // The page replaced the board: its heading takes the focus, so a screen reader says where it is.
  queueMicrotask(() => {
    if (!closed && title.isConnected) title.focus();
  });

  const cleanup = (): void => {
    closed = true;
    unsubscribe();
    once?.wipe();
    once = null;
    ai.close();
    clear(root);
  };
  return Object.assign(cleanup, { leave, holdsToken });
}
