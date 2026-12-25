// The Share dialog (P2-04, FR-LINK-07): at any time, the links this user may give out, each with
// Copy and a QR code, and — for the owner — a way to reset them (P2-18, FR-LINK-05). The owner
// rebuilds the join/view links from the owner secret with the derivation and the link versions,
// which the dialog asks the server for each time it opens (PROTOCOL.md §2); a member sees only the
// join link, a viewer only the view link.
// Link strings exist only in this dialog while it is open — never logged, never stored (the device
// record keeps only the link this device opened with), never in a URL query.
// A reset also names the API tokens that were created with the old link and offers to revoke them
// with it (P3-02, OQ-19). What was answered there outlives the dialog (LinkResets): a reset whose
// answer got lost may be stored, and then its tokens are still to be revoked. The question also names
// the web AI apps, which a reset does not disconnect (P3-19).
import { ApiClient, ApiError } from "../api/client";
import type { TokenInfo } from "../api/client";
import { errorText, rateLimitText } from "../api/messages";
import { importKey } from "../crypto/aead";
import { formatLink } from "../crypto/link";
import { deriveLinkSecret, hashSecret } from "../crypto/secrets";
import { roomTitle, type DeviceRole, type DeviceRoom } from "../device/rooms";
import type { RoomSession } from "../room/session";
import { clear, h, textButton } from "../ui/dom";
import { announce, announceAlert } from "../ui/announce";
import { copyHint, copyText, showCopied } from "../ui/copy";
import { askDialog, openDialog } from "../ui/dialog";
import { captureFocus, restoreFocus } from "../ui/focus-keep";
import { isPhoneLayout } from "../ui/media";
import { qrToggle } from "../ui/qr-toggle";
import { inlineError, renderError, renderLoading } from "../ui/states";
import { openKeyOf } from "./owner-key";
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

// LINKS_CHECKING stands there while the server has not answered yet.
export const LINKS_CHECKING = "Checking whether these links are the current ones…";

// CHECK_GRACE_MS is how long the dialog waits for the server before it shows the last known links.
// An answer within it, the normal case, shows the right links at once and moves nothing.
const CHECK_GRACE_MS = 250;

// CHECK_LIMIT_MS is how long a link that is to be copied waits for the server.
const CHECK_LIMIT_MS = 3000;

const NEW_LINK = "New link — the old one no longer works.";

type LinkRole = "edit" | "view";
const LINK_ROLES: readonly LinkRole[] = ["edit", "view"];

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
  sending: boolean; // an attempt waits for its answer
  error: unknown; // why the last attempt failed; null while there is nothing to show
  conflict: boolean; // another reset came first: the row offers Reload, not Try again
  settled: boolean; // the tokens were dealt with; the run stays only for its message
  // Who knows the error: nobody yet, the owner from the dialog open now, or it is old news, because
  // an earlier dialog showed it or the owner answered it (Reload, or Reset link again).
  shown: "no" | "here" | "before";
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

// aiAppsLine names the AI apps that a reset does not disconnect (P3-19).
export function aiAppsLine(names: string[]): string {
  return names.length === 1
    ? `The AI app ${names[0]} stays connected. You can disconnect it on the API tokens page.`
    : `These AI apps stay connected: ${names.join(", ")}. You can disconnect them on the API tokens page.`;
}

// askReset opens the reset dialog. Without tokens of the old link it is the plain question (Reset /
// Cancel). With tokens it names them and offers "Reset and revoke these" next to "Reset only". apps
// are the AI apps that stay connected; they are named first, because "these" means the tokens. The
// TOKENS_NOT_CHECKED line stands there when the list could not be read. Escape and Cancel answer "cancel".
function askReset(role: "edit" | "view", old: OldToken[], apps: string[], checkFailed: boolean): Promise<ResetChoice> {
  const some = old.length > 0;
  return askDialog<ResetChoice>({
    actionsClass: "share-reset-actions",
    title: `Reset the ${role === "edit" ? "join link" : "view link"}?`,
    content: [
      h("p", {}, RESET_CONFIRM),
      apps.length > 0 ? h("p", "share-reset-apps", aiAppsLine(apps)) : null,
      some ? h("p", "share-reset-tokens", oldTokensLine(old.map((t) => t.name))) : null,
      checkFailed ? h("p", "share-reset-unchecked", TOKENS_NOT_CHECKED) : null,
    ],
    answers: [
      { label: "Cancel", look: "dialog-cancel", value: "cancel" },
      ...(some ? [{ label: "Reset only", look: "share-reset-only secondary-button", value: "reset" as const }] : []),
      { label: some ? "Reset and revoke these" : "Reset", look: "dialog-confirm danger", value: some ? "revoke" : "reset" },
    ],
    // A reset disconnects everyone who holds the link, so the question starts on Cancel (P2-FIX-32).
    start: 0,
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

// ShareView is the open dialog as LinkResets sees it.
interface ShareView {
  idle: () => boolean; // it is open, and no reset question is being asked in it
  patch: () => void; // brings buttons, messages and the token line up to date, in place
  // update does the same and rebuilds the rows when the links changed; justReset get the "New link"
  // note.
  update: (justReset?: readonly LinkRole[], force?: boolean) => Promise<void>;
}

// TokenNotice is the line about the tokens of a reset link: they were revoked, some still work
// (left can be revoked), or they could not be checked.
type TokenNotice = { kind: "revoked" | "named" | "unchecked"; text: string; left: { tokens: OldToken[]; complete: boolean } | null };

// LinkResets holds the resets of one room that are not finished: the answered questions and the
// tokens still to revoke. It lives as long as the session of the page, not only as long as a dialog,
// so neither a rebuilt row nor a closed dialog loses what the owner chose. It is in memory only.
class LinkResets {
  readonly runs: Partial<Record<LinkRole, ResetRun>> = {};
  notice: TokenNotice | null = null;
  revokeError: string | null = null; // why the revoking stopped; the tokens left are kept
  checked: "waiting" | "yes" | "no" = "waiting"; // did the server name the versions for this dialog
  #toRevoke: OldToken[] = [];
  #allListed = true; // false: the old link may have more tokens than the listed ones
  #revoking = false;
  #asked = 0;
  #answered = 0;
  #view: ShareView | null = null;
  #api: ApiClient;
  readonly #session: RoomSession;

  constructor(session: RoomSession, api: ApiClient) {
    this.#session = session;
    this.#api = api;
  }

  // open connects a new dialog. What the last one showed and needs no answer is not shown again: the
  // line about tokens, and a reset the server clearly refused, whose link still works. A failure that
  // came after Share was closed was never shown, so it stays for this dialog.
  open(api: ApiClient, view: ShareView): void {
    this.#api = api;
    if (this.#view !== null) this.notice = null;
    this.#view = view;
    this.checked = "waiting";
    for (const role of LINK_ROLES) {
      const run = this.runs[role];
      if (run === undefined || run.sending) continue;
      if (run.shown === "here") run.shown = "before";
      if (run.shown === "before" && (run.settled || (!run.mayBeStored && !run.conflict))) delete this.runs[role];
    }
  }

  // current is the connected dialog.
  current(): ShareView | null {
    return this.#view;
  }

  // close disconnects a dialog; what happens from now on is kept for the next one.
  close(view: ShareView): void {
    if (this.#view !== view) return;
    this.#view = null;
    this.notice = null;
  }

  version(role: LinkRole): number {
    return this.#session.info.linkVersions?.[role] ?? 0;
  }

  sending(): boolean {
    return LINK_ROLES.some((role) => this.runs[role]?.sending === true);
  }

  // refresh reads the stored link versions from the server into the session, which keeps them for the
  // next dialog. Without them the rows would show links that were reset meanwhile, in this page or
  // on another device. An answer that is older than one already used is dropped.
  async refresh(): Promise<void> {
    const n = ++this.#asked;
    const { linkVersions } = await this.#api.getRoom(this.#session.roomId);
    if (linkVersions === undefined) return;
    this.checked = "yes";
    if (n <= this.#answered) return;
    this.#answered = n;
    this.#session.setLinkVersions(linkVersions);
  }

  // tokensOfLink lists the API tokens that were created with the given version of role's link: the
  // tokens whose createdBy names that role and version (OQ-19). A token the owner made and
  // a token of an older or newer version are never listed. It throws when the list cannot be read.
  async tokensOfLink(role: LinkRole, version: number): Promise<OldToken[]> {
    return (await this.tokensFor(role, version)).old;
  }

  // tokensFor gives the tokens of tokensOfLink and the names of the AI apps that stay connected: every
  // other token of a web AI app.
  async tokensFor(role: LinkRole, version: number): Promise<{ old: OldToken[]; apps: string[] }> {
    const { roomId, link } = this.#session;
    const tokens = await this.#api.listTokens(roomId);
    const isOld = (t: TokenInfo): boolean => t.createdBy?.role === role && t.createdBy.linkVersion === version;
    const named = tokens.filter((t) => isOld(t) || t.kind === "web");
    if (named.length === 0) return { old: [], apps: [] };
    const key = await importKey(link.key);
    const names = await Promise.all(named.map((t) => tokenName(key, roomId, t.nameBlob)));
    const all = named.map((t, i) => ({ old: isOld(t), tokenId: t.tokenId, name: names[i] ?? "" }));
    return {
      old: all.filter((t) => t.old).map(({ tokenId, name }) => ({ tokenId, name })),
      apps: all.filter((t) => !t.old).map((t) => t.name),
    };
  }

  // send resets one link: derive the next secret, send only its hash, then show the new link and deal
  // with the tokens of the old one. After a failure the row offers "Try again", which sends the same
  // run without asking again, or "Reload" after a 409 (another owner device was faster,
  // PROTOCOL.md §2, §6.1).
  async send(role: LinkRole, run: ResetRun): Promise<void> {
    const version = run.linkVersion + 1;
    this.runs[role] = run;
    run.sending = true;
    run.conflict = false;
    run.error = null;
    run.shown = "no";
    this.#view?.patch();
    let failure: { err: unknown } | null = null;
    try {
      const secret = await deriveLinkSecret(this.#session.link.secret, role, version);
      await this.#api.replaceLink(this.#session.roomId, role, await hashSecret(secret), version);
    } catch (err) {
      failure = await this.#checkFailure(err, role, run);
    }
    if (failure !== null) {
      run.sending = false;
      run.conflict = isConflict(failure.err);
      this.#fail(run, failure.err);
      this.#view?.patch();
    } else {
      // The server took this version, so the links are right again, and an answer to an older
      // question is not. A phone or a second tab may have moved them on: read them again.
      this.#answered = this.#asked;
      this.checked = "yes";
      if (this.version(role) < version) {
        this.#session.setLinkVersions({ ...(this.#session.info.linkVersions ?? { view: 0, edit: 0 }), [role]: version });
      }
      try {
        await this.refresh();
      } catch {
        // the version just stored is known
      }
      run.sending = false;
      if (this.runs[role] === run) delete this.runs[role]; // never another answer's run
      await this.#view?.update([role]);
      await this.#afterReset(role, run);
    }
    // Versions that became known while the reset waited are used now.
    if (this.#view?.idle() !== true || this.sending()) return;
    await this.settle(true);
    await this.#view?.update();
  }

  // fail keeps the reason for the row and speaks it once; the row can be rebuilt with it.
  #fail(run: ResetRun, err: unknown): void {
    run.error = err;
    announceAlert(errorText(err));
  }

  // checkFailure decides what a failed attempt means. A 409 after an attempt without a clear answer
  // is most likely that attempt: null (the reset is done) when the server now has exactly the
  // version this run sends. See isStored for when that holds.
  async #checkFailure(err: unknown, role: LinkRole, run: ResetRun): Promise<{ err: unknown } | null> {
    if (!isConflict(err)) {
      if (err instanceof ApiError && (err.status === 0 || err.status >= 500 || err.code === "bad_response")) run.mayBeStored = true;
      return { err };
    }
    if (!run.mayBeStored || !run.versionRead) return { err };
    try {
      await this.refresh();
    } catch (readErr) {
      return { err: readErr };
    }
    return this.#isStored(role, run) ? null : { err };
  }

  // isStored reports whether the version the server has now is the reset of this run, whose answer
  // got lost. That holds only when the server named the old version before the question; otherwise the
  // stored version may be one that is older than the question, whose holders the owner wants to
  // remove.
  #isStored(role: LinkRole, run: ResetRun): boolean {
    return run.mayBeStored && run.versionRead && this.version(role) === run.linkVersion + 1;
  }

  // settle finishes the runs whose link the server has replaced, whoever did it: the old link is
  // gone, so its tokens are dealt with now as the question was answered. Only a stored reset of the
  // run itself is shown as done; every other row says that somebody else was faster, unless that is
  // old news. keepConflicts leaves the rows that offer Reload alone. It returns the roles whose reset
  // is done.
  async settle(keepConflicts = false): Promise<LinkRole[]> {
    const done: LinkRole[] = [];
    const over: { role: LinkRole; run: ResetRun }[] = [];
    for (const role of LINK_ROLES) {
      const run = this.runs[role];
      if (run === undefined || run.sending || run.settled || this.version(role) <= run.linkVersion) continue;
      if (run.conflict && keepConflicts) continue;
      over.push({ role, run });
      if (this.#isStored(role, run)) {
        done.push(role);
        delete this.runs[role];
      } else if (run.conflict && run.shown === "before") {
        delete this.runs[role];
      } else {
        run.settled = true;
        if (run.conflict) continue; // its message is there already
        run.conflict = true;
        run.shown = "no";
        this.#fail(run, new ApiError(409, "conflict", "the link was reset on another device"));
      }
    }
    if (over.length === 0) return done;
    await this.#view?.update(done);
    for (const { role, run } of over) await this.#afterReset(role, run);
    return done;
  }

  // reload answers the Reload button of a row: it reads the server's versions, so this page shows the
  // truth, and finishes the run when its link is gone.
  async reload(role: LinkRole, run: ResetRun): Promise<void> {
    run.shown = "before"; // also when this read fails: that is no refused reset
    try {
      await this.refresh();
    } catch (err) {
      this.#fail(run, err);
      this.#view?.patch();
      return;
    }
    if (this.runs[role] !== run || run.sending) return;
    if (!run.settled && this.version(role) > run.linkVersion) {
      await this.settle();
      return;
    }
    delete this.runs[role];
    await this.#view?.update([], true);
  }

  // afterReset deals with the tokens of a link that no longer works. It reads the token list again:
  // the old link could create tokens until the reset, also while the question was open, and no later
  // reset dialog would name them. They are revoked with the others when that was chosen. Otherwise
  // they are named with a way to revoke them; a list that could not be read before the question
  // either is not mentioned twice.
  async #afterReset(role: LinkRole, run: ResetRun): Promise<void> {
    // "The API tokens … were revoked" would be wrong now for the tokens this question left alone.
    if (this.notice?.kind === "revoked" && !run.revoke && run.tokens.length > 0) {
      this.notice = null;
      this.#view?.patch();
    }
    let late: OldToken[] | null;
    try {
      late = notNamed(run, await this.tokensOfLink(role, run.linkVersion));
    } catch {
      late = null;
    }
    if (run.revoke) {
      await this.revoke([...run.tokens, ...(late ?? [])], late !== null);
      return;
    }
    if (late === null) {
      if (!run.tokensRead) return;
      this.notice = { kind: "unchecked", text: TOKENS_NOT_CHECKED, left: null };
      this.#view?.patch();
      announceAlert(TOKENS_NOT_CHECKED);
      return;
    }
    if (late.length === 0) return;
    const text = `${oldTokensLine(late.map((t) => t.name))} ${late.length === 1 ? "It still works." : "They still work."}`;
    // After "Reset only" the tokens the question named stay, so not all of them are gone then.
    this.notice = { kind: "named", text, left: { tokens: late, complete: run.tokens.length === 0 } };
    this.#view?.patch();
    announce(text);
  }

  // revoke revokes the listed tokens after their link was reset, with any that are still left from
  // an earlier reset. complete is false when the old link may have more tokens than the list.
  async revoke(list: OldToken[], complete: boolean): Promise<void> {
    const known = new Set(this.#toRevoke.map((t) => t.tokenId));
    this.#toRevoke.push(...list.filter((t) => !known.has(t.tokenId)));
    this.#allListed = this.#allListed && complete;
    await this.revokeRest();
  }

  // revokeRest revokes exactly the tokens that are left, one after the other. A failure stops there
  // and offers "Try again" for the rest; the reset is never repeated. A token that is gone already
  // counts as revoked.
  async revokeRest(): Promise<void> {
    if (this.#revoking || this.#toRevoke.length === 0) return;
    this.#revoking = true;
    this.revokeError = null;
    this.#view?.patch();
    for (let token = this.#toRevoke[0]; token !== undefined; token = this.#toRevoke[0]) {
      try {
        await this.#api.revokeToken(this.#session.roomId, token.tokenId);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404 && err.code === "not_found")) {
          this.#revoking = false;
          this.revokeError = rateLimitText(err) ?? `Could not revoke ${token.name}.`;
          this.#view?.patch();
          announceAlert(this.revokeError);
          return;
        }
      }
      this.#toRevoke.shift();
    }
    this.#revoking = false;
    void this.#session.checkTokens(); // their agents are "(revoked)" from now on (P2-FIX-36)
    const text = this.#allListed
      ? "The API tokens of the old link were revoked."
      : "The listed API tokens were revoked. Look at the API tokens page for others.";
    this.#allListed = true;
    this.notice = { kind: "revoked", text, left: null };
    this.#view?.patch();
    announce(text);
  }
}

// linkResets keeps the LinkResets of each session, from the first Share dialog on.
const linkResets = new WeakMap<RoomSession, LinkResets>();

function resetsOf(session: RoomSession, api: ApiClient): LinkResets {
  let resets = linkResets.get(session);
  if (resets === undefined) {
    resets = new LinkResets(session, api);
    linkResets.set(session, resets);
  }
  return resets;
}

// openShareDialog opens the Share dialog for the session's role. onOwnerKeySaved fires when the
// owner saved the owner key from the "Owner key…" dialog (the caller updates the device record and
// the reminder). api is a testing seam; the dialog builds its own client from the session's link.
export async function openShareDialog(
  session: RoomSession,
  o: { device: DeviceRoom | null; onOwnerKeySaved?: () => void; api?: ApiClient },
): Promise<void> {
  const api = o.api ?? new ApiClient({ secret: session.link.secret });
  const resets = resetsOf(session, api);
  const body = h("div", "dialog-body share-dialog");
  const closeBtn = textButton("Close", "dialog-cancel share-close", () => close(), "share:close");
  // The row whose Reset link was pressed, until its question is answered.
  let asking: LinkRole | null = null;
  // While the question is prepared and open the rows stay as they are: it is about the link they show.
  let held = false;
  // The link versions the rows were built from, and the rows that still get their "New link" note.
  let shown = "";
  const notes = new Set<LinkRole>();
  let renders = 0;
  // What happened to the tokens of a reset link. The box outlives the rebuilt rows and is written
  // only when its state changes; the words are spoken once where they are set.
  const revokeBox = h("div", "share-revoke-status");
  body.append(renderLoading("Preparing links…"), h("div", "dialog-actions", closeBtn));
  const name = roomTitle(session.state.name);
  // The first useful control is the first Copy button (on a phone "Share link"), and Close until the rows are
  // there (P2-FIX-32). Close also has the focus while a link is reset: the pressed button is off then, and
  // Copy of the other link must not get the next Enter.
  const first = (): HTMLElement => (asking === null && !resets.sending() && body.querySelector<HTMLElement>(".share-native, .share-copy")) || closeBtn;
  const dialog = openDialog(`Share “${name}”`, body, first, () => close());
  const view: ShareView = { idle: () => body.isConnected && asking === null, patch, update };
  // Another page can reset a link while this dialog is open: the server then sends a "room" message, which a
  // page without a connection misses.
  const unsubscribe = session.subscribe((e) => {
    if (session.role === "owner" && (e.kind === "room" || (e.kind === "status" && e.status === "online"))) void recheck();
  });
  const close = (): void => {
    unsubscribe();
    dialog.close();
    resets.close(view);
  };
  resets.open(api, view);

  // resetRow answers "Reset link": it asks, and sends the reset.
  async function resetRow(role: LinkRole): Promise<void> {
    if (asking !== null) return;
    // The buttons wait until the answer is sent. A second press cannot open a second question, and
    // Try again cannot send the earlier answer while the owner gives a new one.
    asking = role;
    patch();
    let run: ResetRun | null;
    try {
      run = await askRow(role);
      held = false;
      if (notes.size > 0) await update(); // the other link was reset while the question was open
    } finally {
      asking = null;
      held = false;
    }
    if (run !== null) {
      await resets.send(role, run);
      return;
    }
    patch();
    if (!view.idle() || resets.sending()) return;
    await resets.settle(true);
    await update();
  }

  // askRow reads the stored versions and the API tokens of the link, and asks. The question is about
  // the link the server has now: another page may have reset the link this dialog still shows, and a
  // reset counted from that one would do nothing. null means that there is nothing to send: Cancel,
  // or an earlier reset of this link whose answer got lost turned out to be stored.
  async function askRow(role: LinkRole): Promise<ResetRun | null> {
    const failed = resets.runs[role];
    if (failed !== undefined) failed.shown = "before";
    let versionRead = true;
    try {
      await resets.refresh();
    } catch {
      versionRead = false; // the server refuses a reset from an old version with 409
    }
    const done = await resets.settle();
    await update();
    if (done.includes(role)) return null;
    held = true;
    const linkVersion = resets.version(role);
    // An earlier answer about the same link, whose reset is not stored so far.
    const before = resets.runs[role]?.linkVersion === linkVersion ? resets.runs[role] : undefined;
    let tokens: OldToken[];
    let apps: string[] = [];
    let tokensRead = true;
    try {
      ({ old: tokens, apps } = await resets.tokensFor(role, linkVersion));
    } catch {
      tokensRead = false;
      tokens = before?.tokens ?? [];
    }
    if (!body.isConnected) return null; // the dialog was closed meanwhile
    const choice = await askReset(role, tokens, apps, !tokensRead);
    if (choice === "cancel") return null; // an earlier answer stays, with its "Try again"
    return {
      linkVersion,
      versionRead,
      mayBeStored: before?.mayBeStored === true,
      tokens,
      tokensRead,
      revoke: choice === "revoke",
      sending: false,
      error: null,
      conflict: false,
      settled: false,
      shown: "no",
    };
  }

  // update brings the dialog up to date. The rows are rebuilt only when their links changed or a row
  // gets its note, and never under a question.
  async function update(justReset: readonly LinkRole[] = [], force = false): Promise<void> {
    for (const role of justReset) notes.add(role);
    if (force) shown = "";
    if (held) return;
    if (notes.size > 0 || shown !== versionsKey()) await renderRows();
    patch();
  }

  const versionsKey = (): string => JSON.stringify(session.info.linkVersions ?? null);

  // recheck asks the server whether the links in the rows are the current ones, and shows the new link when one
  // was reset meanwhile. When no answer comes in time, the line over the links says so.
  async function recheck(): Promise<void> {
    const answer = resets.refresh().then(async () => {
      patch();
      if (asking !== null || resets.sending()) return;
      await resets.settle(true);
      const old = JSON.parse(shown || "null") as Record<LinkRole, number> | null;
      const reset = LINK_ROLES.filter((role) => old !== null && old[role] !== resets.version(role));
      if (reset.length === 0) return;
      await update(reset);
      announce(NEW_LINK);
    });
    const late = new Promise((_, reject) => setTimeout(reject, CHECK_LIMIT_MS));
    try {
      await Promise.race([answer, late]);
    } catch {
      if (resets.current() !== view) return;
      resets.checked = "no";
      patch();
      announce(LINKS_NOT_CHECKED);
    }
  }

  // part finds a control of a row, which can be a new one by now.
  const part = <T extends HTMLElement>(role: LinkRole, name: string): T | null => body.querySelector<T>(`[data-role="${role}"] .${name}`);

  // links builds the links of the versions that are known now.
  const links = (): Promise<ShareLink[]> =>
    shareLinks({
      roomId: session.roomId,
      host: session.link.host,
      key: session.link.key,
      role: session.role,
      secret: session.link.secret,
      linkVersions: session.info.linkVersions,
    });

  // toHandOut is the link of a row that is about to leave the page. A link that was reset must not, also when
  // the row still shows it because the other link waits for its reset.
  async function toHandOut(role: LinkRole): Promise<string> {
    await recheck();
    return (await links()).find((l) => l.role === role)?.link ?? "";
  }

  // patch changes in place what does not need new rows: the buttons, the messages of failed resets,
  // the line over the links and the line about the tokens. A message that stays is not written again.
  function patch(): void {
    for (const row of body.querySelectorAll<HTMLElement>(".share-row")) {
      const role = row.dataset.role as LinkRole;
      const run = resets.runs[role];
      const button = row.querySelector<HTMLButtonElement>(".share-reset");
      const status = row.querySelector<HTMLElement>(".share-reset-status");
      if (button === null || status === null) continue;
      const sending = run?.sending === true;
      button.disabled = sending || asking !== null;
      button.textContent = sending ? "Resetting…" : "Reset link";
      // The link of the row is about to stop working, or did so already: it goes nowhere any more.
      for (const el of row.querySelectorAll<HTMLButtonElement>(".share-actions button")) el.disabled = sending;
      patchStatus(status, role, run);
      const retry = status.querySelector<HTMLButtonElement>(".retry-button");
      if (retry !== null) retry.disabled = asking !== null;
    }
    patchCheckLine();
    patchTokens();
  }

  // patchStatus shows a failed reset in its row: the plain-words message plus Try again, or Reload
  // when another device already reset that link.
  const statusShown = new WeakMap<HTMLElement, unknown>();
  function patchStatus(status: HTMLElement, role: LinkRole, run: ResetRun | undefined): void {
    const error = run?.error ?? null;
    if ((statusShown.get(status) ?? null) === error) return;
    statusShown.set(status, error);
    clear(status);
    if (run === undefined || error === null) return;
    const action = textButton(run.conflict ? "Reload" : "Try again", "retry-button", () => {
      if (run.sending || resets.runs[role] !== run) return;
      void (run.conflict ? resets.reload(role, run) : resets.send(role, run));
    }, `share:${role}:retry`);
    status.append(inlineError(errorText(error)), action);
    if (body.isConnected && run.shown === "no") run.shown = "here";
  }

  // patchCheckLine shows over the owner's links whether they are known to be the current ones.
  function patchCheckLine(): void {
    const first = body.querySelector(".share-row");
    const line = body.querySelector(".share-check");
    const text = session.role !== "owner" || resets.checked === "yes" ? "" : resets.checked === "no" ? LINKS_NOT_CHECKED : LINKS_CHECKING;
    if (first === null || (line?.textContent ?? "") === text) return;
    line?.remove();
    if (text === "") return;
    first.before(h("p", resets.checked === "no" ? "hint share-check share-unchecked" : "hint share-check", text));
  }

  // patchTokens writes the line about the tokens of a reset link: first the tokens that are chosen
  // but not revoked yet, then what else there is to say.
  let tokensShown: { error: string | null; notice: TokenNotice | null } = { error: null, notice: null };
  function patchTokens(): void {
    const { revokeError: error, notice } = resets;
    if (tokensShown.error === error && tokensShown.notice === notice) return;
    tokensShown = { error, notice };
    clear(revokeBox);
    if (error !== null) {
      const retry = textButton("Try again", "retry-button", () => void resets.revokeRest());
      revokeBox.append(inlineError(error), retry);
    }
    if (notice === null) return;
    const looks = { revoked: "share-revoke-done", named: "share-revoke-named", unchecked: "state-error-inline" };
    revokeBox.append(h("span", looks[notice.kind], notice.text));
    const left = notice.left;
    if (left === null) return;
    const revoke = textButton("Revoke these", "share-revoke-left danger-button compact-button", () => {
      resets.notice = null;
      void resets.revoke(left.tokens, left.complete);
    });
    revokeBox.append(revoke);
  }

  // renderRows builds the link rows of the session's link versions. A row that was just reset gets a
  // short line saying the old link no longer works. A newer call wins over one that still derives.
  async function renderRows(): Promise<void> {
    const n = ++renders;
    const key = versionsKey();
    let built: ShareLink[];
    try {
      built = await links();
    } catch (err) {
      if (n !== renders) return;
      clear(body);
      // Trying again needs a fresh dialog: the links are rebuilt from scratch, and closing first
      // frees this one (two dialogs never stack up by accident). Close stays next to the error
      // (P2-FIX-05).
      body.append(
        renderError(err, () => {
          close();
          void openShareDialog(session, o);
        }),
      );
      body.append(h("div", "dialog-actions", closeBtn));
      return;
    }

    if (n !== renders) return;
    const justReset = new Set(notes);
    notes.clear();
    shown = key;
    // Somebody else's reset can rebuild the rows under a press: the focus stays on the same control of the same
    // link. The first rows take it from Close.
    const focus = body.querySelector(".share-row") === null ? null : captureFocus(body);
    clear(body);
    body.append(h("p", {}, "Anyone with a link can open this room. Send it only to people you trust."));
    for (const l of built) body.append(shareRow(l, justReset.has(l.role)));
    body.append(revokeBox);
    if (session.role === "edit") {
      body.append(h("p", "hint", "Only the owner can share a view-only link."));
    }
    if (session.role === "owner") {
      // It opens a dialog, so it is a secondary button (P2-FIX-28).
      const ownerKey = textButton("Owner key…", "owner-key-button secondary-button", () => {
        close(); // closing drops all link strings of this dialog
        openKeyOf(session, () => o.onOwnerKeySaved?.());
      }, "share:key");
      body.append(ownerKey);
    }
    body.append(h("div", "dialog-actions", closeBtn));
    patch(); // the message of a failed reset has a button too
    restoreFocus(body, focus);
  }

  if (session.role !== "owner") {
    await update();
    return;
  }
  // The server names the current versions. When it does not answer at once, the last known links are
  // shown until it does.
  const unanswered = (): void => {
    if (view === resets.current() && resets.checked === "waiting") resets.checked = "no";
  };
  const check = resets.refresh().then(unanswered, unanswered);
  if (session.info.linkVersions === undefined) await check;
  else await Promise.race([check, new Promise((resolve) => setTimeout(resolve, CHECK_GRACE_MS))]);
  if (!body.isConnected) return;
  const late = resets.checked === "waiting";
  await update();
  await check;
  if (!body.isConnected) return;
  patch();
  if (late && resets.checked === "no") announce(LINKS_NOT_CHECKED);
  // Under a question or a reset the links stay as they are; its end brings them up to date.
  if (!view.idle() || resets.sending()) return;
  // What an earlier dialog left behind: a reset whose answer got lost, and tokens still to revoke.
  await resets.settle();
  await update();
  await resets.revokeRest();

  // shareRow renders one shareable link: label, read-only input (selected on focus), Copy and a QR
  // toggle — or the legacy text when the link cannot be rebuilt (Phase 1 room, link version 0, which
  // the owner can reset). The owner also gets a Reset link button on every row.
  function shareRow(l: ShareLink, justReset: boolean): HTMLElement {
    const row = h("div", { class: "share-row", "data-role": l.role });
    const key = (name: string): string => `share:${l.role}:${name}`;
    row.append(h("h3", {}, l.role === "edit" ? "Join link — can edit" : "View link — view only"));
    if (justReset) {
      row.append(h("p", { class: "share-reset-note", role: "status" }, NEW_LINK));
    }
    const resetStatus = h("span", "share-reset-status");
    const addReset = (): void => {
      if (session.role !== "owner") return;
      // It disconnects everyone who uses the link: a gap from Copy (P2-FIX-37), and the quiet look
      // of a remove action (P2-FIX-54). The red button is the last step, in the question.
      const btn = textButton("Reset link", "share-reset remove-button", () => void resetRow(l.role), key("reset"), l.role === "edit" ? "Reset the join link" : "Reset the view link");
      row.append(btn, resetStatus);
    };
    if (l.link === null) {
      row.append(
        h(
          "p",
          "share-legacy",
          "This room was made before Kanished could show links again. The original link still works. Reset it to show it here.",
        ),
      );
      addReset();
      return row;
    }
    const link = l.link;
    // The heading above is no label of the field: a screen reader gets the name here (P2-FIX-37).
    const input = h("input", { type: "text", readonly: true, class: "share-link", "data-focus-key": key("link"), "aria-label": l.role === "edit" ? "Join link" : "View link" });
    input.value = link;
    input.addEventListener("focus", () => input.select());
    // The link of a member is their own: when it was reset, their page is gone.
    const now = (): string | Promise<string> => (session.role === "owner" ? toHandOut(l.role) : link);
    const say = (text: string): void => {
      const note = part(l.role, "share-copy-note");
      if (note !== null) note.textContent = text;
    };
    const copy = textButton("Copy", "share-copy", () => {
      const copied = (): void => {
        const button = part(l.role, "share-copy");
        if (button === null) return;
        if (button !== copy) button.focus();
        showCopied(button, "Copy");
        say("");
      };
      copyText(now(), copied, byHand);
    }, key("copy"));
    const note = h("span", { class: "share-copy-note", role: "status" });
    const byHand = (): void => {
      part(l.role, "share-link")?.focus(); // which selects it
      say(copyHint());
    };
    // On a phone the link mostly goes into another app: the phone's own share sheet (P2-FIX-54).
    let native: HTMLButtonElement | null = null;
    if (isPhoneLayout() && typeof navigator.share === "function") {
      native = textButton("Share link", "share-native", async () => {
        say("");
        try {
          await navigator.share({ url: await now() });
        } catch (err) {
          // AbortError: the person closed the sheet. InvalidStateError: a second tap while it opens.
          if (!(err instanceof DOMException && ["AbortError", "InvalidStateError"].includes(err.name))) say("Sharing did not work. Use Copy.");
        }
      }, key("native"));
    }
    const forQr = async (): Promise<string> => {
      const text = await now();
      if (!row.isConnected) part(l.role, "share-qr-toggle")?.click();
      return text;
    };
    const qr = qrToggle("share-qr-toggle", session.role === "owner" ? forQr : link, `QR code of the ${l.role === "edit" ? "join" : "view"} link`);
    qr.button.dataset.focusKey = key("qr");
    row.append(input, h("div", "share-actions", native, copy, qr.button, note), qr.box);
    addReset();
    return row;
  }
}
