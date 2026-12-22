// The Share dialog (P2-04, FR-LINK-07): at any time, the links this user may give out, each with
// Copy and a QR code, and — for the owner — a way to reset them (P2-18, FR-LINK-05). The owner
// rebuilds the join/view links from the owner secret with the derivation and the link versions,
// which the dialog asks the server for each time it opens (PROTOCOL.md §2); a member sees only the join link, a viewer only the view link.
// Link strings exist only in this dialog while it is open — never logged, never stored (the device
// record keeps only the link this device opened with), never in a URL query.
// A reset also names the API tokens that were created with the old link and offers to revoke them
// with it (P3-02, OQ-19).
import { ApiClient, ApiError } from "../api/client";
import { errorCode, messageFor, rateLimitText } from "../api/messages";
import { importKey } from "../crypto/aead";
import { formatLink } from "../crypto/link";
import { deriveLinkSecret, hashSecret } from "../crypto/secrets";
import type { DeviceRole, DeviceRoom } from "../device/rooms";
import type { RoomSession } from "../room/session";
import { clear, h } from "../ui/dom";
import { announce, announceAlert } from "../ui/announce";
import { openDialog } from "../ui/dialog";
import { qrSvg } from "../ui/qr";
import { renderError, renderLoading } from "../ui/states";
import { openOwnerKeyDialog } from "./owner-key";
import { tokenName } from "./tokens";

export interface ShareLink {
  role: "edit" | "view";
  link: string | null; // null = legacy Phase 1 room (link version 0): the original link still works
  reason?: "legacy";
}

// RESET_CONFIRM follows the OQ-19 decision: a reset also says what it cannot undo. The last
// sentence names what stays readable in plain words (P2-FIX-22).
export const RESET_CONFIRM =
  "The old link stops working at once. Everyone using it is disconnected and needs the new link. People who already opened the board can still read what their browser already shows.";

// TOKENS_NOT_CHECKED is the line a reset dialog gets when the token list could not be read; the
// reset itself still works.
export const TOKENS_NOT_CHECKED = "The API tokens could not be checked.";

// LINKS_NOT_CHECKED stands over the owner's links when the server could not be asked whether they
// are the current ones.
export const LINKS_NOT_CHECKED = "The links could not be checked. A link that was reset on another device does not work any more.";

// OldToken is one API token that was created with the link a reset replaces.
type OldToken = { tokenId: string; name: string };

// ResetChoice is the answer of the reset dialog: nothing, the reset alone, or the reset followed by
// revoking the listed tokens.
type ResetChoice = "cancel" | "reset" | "revoke";

// ResetRun is one answered reset question; every attempt after it belongs to the same run.
type ResetRun = {
  linkVersion: number; // the version of the link the question was about
  versionRead: boolean; // the server named that version right before the question
  mayBeStored: boolean; // an attempt got no clear answer: the server may have stored it
  tokens: OldToken[]; // the tokens of that link the question named
  tokensRead: boolean; // the token list could be read for the question
  revoke: boolean; // "Reset and revoke these"
};

// notNamed keeps the tokens that the question of the run did not name.
function notNamed(run: ResetRun, tokens: OldToken[]): OldToken[] {
  const named = new Set(run.tokens.map((t) => t.tokenId));
  return tokens.filter((t) => !named.has(t.tokenId));
}

const isConflict = (err: unknown): boolean => err instanceof ApiError && err.status === 409;

// oldTokensLine says which API tokens were created with the old link.
export function oldTokensLine(names: string[]): string {
  const count = names.length === 1 ? "1 API token was" : `${names.length} API tokens were`;
  return `${count} created with the old link: ${names.join(", ")}.`;
}

// askReset opens the reset dialog. Without tokens of the old link it is the plain question (Reset /
// Cancel), with the TOKENS_NOT_CHECKED line when the list could not be read. With tokens it names
// them and offers "Reset and revoke these" next to "Reset only". Escape and Cancel answer "cancel".
function askReset(role: "edit" | "view", old: OldToken[], checkFailed: boolean): Promise<ResetChoice> {
  return new Promise((resolve, reject) => {
    const cancel = h("button", { type: "button", class: "dialog-cancel" }, "Cancel");
    const confirm = h(
      "button",
      { type: "button", class: "dialog-confirm danger" },
      old.length > 0 ? "Reset and revoke these" : "Reset",
    );
    const actions = h("div", { class: "dialog-actions share-reset-actions" }, cancel);
    const body = h("div", { class: "dialog-body" }, h("p", {}, RESET_CONFIRM));
    let only: HTMLButtonElement | null = null;
    if (old.length > 0) {
      body.append(h("p", { class: "share-reset-tokens" }, oldTokensLine(old.map((t) => t.name))));
      only = h("button", { type: "button", class: "share-reset-only secondary-button" }, "Reset only");
      actions.append(only);
    } else if (checkFailed) {
      body.append(h("p", { class: "share-reset-unchecked" }, TOKENS_NOT_CHECKED));
    }
    actions.append(confirm);
    body.append(actions);
    let dialog: ReturnType<typeof openDialog>;
    const done = (choice: ResetChoice): void => {
      dialog.close();
      resolve(choice);
    };
    try {
      // A reset disconnects everyone who holds the link, so the question starts on Cancel
      // (P2-FIX-32).
      dialog = openDialog(`Reset the ${role === "edit" ? "join link" : "view link"}?`, body, cancel, () => done("cancel"));
    } catch (err) {
      reject(err);
      return;
    }
    cancel.addEventListener("click", () => done("cancel"));
    only?.addEventListener("click", () => done("reset"));
    confirm.addEventListener("click", () => done(old.length > 0 ? "revoke" : "reset"));
  });
}

// shareLinks builds the shareable links (pure apart from the HKDF derivation). The owner gets one
// entry per role, derived at the stored link version when it is ≥ 1, else a legacy entry; a member
// (edit) or viewer gets exactly their own link.
export async function shareLinks(o: {
  roomId: string;
  host: string;
  key: Uint8Array;
  role: DeviceRole;
  secret: Uint8Array;
  linkVersions?: { view: number; edit: number };
}): Promise<ShareLink[]> {
  if (o.role === "owner") {
    if (o.linkVersions === undefined) throw new Error("linkVersions missing for the owner");
    const out: ShareLink[] = [];
    for (const role of ["edit", "view"] as const) {
      const v = o.linkVersions[role];
      if (v >= 1) {
        out.push({
          role,
          link: formatLink({ host: o.host, roomId: o.roomId, key: o.key, secret: await deriveLinkSecret(o.secret, role, v) }),
        });
      } else {
        out.push({ role, link: null, reason: "legacy" });
      }
    }
    return out;
  }
  return [{ role: o.role === "view" ? "view" : "edit", link: formatLink({ host: o.host, roomId: o.roomId, key: o.key, secret: o.secret }) }];
}

// openShareDialog opens the Share dialog for the session's role. onOwnerKeySaved fires when the
// owner saved the owner key from the "Owner key…" dialog (the caller updates the device record and
// the reminder). api is a testing seam; the dialog builds its own client from the session's link.
export async function openShareDialog(
  session: RoomSession,
  o: { device: DeviceRoom | null; onOwnerKeySaved?: () => void; api?: ApiClient },
): Promise<void> {
  const api = o.api ?? new ApiClient({ secret: session.link.secret });
  // refreshVersions reads the stored link versions from the server into the session, which keeps
  // them for the next dialog. Without them the rows would show links that were reset meanwhile, in
  // this page or on another device.
  async function refreshVersions(): Promise<void> {
    const { linkVersions } = await api.getRoom(session.roomId);
    if (linkVersions === undefined) return;
    session.setLinkVersions(linkVersions);
    unchecked = false;
  }
  const body = h("div", { class: "dialog-body share-dialog" });
  const closeBtn = h("button", { type: "button", class: "dialog-cancel share-close" }, "Close");
  // unchecked: the server did not answer yet, so the rows show the last known links.
  let unchecked = false;
  // What happened to the tokens of a reset link. The box outlives the rebuilt rows and is written
  // only when its state changes; the words are spoken once where they are set.
  const revokeBox = h("div", { class: "share-revoke-status" });
  body.append(renderLoading("Preparing links…"), h("div", { class: "dialog-actions" }, closeBtn));
  const name = session.state.name === "" ? "Unnamed room" : session.state.name;
  // The first useful control is the first Copy button. The rows are built after the links were
  // derived, and every rebuild takes the focused button out of the page: the dialog then puts the
  // focus on that Copy button again, and on Close while there is none (P2-FIX-32).
  const dialog = openDialog(`Share “${name}”`, body, () => body.querySelector<HTMLElement>(".share-copy") ?? closeBtn, () => dialog.close());
  closeBtn.addEventListener("click", () => dialog.close());

  // tokensOfLink lists the API tokens that were created with the given version of role's link: the
  // tokens whose createdBy names that role and version (OQ-19). A token the owner made and
  // a token of an older or newer version are never listed. It throws when the list cannot be read.
  async function tokensOfLink(role: "edit" | "view", version: number): Promise<OldToken[]> {
    const tokens = await api.listTokens(session.roomId);
    const mine = tokens.filter((t) => t.createdBy?.role === role && t.createdBy.linkVersion === version);
    if (mine.length === 0) return [];
    const key = await importKey(session.link.key);
    return Promise.all(mine.map(async (t) => ({ tokenId: t.tokenId, name: await tokenName(key, session.roomId, t.nameBlob) })));
  }

  // revokeOld revokes the chosen tokens after their link was reset. It reads the token list again
  // first: the old link could create tokens until the reset, also while the question was open, and
  // no later reset dialog would name them.
  async function revokeOld(role: "edit" | "view", run: ResetRun): Promise<void> {
    let late: OldToken[];
    try {
      late = notNamed(run, await tokensOfLink(role, run.linkVersion));
    } catch {
      await revokeListed(run.tokens, false);
      return;
    }
    await revokeListed([...run.tokens, ...late]);
  }

  // revokeListed revokes exactly the listed tokens, one after the other, after their link was
  // reset. complete is false when the old link may have more tokens than the list. A failure stops there and offers "Try again" for the tokens that are left; the reset is
  // never repeated. A token that is gone already counts as revoked.
  async function revokeListed(list: OldToken[], complete = true): Promise<void> {
    clear(revokeBox);
    for (let i = 0; i < list.length; i++) {
      const token = list[i] as OldToken;
      try {
        await api.revokeToken(session.roomId, token.tokenId);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404 && err.code === "not_found") continue;
        const message = rateLimitText(err) ?? `Could not revoke ${token.name}.`;
        const retry = h("button", { type: "button", class: "retry-button" }, "Try again");
        const rest = list.slice(i);
        retry.addEventListener("click", () => void revokeListed(rest, complete));
        clear(revokeBox);
        revokeBox.append(h("span", { class: "state-error-inline" }, message), retry);
        announceAlert(message);
        return;
      }
    }
    void session.checkTokens(); // their agents are "(revoked)" from now on (P2-FIX-36)
    const text = complete
      ? "The API tokens of the old link were revoked."
      : "The listed API tokens were revoked. Look at the API tokens page for others.";
    clear(revokeBox);
    revokeBox.append(h("span", { class: "share-revoke-done" }, text));
    announce(text);
  }

  // nameLeft follows a reset that revoked nothing. The question named the tokens of the old link; a
  // token that link created while the question was open is named here, with a way to revoke it,
  // because no later reset dialog lists it. A list that could not be read before the question either
  // is not mentioned twice.
  async function nameLeft(role: "edit" | "view", run: ResetRun): Promise<void> {
    let left: OldToken[];
    try {
      left = notNamed(run, await tokensOfLink(role, run.linkVersion));
    } catch {
      if (!run.tokensRead) return;
      clear(revokeBox);
      revokeBox.append(h("span", { class: "state-error-inline" }, TOKENS_NOT_CHECKED));
      announceAlert(TOKENS_NOT_CHECKED);
      return;
    }
    if (left.length === 0) return;
    const text = `${oldTokensLine(left.map((t) => t.name))} ${left.length === 1 ? "It still works." : "They still work."}`;
    const revoke = h("button", { type: "button", class: "share-revoke-left danger-button compact-button" }, "Revoke these");
    // After "Reset only" the tokens the question named stay, so not all of them are gone then.
    revoke.addEventListener("click", () => void revokeListed(left, run.tokens.length === 0));
    clear(revokeBox);
    revokeBox.append(h("span", { class: "share-revoke-named" }, text), revoke);
    announce(text);
  }

  // setResetButton changes the Reset button of a row. The rows may be rebuilt while a reset waits,
  // so the row is looked up each time.
  function setResetButton(role: "edit" | "view", disabled: boolean, text: string): void {
    const button = body.querySelector<HTMLButtonElement>(`.share-row[data-role="${role}"] .share-reset`);
    if (button === null) return;
    button.disabled = disabled;
    button.textContent = text;
  }

  // afterReset deals with the tokens of a link that no longer works.
  const afterReset = (role: "edit" | "view", run: ResetRun): Promise<void> =>
    run.revoke ? revokeOld(role, run) : nameLeft(role, run);

  // askRow reads the stored versions and the API tokens of the link, and asks. The question is about
  // the link the server has now: another page may have reset the link this dialog still shows, and a
  // reset counted from that one would do nothing. null means Cancel.
  async function askRow(role: "edit" | "view"): Promise<ResetRun | null> {
    const shown = session.info.linkVersions;
    const wasUnchecked = unchecked;
    let versionRead = true;
    try {
      await refreshVersions();
    } catch {
      versionRead = false; // the server refuses a reset from an old version with 409
    }
    const now = session.info.linkVersions;
    if (wasUnchecked !== unchecked || shown?.view !== now?.view || shown?.edit !== now?.edit) {
      await renderRows();
      setResetButton(role, true, "Reset link");
    }
    const linkVersion = session.info.linkVersions?.[role] ?? 0;
    let tokens: OldToken[] = [];
    let tokensRead = true;
    try {
      tokens = await tokensOfLink(role, linkVersion);
    } catch {
      tokensRead = false;
    }
    if (!body.isConnected) return null; // the dialog was closed meanwhile
    let choice: ResetChoice;
    try {
      choice = await askReset(role, tokens, !tokensRead);
    } catch {
      choice = "cancel";
    }
    if (choice === "cancel") return null;
    return { linkVersion, versionRead, mayBeStored: false, tokens, tokensRead, revoke: choice === "revoke" };
  }

  // resetRow resets one link: ask, derive the next secret, send only its hash, then show the new
  // link and deal with the tokens of the old one. A failure keeps the dialog usable: "Try again"
  // repeats the same run, and a 409 (another owner device was faster) offers "Reload" instead
  // (PROTOCOL.md §2, §6.1).
  async function resetRow(role: "edit" | "view", asked: ResetRun | null = null): Promise<void> {
    let run = asked;
    if (run === null) {
      // The button waits until the question is answered, so a second press cannot open a second one.
      setResetButton(role, true, "Reset link");
      run = await askRow(role);
      setResetButton(role, false, "Reset link");
      if (run === null) return;
    }
    const version = run.linkVersion + 1;
    setResetButton(role, true, "Resetting…");
    clearStatus(role);
    let failure: { err: unknown } | null = null;
    try {
      const secret = await deriveLinkSecret(session.link.secret, role, version);
      await api.replaceLink(session.roomId, role, await hashSecret(secret), version);
    } catch (err) {
      failure = await checkFailure(err, role, run);
    }
    if (failure !== null) {
      setResetButton(role, false, "Reset link");
      showResetError(failure.err, role, run);
      return;
    }
    // Success: read the stored versions again (a phone or a second tab may have moved them on) and
    // rebuild every row, so the new link shows at once.
    try {
      await refreshVersions();
    } catch {
      session.setLinkVersions({ ...(session.info.linkVersions ?? { view: 0, edit: 0 }), [role]: version });
    }
    unchecked = false; // the server took this version: the links are right again
    await renderRows(role);
    await afterReset(role, run);
  }

  // checkFailure decides what a failed attempt means. A 409 after an attempt without a clear answer
  // is most likely that attempt: null (the reset is done) when the server now has exactly the
  // version this run sends. That holds only when the server named the old version before the
  // question; otherwise the stored version may be one that is older than the question, whose holders
  // the owner wants to remove.
  async function checkFailure(err: unknown, role: "edit" | "view", run: ResetRun): Promise<{ err: unknown } | null> {
    if (!isConflict(err)) {
      if (err instanceof ApiError && (err.status === 0 || err.status >= 500 || err.code === "bad_response")) run.mayBeStored = true;
      return { err };
    }
    if (!run.mayBeStored || !run.versionRead) return { err };
    try {
      await refreshVersions();
    } catch (readErr) {
      return { err: readErr };
    }
    return session.info.linkVersions?.[role] === run.linkVersion + 1 ? null : { err };
  }

  const statusOf = (role: "edit" | "view"): HTMLElement | null =>
    body.querySelector<HTMLElement>(`.share-row[data-role="${role}"] .share-reset-status`);

  function clearStatus(role: "edit" | "view"): void {
    const status = statusOf(role);
    if (status !== null) clear(status);
  }

  // showResetError shows a failed reset in the row: the plain-words message plus Try again, or
  // Reload when another device already reset that link.
  function showResetError(err: unknown, role: "edit" | "view", run: ResetRun): void {
    const status = statusOf(role);
    if (status === null) return;
    const msg = h("span", { class: "state-error-inline", role: "alert" }, rateLimitText(err) ?? messageFor(errorCode(err)));
    status.append(msg);
    const conflict = isConflict(err);
    const action = h("button", { type: "button", class: "retry-button" }, conflict ? "Reload" : "Try again");
    action.addEventListener("click", () => {
      if (!conflict) {
        void resetRow(role, run); // the same version, without asking again
        return;
      }
      // Reload: read the server's versions and rebuild the rows, so this page shows the truth. The
      // old link is gone when its version moved on, whoever reset it, so its tokens are dealt with
      // now as the question was answered.
      void (async () => {
        try {
          await refreshVersions();
          await renderRows();
        } catch {
          status.append(h("span", { class: "state-error-inline" }, messageFor("network")));
          return;
        }
        if ((session.info.linkVersions?.[role] ?? 0) > run.linkVersion) await afterReset(role, run);
      })();
    });
    status.append(action);
  }

  // renderRows builds the link rows of the session's link versions. newRole marks the row just reset, which
  // gets a short line saying the old link no longer works.
  async function renderRows(newRole?: "edit" | "view"): Promise<void> {
    let links: ShareLink[];
    try {
      links = await shareLinks({
        roomId: session.roomId,
        host: session.link.host,
        key: session.link.key,
        role: session.role,
        secret: session.link.secret,
        linkVersions: session.info.linkVersions,
      });
    } catch (err) {
      clear(body);
      // Trying again needs a fresh dialog: the links are rebuilt from scratch, and closing first
      // frees this one (two dialogs never stack up by accident). Close stays next to the error
      // (P2-FIX-05).
      body.append(
        renderError(err, () => {
          dialog.close();
          void openShareDialog(session, o);
        }),
      );
      body.append(h("div", { class: "dialog-actions" }, closeBtn));
      return;
    }

    clear(body);
    body.append(h("p", {}, "Anyone with a link can open this room. Send it only to people you trust."));
    if (unchecked) body.append(h("p", { class: "hint share-unchecked" }, LINKS_NOT_CHECKED));
    for (const l of links) body.append(shareRow(l, l.role === newRole));
    body.append(revokeBox);
    if (session.role === "edit") {
      body.append(h("p", { class: "hint" }, "Only the owner can share a view-only link."));
    }
    if (session.role === "owner") {
      // It opens a dialog, so it is a secondary button (P2-FIX-28).
      const ownerKey = h("button", { type: "button", class: "owner-key-button secondary-button" }, "Owner key…");
      ownerKey.addEventListener("click", () => {
        dialog.close(); // closing drops all link strings of this dialog
        openOwnerKeyDialog({
          roomName: name,
          ownerLink: formatLink(session.link),
          host: session.link.host,
          roomId: session.roomId,
          onSaved: () => o.onOwnerKeySaved?.(),
        });
      });
      body.append(ownerKey);
    }
    body.append(h("div", { class: "dialog-actions" }, closeBtn));
  }

  if (session.role === "owner") {
    try {
      await refreshVersions();
    } catch {
      unchecked = true; // offline or refused: the links of the last known versions, with a note
    }
  }
  await renderRows();

  // shareRow renders one shareable link: label, read-only input (selected on focus), Copy and a QR
  // toggle — or the legacy text when the link cannot be rebuilt (Phase 1 room, link version 0, which
  // the owner can reset). The owner also gets a Reset link button on every row.
  function shareRow(l: ShareLink, justReset: boolean): HTMLElement {
    const row = h("div", { class: "share-row", "data-role": l.role });
    row.append(h("h3", {}, l.role === "edit" ? "Join link — can edit" : "View link — view only"));
    if (justReset) {
      row.append(h("p", { class: "share-reset-note", role: "status" }, "New link — the old one no longer works."));
    }
    const resetStatus = h("span", { class: "share-reset-status" });
    const addReset = (): void => {
      if (session.role !== "owner") return;
      const btn = h(
        "button",
        // It disconnects everyone who uses the link: the danger style, and a gap from Copy
        // (P2-FIX-37).
        { type: "button", class: "share-reset danger-button", "aria-label": l.role === "edit" ? "Reset the join link" : "Reset the view link" },
        "Reset link",
      );
      btn.addEventListener("click", () => {
        void resetRow(l.role);
      });
      row.append(btn, resetStatus);
    };
    if (l.link === null) {
      row.append(
        h(
          "p",
          { class: "share-legacy" },
          "This room was made before Kanished could show links again. The original link still works. Reset it to show it here.",
        ),
      );
      addReset();
      return row;
    }
    const link = l.link;
    // The heading above is no label of the field: a screen reader gets the name here (P2-FIX-37).
    const input = h("input", { type: "text", readonly: true, class: "share-link", "aria-label": l.role === "edit" ? "Join link" : "View link" });
    input.value = link;
    input.addEventListener("focus", () => input.select());
    const copy = h("button", { type: "button", class: "share-copy" }, "Copy");
    const note = h("span", { class: "share-copy-note", role: "status" });
    copy.addEventListener("click", () => {
      if (navigator.clipboard === undefined) {
        input.focus();
        input.select();
        note.textContent = "Press Ctrl+C to copy.";
        return;
      }
      void navigator.clipboard.writeText(link).then(
        () => {
          copy.textContent = "Copied.";
          note.textContent = "";
        },
        () => {
          input.focus();
          input.select();
          note.textContent = "Press Ctrl+C to copy.";
        },
      );
    });
    const qrToggle = h("button", { type: "button", class: "share-qr-toggle" }, "Show QR code");
    const qrBox = h("div", { class: "share-qr" });
    qrBox.style.display = "none";
    qrToggle.addEventListener("click", () => {
      if (qrBox.style.display === "none") {
        clear(qrBox);
        qrBox.append(qrSvg(link)); // fixed black on white in both themes (ui/qr.ts)
        qrBox.style.display = "";
        qrToggle.textContent = "Hide QR code";
      } else {
        qrBox.style.display = "none";
        qrToggle.textContent = "Show QR code";
      }
    });
    row.append(input, h("div", { class: "share-actions" }, copy, note, qrToggle), qrBox);
    addReset();
    return row;
  }
}
