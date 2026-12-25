// The page /oauth/authorize (P3-08c, FR-MCP-10, PROTOCOL.md §12): an AI app sent the person here to sign in. The page
// says who asks, lets the person choose the boards, makes an AI connection and sends the browser back to the app.
//
// It shows one face at a time. Nothing is made before the person pressed Connect. From then on the page holds the
// token of the connection in one variable (made) until the app has its code: when the last step fails, only that step
// is tried again. The token and the code never get into the address of this page, the storage, the DOM or an error.
//
// Anybody can register an app, so before the person pressed anything the page leaves only to a website that Kanished
// knows, and after that only to an address that it knows, or after a Connect that the person confirmed.
import { ApiClient, ApiError } from "../api/client";
import type { SignInRequest } from "../api/client";
import { errorCode, messageFor } from "../api/messages";
import { aiTokenShown, connectAiApp, disconnectAiApp, freeName, leftOpen, listAiApps, mayAllow, newAiAppToken, readAiApp } from "../device/ai";
import type { AiAppState, AiFailure, AiLeft, AiResult } from "../device/ai";
import { syncMyBoards } from "../device/my-boards";
import { MAX_MEMBER_NAME } from "../model/types";
import { announce, announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { nothingFocused } from "../ui/focus-keep";
import { renderLoading } from "../ui/states";
import { formatDateTime } from "../ui/time";
import { addressName, askerOf, isOdd, plainName } from "./ai-asker";
import type { Asker } from "./ai-asker";
import { AI_TRADE_OFF, aiRooms, boardNames, CONNECTING, connectForm, lastUsedText, RIGHTS, tellApart } from "./ai-boards";
import { renderBrandLine, renderErrorPage } from "./error-page";

export const CONSENT_OWN = "Go on only if you started this yourself in the AI app a moment ago. If somebody sent you a link to this page, cancel.";
export const CONSENT_UNKNOWN = "Kanished does not know this address, and an app can give itself any name. Go on only if you trust the address.";
// Kanished knows the website, but not this address on it. host is the website.
export const consentOdd = (host: string): string =>
  `Kanished knows ${host}, but not this address on it, and an app can give itself any name. Go on only if you trust the whole address.`;
export const CONSENT_AGAIN =
  "Did you connect this app before and want to sign in again? Use the same boards. The earlier sign-in stops working. For a second account, choose boards instead.";
export const CONSENT_NO_BOARDS =
  "Start again in the browser where you use them, for example claude.ai on your computer. The connection then also works in the app on your phone.";
export const CONSENT_OPEN = "You can also open your boards here first. Then start again in the AI app.";
export const CONSENT_NOT_OWNER = "Only the owner of a board can connect an AI app to it. You own none of the boards in this browser.";
export const CONSENT_FULL = "Open one of your boards, then API tokens, to disconnect one.";
// The address of a local program does not say which one it is, so its earlier connection is named and never offered.
// True also for one whose sign-in was never finished.
export const consentTwin = (name: string, when: string): string => `“${name}” is on your list of connected apps already, since ${when}. This adds one more. ${CONSENT_FULL}`;
export const CONSENT_ENDED = "The earlier sign-in of this app has ended.";
export const CONSENT_MAYBE_ENDED = "The earlier sign-in of this app may have ended.";
export const CONSENT_NOT_ENDED = "The app may still have access. Open one of your boards, then API tokens, to end it.";

const SYNC_MS = 3000; // the longest that the person waits for the list of their boards

export interface ConsentOpts {
  navigate(path: string): void;
  query: string; // of the page, without "?"
  leave(url: string): void; // goes to the AI app, in place of this page
  api?: ApiClient; // a testing seam
}

// hasSentence reports whether the server refused with a sentence for the person.
const hasSentence = (err: unknown): err is ApiError =>
  err instanceof ApiError && err.status >= 400 && err.status < 500 && err.code !== "bad_response";
// isRefused reports whether that stays the same however often it is asked.
const isRefused = (err: unknown): err is ApiError => hasSentence(err) && err.status !== 429;
const textOf = (err: unknown): string => (hasSentence(err) ? err.message : messageFor(errorCode(err)));
const title = (text: string): HTMLElement => h("h2", { tabindex: "-1" }, text);

// renderConsent renders the page into root.
export function renderConsent(root: HTMLElement, o: ConsentOpts): void {
  const api = o.api ?? new ApiClient();
  const page = h("div", {});
  root.replaceChildren(page);
  let address = ""; // the exact return address
  let asker: Asker;
  let name = ""; // what the app calls itself
  // A connection whose token the app does not have yet. isNew: made on this page, so Cancel ends it.
  let made: { id: string; token: string; isNew: boolean } | null = null;
  let ended = ""; // what became of the earlier sign-in that this page replaced
  // Boards that this browser could not close for another app, or on an earlier visit, say nothing about this sign-in.
  const before = new Set(leftOpen().map((l) => l.connectionId));
  const leftHere = (): AiLeft[] => leftOpen().filter((l) => !before.has(l.connectionId));

  // syncSoon brings the person's list of boards up to date. A sync that fails or takes long does not stop the sign-in.
  const syncSoon = (): Promise<unknown> => Promise.race([syncMyBoards(api), new Promise((resolve) => setTimeout(resolve, SYNC_MS))]);

  // ---- Faces -------------------------------------------------------------------------------------

  function show(...parts: (HTMLElement | null)[]): void {
    page.replaceChildren(renderBrandLine(), h("section", "my-boards", ...parts));
    if (nothingFocused()) page.querySelector("h2")?.focus();
  }
  const back = (to: string | undefined): HTMLElement[] => (to === undefined ? [] : [textButton(`Back to ${asker.short}`, "secondary-button consent-back", () => o.leave(to))]);
  const cancelButton = (): HTMLButtonElement => textButton("Cancel", "ai-cancel secondary-button", () => void cancel());

  // end is the last face: what came of it, what else there is to say or do, and the way back when there is one.
  const end = (head: string, text: string, to?: string, ...more: HTMLElement[]): void => show(title(head), h("p", {}, text), ...more, ...back(to));

  // problem is the face of a request that leads nowhere, or, with onRetry, of one that could not be read yet.
  function problem(text: string, to?: string, onRetry?: () => void): void {
    const head = onRetry === undefined ? "This sign-in link does not work" : "The sign-in could not start";
    page.replaceChildren(renderErrorPage({ title: head, text, onRetry, actions: back(to), onBack: to === undefined ? () => o.navigate("/") : undefined }));
  }

  // who says who asks. The address is what counts; the name is only what the app says.
  const who = (): (HTMLElement | null)[] => [
    title("Connect this AI app?"),
    h(
      "div",
      "consent-who",
      h("p", "consent-at", asker.at),
      name === "" ? null : h("p", "consent-name", "calls itself “", h("bdi", {}, name), "”"),
      asker.isLocal && asker.isKnown ? h("p", {}, "It is a program on this device.") : null,
    ),
    asker.isKnown ? null : h("p", "ai-warning", isOdd(asker) ? consentOdd(asker.short) : CONSENT_UNKNOWN),
    h("p", "ai-trade-off", AI_TRADE_OFF),
  ];

  async function load(): Promise<void> {
    show(renderLoading());
    const synced = syncSoon();
    let request: SignInRequest;
    try {
      request = await api.readSignIn(o.query);
    } catch (err) {
      if (page.isConnected) problem(textOf(err), undefined, isRefused(err) ? undefined : () => void load());
      return;
    }
    address = request.redirectUri;
    const to = request.redirectTo;
    const found = askerOf(address);
    if (!page.isConnected) return;
    if (found === null) return problem("This browser cannot open the address of the AI app.");
    asker = found;
    name = plainName(request.clientName, MAX_MEMBER_NAME);
    // A link alone must not make this browser send a request to a program on the device.
    if (to !== undefined) return asker.isKnown && !asker.isLocal ? o.leave(to) : problem("The AI app sent something wrong. Start again in the AI app.", to);
    await synced;
    const rooms = aiRooms();
    const apps = rooms.some(mayAllow) ? await earlier() : null;
    if (!page.isConnected) return;
    if (apps === null) {
      const none = rooms.length === 0;
      show(
        title(none ? "This browser does not know your boards" : "You own no board here"),
        h("p", {}, none ? CONSENT_NO_BOARDS : CONSENT_NOT_OWNER),
        h("p", {}, CONSENT_OPEN),
        h("div", "ai-actions", textButton("Open my boards here", "", () => o.navigate("/my-boards")), cancelButton()),
      );
    } else if (apps.length > 0) again(apps);
    else choose();
  }

  // earlier returns the connections of this app, the newest first. The address of a local program does not say which
  // program it is.
  async function earlier(): Promise<AiAppState[]> {
    const found = listAiApps();
    if (asker.isLocal || !found.ok) return [];
    const read = await Promise.all(found.apps.filter((a) => a.address === address && !a.ending).map((a) => readAiApp(a.id, api)));
    return read.flatMap((r) => (r.ok && !r.app.gone && r.app.boards.some((b) => b.status === "open") ? [r.app] : []));
  }

  // choose shows the boards. why: what kept the person from using the same ones as before.
  function choose(why = ""): void {
    const found = listAiApps();
    const apps = found.ok ? found.apps : [];
    const plain = (asker.isKnown && name) || addressName(asker);
    // The names that freeName gave count too.
    const twin = asker.isLocal ? apps.find((a) => !a.ending && a.name.replace(/ \d+$/, "") === plain) : undefined;
    const form = connectForm({
      id: "consent",
      title: h("h3", { id: "consent-form", class: "token-form-title" }, "Choose boards"),
      head: [why !== "" && h("p", "field-error", why), twin !== undefined && h("p", "consent-twin", consentTwin(twin.name, formatDateTime(twin.connectedAt)))],
      foot: [h("p", "ai-trade-off", CONSENT_OWN)],
      ask,
      // The name goes to all members of the boards: an app that Kanished does not know cannot choose it.
      send: (boards) => signIn(true, () => connectAiApp({ name: freeName(plain, apps.map((a) => a.name)), address, boards }, api)),
      cancel: () => void cancel(),
    });
    show(...who(), form.el);
    if (why !== "") announceAlert(why);
  }

  // again offers the connections of this app that are there already.
  function again(apps: AiAppState[]): void {
    const error = fieldError({ message: "" });
    const stop = cancelButton();
    const buttons = [stop, textButton("Choose boards", "secondary-button", () => choose())];
    const use = async (id: string, button: HTMLButtonElement): Promise<void> => {
      if (!(await ask())) return;
      error.clear();
      for (const b of buttons) b.disabled = true;
      button.textContent = CONNECTING;
      announce(CONNECTING);
      const failed = await signIn(false, async () => ({ id, ...(await newAiAppToken(id, api)) }));
      if (failed === null) return;
      if (failed.code === "ai_gone") return choose(failed.message);
      for (const b of buttons) b.disabled = failed.keep === true && b !== button && b !== stop;
      button.textContent = "Try again";
      button.after(error.el); // the list can be longer than the screen
      error.show(failed.message);
      if (nothingFocused()) button.focus();
    };
    const rows = apps.map(({ id, name: called, boards, connectedAt, lastUsedDay }) => {
      const list = h("ul", "consent-boards");
      for (const b of boards) {
        if (b.status !== "open" && b.status !== "unknown") continue;
        const mark = tellApart(b, boards);
        list.append(h("li", {}, h("strong", "token-row-name", b.name || "Unnamed board"), ` ${b.access === null ? "Not known" : RIGHTS[b.access]}`, mark !== "" && h("span", "ai-row-mark", mark)));
      }
      const button = textButton("Use these boards", "", () => void use(id, button));
      buttons.push(button);
      // The name is the one that the boards and the API tokens page show, so it tells two accounts apart.
      const about = h("div", { id: `consent-${id}`, class: "token-row-main" }, h("span", "token-row-name", called || "AI app"), list, h("p", "hint", `Connected: ${formatDateTime(connectedAt)} · ${lastUsedText(lastUsedDay)}`));
      button.setAttribute("aria-describedby", about.id);
      return h("div", "code-row token-row", about, button);
    });
    show(...who(), h("p", {}, CONSENT_AGAIN), h("p", "ai-trade-off", CONSENT_OWN), h("div", "code-rows", ...rows), h("div", "ai-actions", buttons[1], stop));
  }

  // ---- Connect and Cancel ------------------------------------------------------------------------

  // ask is the second question before an app that Kanished does not know gets anything.
  const ask = async (): Promise<boolean> =>
    asker.isKnown || made !== null || confirmDialog({
      title: `Connect ${asker.at}?`,
      message: "Kanished does not know this address. Whoever is behind it can read the boards you chose, and change those with “Read and edit”.",
      confirmLabel: "Connect",
      danger: true,
    });

  // signIn makes the connection or its new token, once, and sends the consent. null: the page went on by itself.
  async function signIn(isNew: boolean, make: () => Promise<AiResult<{ id: string; token: string }>>): Promise<(AiFailure & { keep?: boolean }) | null> {
    if (made === null) {
      const r = await make();
      if (!r.ok) {
        if (r.unsure === true) ended = CONSENT_MAYBE_ENDED;
        const left = leftHere();
        const more = [r.code === "ai_full" ? CONSENT_FULL : "", ended, left.length === 0 ? "" : `${boardNames(left)}: ${CONSENT_NOT_ENDED}`];
        return { ...r, message: [r.message, ...more].filter(Boolean).join(" ") };
      }
      made = { id: r.id, token: r.token, isNew };
      if (!isNew) ended = CONSENT_ENDED;
      await syncSoon(); // so that the person's other browsers can manage the app
    }
    if (!page.isConnected) return null;
    let to: string;
    try {
      to = await api.answerSignIn(o.query, made.token);
    } catch (err) {
      if (isRefused(err)) {
        const trouble = await takeBack();
        if (page.isConnected) problem(`${err.message} ${trouble}`.trim());
        return null;
      }
      return { ok: false, code: errorCode(err), message: textOf(err) + (ended === "" ? "" : ` ${ended} Finish this one.`), keep: true };
    }
    if (!page.isConnected) return null;
    const { id } = made;
    made = null;
    await aiTokenShown(id);
    if (!page.isConnected) return null;
    // A page of a website replaces this one: closed before that, the app would never get its code.
    end("Connected", !asker.short.endsWith(":") ? `Going back to ${asker.short}…` : "Go back to the AI app. You can close this page.", to);
    o.leave(to);
    return null;
  }

  // takeBack gives up a connection that the app did not get. It returns what the person has to know about it.
  async function takeBack(): Promise<string> {
    const given = made;
    made = null;
    let open = false;
    if (given?.isNew === true) {
      const r = await disconnectAiApp(given.id, api);
      const now = listAiApps();
      // It is not in the list any more when the person disconnected it in another tab.
      open = !r.ok && !(now.ok && now.apps.every((a) => a.id !== given.id));
      await syncSoon(); // so that the person's other browsers do not keep the app
    }
    return `${open || leftHere().length > 0 ? CONSENT_NOT_ENDED : ""} ${ended}`.trim();
  }

  // cancel gives up and tells the app. trouble: what takeBack said, when only the app has to be told again.
  async function cancel(trouble?: string): Promise<void> {
    show(renderLoading("Cancelling…"));
    const said = trouble ?? (await takeBack());
    let to: string | undefined;
    let why = "";
    try {
      to = await api.answerSignIn(o.query, null);
    } catch (err) {
      if (!isRefused(err)) why = `The AI app does not know it yet. ${textOf(err)}`;
    }
    if (!page.isConnected) return;
    const more = why === "" ? [] : [h("p", "field-error", why), textButton("Try again", "secondary-button", () => void cancel(said))];
    end(said === "" ? "Nothing was connected" : "The sign-in was cancelled", said || "You can close this page.", to, ...more);
    if (why !== "") announceAlert(why);
    if (to !== undefined && said === "" && asker.isKnown) o.leave(to);
  }

  void load();
}
