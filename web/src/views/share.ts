// The Share dialog (P2-04, FR-LINK-07): at any time, the links this user may give out, each with
// Copy and a QR code, and — for the owner — a way to reset them (P2-18, FR-LINK-05). The owner
// rebuilds the join/view links from the owner secret with the derivation and the link versions of
// the room info (PROTOCOL.md §2); a member sees only the join link, a viewer only the view link.
// Link strings exist only in this dialog while it is open — never logged, never stored (the device
// record keeps only the link this device opened with), never in a URL query.
// A reset also names the API tokens that were created with the old link and offers to revoke them
// with it (P3-02, OQ-19).
import { ApiClient, ApiError } from "../api/client";
import type { RoomInfo } from "../api/client";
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

// OldToken is one API token that was created with the link a reset replaces.
type OldToken = { tokenId: string; name: string };

// ResetChoice is the answer of the reset dialog: nothing, the reset alone, or the reset followed by
// revoking the listed tokens.
type ResetChoice = "cancel" | "reset" | "revoke";

// Revocation is what "Reset and revoke these" chose: the tokens the question named, and the version
// of the link they were created with.
type Revocation = { tokens: OldToken[]; linkVersion: number };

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
  o: { device: DeviceRoom | null; roomInfo: RoomInfo; onOwnerKeySaved?: () => void; api?: ApiClient },
): Promise<void> {
  const api = o.api ?? new ApiClient({ secret: session.link.secret });
  // info follows the server: a reset refreshes it, so the rows always show the stored versions.
  let info = o.roomInfo;
  const body = h("div", { class: "dialog-body share-dialog" });
  const closeBtn = h("button", { type: "button", class: "dialog-cancel share-close" }, "Close");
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
  async function revokeOld(role: "edit" | "view", chosen: Revocation): Promise<void> {
    let now: OldToken[];
    try {
      now = await tokensOfLink(role, chosen.linkVersion);
    } catch {
      await revokeListed(chosen.tokens, false);
      return;
    }
    const known = new Set(chosen.tokens.map((t) => t.tokenId));
    await revokeListed([...chosen.tokens, ...now.filter((t) => !known.has(t.tokenId))]);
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

  // resetRow resets one link: list the API tokens of the old link, ask, derive the next secret, send
  // only its hash, then show the new link and revoke the listed tokens when that was chosen. A
  // failure keeps the dialog usable: "Try again" repeats the same version, and a 409 (another owner
  // device was faster) offers "Reload" instead (PROTOCOL.md §2, §6.1). revoke carries the chosen
  // tokens through both.
  async function resetRow(
    role: "edit" | "view",
    row: HTMLElement,
    status: HTMLElement,
    alreadyConfirmed = false,
    revoke: Revocation | null = null,
  ): Promise<void> {
    const linkVersion = info.linkVersions?.[role] ?? 0;
    const button = row.querySelector<HTMLButtonElement>(".share-reset");
    if (!alreadyConfirmed) {
      // The list is read before the question opens; the button waits meanwhile, so a second press
      // cannot open a second dialog.
      if (button !== null) button.disabled = true;
      let old: OldToken[] = [];
      let checkFailed = false;
      try {
        old = await tokensOfLink(role, linkVersion);
      } catch {
        checkFailed = true;
      }
      let choice: ResetChoice;
      try {
        choice = await askReset(role, old, checkFailed);
      } catch {
        choice = "cancel";
      }
      if (button !== null) button.disabled = false;
      if (choice === "cancel") return;
      revoke = choice === "revoke" ? { tokens: old, linkVersion } : null;
    }
    const version = linkVersion + 1;
    if (button !== null) {
      button.disabled = true;
      button.textContent = "Resetting…";
    }
    clear(status);
    let result: { ok: true } | { ok: false; err: unknown };
    try {
      const secret = await deriveLinkSecret(session.link.secret, role, version);
      await api.replaceLink(session.roomId, role, await hashSecret(secret), version);
      result = { ok: true };
    } catch (err) {
      result = { ok: false, err };
    }
    if (!result.ok) {
      if (button !== null) {
        button.disabled = false;
        button.textContent = "Reset link";
      }
      showResetError(result.err, role, row, status, revoke);
      return;
    }
    // Success: read the stored versions again (a phone or a second tab may have moved them on) and
    // rebuild every row, so the new link shows at once.
    try {
      info = { ...info, ...(await api.getRoom(session.roomId)) };
    } catch {
      const versions = info.linkVersions ?? { view: 0, edit: 0 };
      info = { ...info, linkVersions: { ...versions, [role]: version } };
    }
    await renderRows(role);
    if (revoke !== null) await revokeOld(role, revoke);
  }

  // showResetError shows a failed reset in the row: the plain-words message plus Try again, or
  // Reload when another device already reset that link.
  function showResetError(
    err: unknown,
    role: "edit" | "view",
    row: HTMLElement,
    status: HTMLElement,
    revoke: Revocation | null,
  ): void {
    const msg = h("span", { class: "state-error-inline", role: "alert" }, rateLimitText(err) ?? messageFor(errorCode(err)));
    status.append(msg);
    const conflict = err instanceof ApiError && err.status === 409;
    const action = h("button", { type: "button", class: "retry-button" }, conflict ? "Reload" : "Try again");
    action.addEventListener("click", () => {
      if (!conflict) {
        void resetRow(role, row, status, true, revoke); // the same version, without asking again
        return;
      }
      // Reload: read the server's versions and rebuild the rows, so this page shows the truth. The
      // old link is gone when its version moved on, whoever reset it, so the tokens chosen with
      // "Reset and revoke these" are revoked now.
      void (async () => {
        try {
          info = { ...info, ...(await api.getRoom(session.roomId)) };
          await renderRows();
        } catch {
          status.append(h("span", { class: "state-error-inline" }, messageFor("network")));
          return;
        }
        if (revoke !== null && (info.linkVersions?.[role] ?? 0) > revoke.linkVersion) await revokeOld(role, revoke);
      })();
    });
    status.append(action);
  }

  // renderRows builds the link rows of the current info. newRole marks the row just reset, which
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
        linkVersions: info.linkVersions,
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
        void resetRow(l.role, row, resetStatus);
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
