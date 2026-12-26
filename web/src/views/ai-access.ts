// The AI apps (P3-19, FR-TOKEN-01/02/05/08): the first part of the API tokens page. It begins with the question which
// app to connect (views/ai-ways.ts); the connected ones follow. An AI app signs in or gets one token, and works on
// the boards the person opens to it, here or on any other board of theirs. The part has three faces, one at a time:
// the question with the connected apps, the form that connects one with a token, and a new token, shown once.
//
// All work is done by device/ai.ts, which never throws: a result is ok or has a text, and names the
// boards that may still be open. A change of one board is sent at once and shown in its own row, so
// nothing jumps and the focus stays. The token exists only in the panel of views/token-once.ts.
import { listen } from "../listen";
import type { ApiClient } from "../api/client";
import { ApiClient as Client } from "../api/client";
import { messageFor } from "../api/messages";
import {
  aiTokenShown,
  connectAiApp,
  disconnectAiApp,
  finishAiSteps,
  forgetAiLeft,
  freeName,
  hasAiSteps,
  LANDED_MS,
  listAiApps,
  mayAllow,
  mayEnd,
  newAiAppToken,
  readAiApp,
  removeAiBoard,
  setAiBoard,
  setAiRights,
  watchAiApps,
} from "../device/ai";
import type { AiApp, AiAppBoard, AiAppState, AiFailure, AiLeft, AiResult } from "../device/ai";
import { codeState, watchMyBoards } from "../device/my-boards";
import { MAX_MEMBER_NAME } from "../model/types";
import { codePoints, trimName } from "../model/validate";
import type { RoomSession } from "../room/session";
import { announce, announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { clear, h, nextId, textButton } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { captureFocus, nothingFocused, restoreFocus } from "../ui/focus-keep";
import { onEnter, onEscape } from "../ui/keys";
import { inlineError, renderEmpty, renderLoading } from "../ui/states";
import { formatDateTime } from "../ui/time";
import { aiAddress, aiSnippets } from "./snippets";
import type { AiKind } from "./snippets";
import { renderAiWays } from "./ai-ways";
import { askerOf } from "./ai-asker";
import { AI_TRADE_OFF, aiRooms, boardNames, boardPicker, choiceOf, connectForm, lastUsedText } from "./ai-boards";
import type { Board, Choice, Row } from "./ai-boards";
import { renderTokenOnce } from "./token-once";
import type { TokenOnce } from "./token-once";

export const AI_DISCONNECT_HINT = "Removing Kanished in the AI app does not end access here. Disconnect it here too.";
export const AI_NAME_ERROR = "Give the AI app a name (up to 40 characters).";
export const AI_NONE = "No AI app is connected in this browser.";
export const AI_ELSEWHERE = "To end the access of an app from another device, disconnect it under “Active tokens”.";
export const AI_REMOVE =
  "This ends its access only to the boards that this browser knows of. It may go on working if another browser manages it now.";
export const AI_END_HERE = "End it here, or open that board and disconnect the app under “Active tokens”.";
export const AI_END_THERE =
  "This browser can't end it: open that board with its join link or owner link, then API tokens, and disconnect the app under “Active tokens”.";
export const AI_NOT_ENDED = "That did not work. Try again, or disconnect the app on that board.";
// True while the app is still fetching its tokens, when it never did, and when its sign-in has ended.
export const AI_NOT_SIGNED_IN = "Nobody is signed in now. If you just connected it, wait a minute. Otherwise start again in the AI app, or disconnect it here.";
// Every opening of a board makes a new token, whose member is a new one (PROTOCOL.md §9.1).
export const AI_NEW_MEMBER = "Saved. An app that gets a board back is a new member there: assign its cards again.";
export const AI_UNSEEN = "The last new token was never shown. Make another one.";

const SAVED_MS = 2000;
const RELOAD_MS = 300; // another tab writes several times during one change

export interface AiAccessView {
  el: HTMLElement;
  // holds: a new token is on screen ("token"), or one is being made that nobody has seen ("making").
  holds(): "token" | "making" | null;
  focusToken(): void;
  giveUp(): void; // the person leaves without the token
  refresh(): void; // the tokens of this board changed
  setListed(web: boolean): void; // whether "Active tokens" lists a web AI app
  kind(): AiKind; // the app the person wants to connect
  lock(on: boolean): void; // a local token is on screen or being made
  close(): void;
}

// renderAiAccess builds the part. onStep says when a step (the form or a token) wants the page for
// itself; onChanged says that tokens of this board may have changed, onRead that an app was read (appTokens); onCode
// opens the page of the personal code. local makes a token for the bridge. api is a testing seam.
export function renderAiAccess(
  session: RoomSession,
  o: { onStep: (active: boolean) => void; onChanged: () => void; onRead?: () => void; onCode?: () => void; local: HTMLElement; api?: ApiClient },
): AiAccessView {
  const api = o.api ?? new Client();
  const id = nextId("ai");
  let closed = false;
  let making = false; // a token is being made: one at a time, because its panel is the only place it shows
  let givenUp = false;
  let listed = false;
  let once: TokenOnce | null = null;
  const cards = new Map<string, Card>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, work: () => void): void => {
    timers.push(setTimeout(work, ms));
  };

  const title = h("h3", { class: "ai-title", tabindex: "-1" }, "Connected apps");
  const leftSlot = h("div", "ai-left-slot");
  const listSlot = h("div", "ai-list-slot");
  const start = textButton("Connect with a token", "ai-connect secondary-button", () => openForm());
  const mayConnect = aiRooms(session.roomId).some(mayAllow);
  const ways = renderAiWays(id, mayConnect, o.local, start);
  const home = h("div", "ai-home", ways.el, title, listSlot);
  const stepSlot = h("div", "ai-step");
  const tradeOff = h("p", "ai-trade-off", AI_TRADE_OFF);
  const el = h("div", "ai-access", mayConnect && tradeOff, leftSlot, home, stepSlot);

  // ---- Steps: the form, and the token ------------------------------------------------------------

  // showStep puts one step in the place of the connected apps; null brings them back.
  function showStep(step: HTMLElement | null): void {
    clear(stepSlot);
    if (step) stepSlot.append(step);
    home.hidden = step !== null;
    tradeOff.hidden = once !== null; // it was read before; now only the token counts
    o.onStep(step !== null);
  }

  function endStep(): void {
    once?.wipe();
    once = null;
    showStep(null);
    renderList();
  }

  function setMaking(on: boolean): void {
    making = on;
    if (on) givenUp = false;
    start.disabled = on;
    for (const card of cards.values()) card.lock();
  }

  // showToken names the app, so that its token does not end up in another one.
  function showToken(app: { id: string; name: string }, token: string, again: boolean): void {
    once = renderTokenOnce({
      token,
      address: aiAddress(location.origin),
      lead: again
        ? `The old token of “${app.name}” does not work any more. The new one is shown only once: give it to that app.`
        : `Give it to “${app.name}”. It is shown only once, and anyone with it can use the boards you chose.`,
      snippets: aiSnippets(token, location.origin, again, again ? "web" : ways.kind()),
      level: "h4",
      onDone: () => {
        endStep();
        title.focus();
      },
    });
    showStep(once.el);
    once.focusTitle();
    void aiTokenShown(app.id);
  }

  // openForm shows the form that connects an AI app.
  function openForm(): void {
    const apps = listAiApps();
    // The members count too: another person can have connected the same app (People and Assign show the names). A
    // revoked one does not, so the same app is found again by its name (P3-FIX-13).
    const members = Object.entries(session.state.members).flatMap(([id, m]) => (session.isRevoked(id) ? [] : m));
    const taken = [...(apps.ok ? apps.apps : []), ...members].map((x) => x.name);
    const kind = ways.kind();
    const heading = h("h4", { id: `${id}-form`, class: "token-form-title", tabindex: "-1" }, "Connect with a token");
    const name = h("input", { type: "text", id: `${id}-name`, class: "ai-name", autocomplete: "off" });
    name.value = freeName(kind === "code" ? "Claude Code" : kind === "codex" ? "Codex" : "", taken);
    const nameErr = fieldError({ message: "" }, name);
    const typed = (): string => trimName(name.value);
    const back = (): void => {
      endStep();
      start.focus();
    };
    const form = connectForm({
      id,
      here: session.roomId,
      title: heading,
      head: [h("div", "ai-field", h("label", { class: "field-label", for: name.id }, "Name"), name, nameErr.el)],
      // The name stays as it was sent while the request is on its way.
      lock: (on) => {
        name.disabled = on;
      },
      check: () => {
        if (typed() && codePoints(typed()) <= MAX_MEMBER_NAME) return true;
        nameErr.show(AI_NAME_ERROR);
        name.focus();
        return false;
      },
      send: async (boards) => {
        setMaking(true);
        const result = await connectAiApp({ name: typed(), boards }, api);
        setMaking(false);
        if (closed) return null;
        take(result);
        o.onChanged();
        if (!result.ok) return result;
        showToken({ id: result.id, name: typed() }, result.token, false);
        return null;
      },
      cancel: back,
    });
    onEnter(name, form.submit);
    // Escape closes the form first, the page after it.
    onEscape(form.el, back, () => !making);
    showStep(form.el);
    heading.focus();
  }

  // ---- The boards --------------------------------------------------------------------------------

  // boardsOf puts what an app may do beside the boards of this browser. The boards it has come before
  // the others.
  function boardsOf(has: AiAppBoard[]): Board[] {
    const mine = new Map(aiRooms(session.roomId).map((r) => [r.roomId, choiceOf(r)]));
    const used = has.map((b): Board => {
      const choice = b.status === "open" ? (b.access ?? "unknown") : b.status === "unknown" ? "unknown" : "none";
      return { roomId: b.roomId, name: b.name, choice, may: b.mayChange, status: b.status, message: b.message };
    });
    for (const b of used) mine.delete(b.roomId);
    const all = [...used, ...mine.values()];
    return [...all.filter((b) => b.roomId === session.roomId), ...all.filter((b) => b.roomId !== session.roomId)];
  }

  // ---- One connected app -------------------------------------------------------------------------

  interface Card {
    el: HTMLElement;
    show(app: AiApp): void; // reads the app again
    ask(): Promise<void>; // asks again whether an app is signed in, when none was
    outdated(): boolean; // what it shows may not be true any more
    lock(): void; // New token waits while another token is being made
  }

  function appCard(first: AiApp): Card {
    const appId = first.id;
    const name = first.name || "AI app";
    const { address } = first; // an app that signed in gets a new token only by signing in again
    const heading = h("h4", { id: `${id}-app-${appId}`, class: "ai-app-name" }, name);
    // The time tells two connections of the same app apart.
    const connected = `Connected: ${formatDateTime(first.connectedAt)}`;
    const used = h("p", "ai-app-used", connected);
    const host = askerOf(address)?.at ?? "an app";
    // Whether the sign-in was finished is known only after the app was read.
    const from = address ? h("p", "ai-app-line", host) : null;
    const body = h("div", "ai-app-body", renderLoading("Loading the boards…"));
    const problem = h("p", "ai-app-problem");
    const renew = textButton("New token", "ai-new-token secondary-button compact-button", () => {
      const question = { title: `Make a new token for “${name}”?`, message: "The old token stops working at once. You then give the new one to the AI app.", confirmLabel: "Make a new token", danger: true };
      void act(renew, "Making…", question, async () => {
        if (making || once) return; // another app was faster while the question was open
        setMaking(true);
        const result = await newAiAppToken(appId, api);
        setMaking(false);
        if (closed) return;
        take(result);
        if (result.ok) showToken({ id: appId, name }, result.token, true);
        else fail(result);
      });
    }, undefined, `New token for ${name}`);
    const end = textButton("Disconnect", "ai-disconnect danger-button compact-button", () => {
      const remove = gone; // what the question says counts, also when the app is read again meanwhile
      const question = remove
        ? { title: `Remove “${name}”?`, message: AI_REMOVE, confirmLabel: "Remove", danger: true }
        : { title: `Disconnect “${name}”?`, message: "It loses access to all boards at once.", confirmLabel: "Disconnect", danger: true };
      void act(end, remove ? "Removing…" : "Disconnecting…", now.ending ? null : question, async () => {
        const result = await disconnectAiApp(appId, api, remove);
        if (closed) return;
        take(result);
        if (result.ok) listed = false; // until the token list was read again
        o.onChanged();
        renderList();
        if (!result.ok) fail(result);
        else if (!result.later) announce(result.gone ? `${name} is removed from this browser.` : `${name} is disconnected.`);
      });
    }, undefined, `Disconnect ${name}`);
    const card = h("li", { class: "ai-app", "aria-labelledby": heading.id }, h("div", "ai-app-head", heading, used), from, body, problem, h("div", "ai-actions", renew, end));
    let picker: ReturnType<typeof boardPicker> | null = null;
    let runs = 0;
    let reading = false;
    let saving = 0; // rows that are being saved
    let resting = 0; // rows that say "Saved": it has its time before the rows are made new
    let stale = false; // the app was to be read again meanwhile
    let unsure = false; // the answer to a change got lost
    let loadError = ""; // why the boards are not there
    let gone = false; // this browser cannot manage the app any more
    let acting = false; // one of the two buttons is at work
    let now = first;
    let away = false; // no app was signed in when this was read last
    let waits = 0;
    const ended = new Set<string>(); // boards that the person closed here: they read what comes with that

    const callEnd = (word: string, label: string): void => {
      end.textContent = word;
      end.setAttribute("aria-label", label);
    };
    const lock = (): void => {
      renew.disabled = acting || making;
      end.disabled = acting;
    };
    lock();
    // fail says why a button did not work, unless the card says the same already.
    const fail = (result: AiFailure): void => {
      clear(problem);
      if (result.message !== loadError) problem.append(inlineError(result.message));
      announceAlert(result.message);
    };
    const line = (text: string): HTMLElement => h("p", "ai-app-line", text);
    // fill replaces the body and gives the focus back to the same list box.
    const fill = (...parts: HTMLElement[]): void => {
      const focus = captureFocus(body);
      const lost = body.contains(document.activeElement);
      body.replaceChildren(...parts);
      restoreFocus(body, focus);
      if (lost && nothingFocused()) end.focus();
    };

    function show(app: AiApp): void {
      now = app;
      if (saving > 0) {
        stale = true;
        return;
      }
      renew.hidden = app.ending || address !== "";
      if (app.ending) {
        runs++;
        reading = false;
        picker = null;
        fill(line("Disconnecting is not finished yet."));
        callEnd("Try again", `Try again: disconnect ${name}`);
        return;
      }
      if (resting > 0) stale = true;
      else void load();
    }

    async function load(): Promise<void> {
      const run = ++runs;
      reading = true;
      const result = await readAiApp(appId, api);
      if (closed || run !== runs) return;
      reading = stale = false;
      if (!result.ok && result.code === "ai_gone") {
        // Another browser disconnected it: the card goes.
        const focused = card.contains(document.activeElement);
        renderList();
        if (focused && nothingFocused()) title.focus();
        return;
      }
      gone = result.ok && result.app.gone;
      loadError = gone ? messageFor("ai_gone") : result.ok ? "" : result.message;
      if (problem.textContent === loadError) clear(problem); // the body says it now
      if (!result.ok) {
        picker = null;
        const retry = textButton("Try again", "retry-button", () => {
          fill(renderLoading("Loading the boards…"));
          void load();
        }, `${id}:retry`, `Try again: ${name}`);
        fill(h("p", "ai-app-line", inlineError(result.message), retry));
        return;
      }
      unsure = false;
      const { app } = result;
      if (app.gone) {
        away = false;
        picker = null;
        renew.hidden = true;
        callEnd("Remove", `Remove ${name}`);
        fill(line(loadError));
        return;
      }
      const opened = picker?.isOpen() ?? false;
      const boards = boardsOf(app.boards.filter((b) => b.status !== "gone"));
      for (const b of boards) if (ended.has(b.roomId) && b.choice === "none") b.message = AI_NEW_MEMBER;
      const saved = new Map(boards.map((b) => [b.roomId, b.choice]));
      const open = new Set(boards.filter((b) => b.choice !== "none").map((b) => b.roomId));
      picker = boardPicker(id, session.roomId, boards, "open", (row) => void save(row, saved, open), opened);
      facts(app);
      wait();
      fill(picker.el, ...(app.tokenUnseen && !from ? [line(AI_UNSEEN)] : []));
      o.onRead?.();
    }

    function facts(app: AiAppState): void {
      used.textContent = `${connected} · ${lastUsedText(app.lastUsedDay)}`;
      if (!from) return;
      const said = `Signed in from ${host}. To sign in again, start in the AI app.`;
      if (away && app.signedIn) announce(said);
      away = !app.signedIn;
      from.textContent = app.signedIn ? said : `${host}: ${AI_NOT_SIGNED_IN}`;
    }

    // An app gets its tokens after this browser knows of it, within the minute that its code lives, and nothing else
    // tells this page. So ask looks a few times. The rows stay as they are, because the person may be using one.
    function wait(): void {
      const turn = ++waits;
      for (const seconds of [2, 5, 10, 20, 40, 62]) after(seconds * 1000, () => {
        if (turn === waits) void ask();
      });
    }
    async function ask(): Promise<void> {
      if (!away || reading || saving > 0) return;
      const run = ++runs;
      reading = true; // a change that begins now is followed by reading all again
      const result = await readAiApp(appId, api);
      if (closed || run !== runs) return;
      reading = false;
      if (result.ok && !result.app.gone) facts(result.app);
    }

    // save sends what a row says. A choice that is made while an earlier one is on its way is sent
    // after it, so walking through the list with the arrow keys sends only what it ends on. open holds the
    // boards that this list did not show as closed: there only the rights change, and when another browser
    // closed such a board meanwhile, it stays closed until the person opens it again.
    const busy = new Set<string>();
    async function save(row: Row, saved: Map<string, Choice>, open: Set<string>): Promise<void> {
      const { roomId } = row;
      if (busy.has(roomId)) return;
      busy.add(roomId);
      saving++;
      if (reading) {
        // That answer may be older than this change: the app is read again after it.
        runs++;
        reading = false;
        stale = true;
      }
      clear(problem);
      let lost = false; // the app itself
      let done = "Saved";
      while (row.choice() !== saved.get(roomId)) {
        const want = row.choice();
        if (want === "unknown") {
          done = "";
          row.set(saved.get(roomId) ?? "none");
          break;
        }
        row.note("Saving…");
        const result: AiResult<{ later?: boolean }> =
          want === "none" ? await removeAiBoard(appId, roomId, api) : await (open.has(roomId) ? setAiRights : setAiBoard)(appId, roomId, want, api);
        if (closed) return;
        take(result);
        if (!result.ok) {
          const shut = result.code === "ai_board_closed";
          lost = result.code === "ai_gone";
          if (shut) saved.set(roomId, "none");
          if (result.unsure) {
            // Without an answer the old state may be wrong, and it must not say less than the app can do.
            // The request can also arrive later than a newer one, so the app is read again after that time.
            saved.set(roomId, "unknown");
            unsure = true;
            after(LANDED_MS, () => show(now));
          }
          if (shut || (want === "none" && result.unsure)) open.delete(roomId);
          // A newer choice counts, not the one that failed.
          const next = row.choice();
          if (!lost && !shut && next !== want && next !== "unknown") continue;
          done = "";
          row.set(saved.get(roomId) ?? "none");
          const again = (): void => {
            row.set(want);
            picker?.update();
            void save(row, saved, open);
          };
          // The person first adds such a board to the list, on the page of the code.
          if (result.code === "ai_only_here" && o.onCode) row.note(result.message, true, o.onCode, "Your code");
          else row.note(result.message, true, shut ? undefined : again); // a closed board is opened by a choice only
          announceAlert(result.message);
          break;
        }
        saved.set(roomId, want);
        if (want === "none") {
          open.delete(roomId);
          ended.add(roomId);
          done = AI_NEW_MEMBER;
        } else {
          open.add(roomId);
          done = ended.delete(roomId) ? AI_NEW_MEMBER : "Saved";
        }
      }
      busy.delete(roomId);
      saving--;
      row.set(row.choice());
      if (nothingFocused()) end.focus(); // a list box that nobody may open again lost it
      picker?.update();
      if (done) {
        row.note(done);
        announce(done);
        if (done === "Saved") {
          resting++;
          after(SAVED_MS, () => {
            resting--;
            if (!busy.has(roomId) && row.el.querySelector(".ai-row-note")?.textContent === done) row.note("");
            if (stale) show(now);
          });
        }
      }
      o.onChanged();
      if (lost) show(now);
      // Reading takes the notes of the rows away. After a failure the message and its Try again stay.
      else if (stale && done && done !== "Saved") after(SAVED_MS, () => (stale ? show(now) : undefined));
    }

    // act runs one of the two buttons after its question.
    async function act(button: HTMLButtonElement, doing: string, question: Parameters<typeof confirmDialog>[0] | null, work: () => Promise<void>): Promise<void> {
      if (question && !(await confirmDialog(question))) return;
      if (closed || acting) return;
      clear(problem);
      const label = button.textContent ?? "";
      acting = true;
      lock();
      button.textContent = doing;
      await work();
      if (closed) return;
      acting = false;
      lock();
      if (button.textContent === doing) button.textContent = label;
      if (home.hidden || !nothingFocused()) return;
      if (button.isConnected && !button.hidden) button.focus();
      else title.focus();
    }
    return { el: card, show, ask, outdated: () => loadError !== "" || unsure || stale, lock };
  }

  // ---- The connected apps ------------------------------------------------------------------------

  // renderList brings the cards up to date. A card stays the same element, so an open line, a message
  // and the focus stay too.
  function renderList(): void {
    if (closed || stepSlot.childElementCount > 0) return; // endStep does it
    const result = listAiApps();
    if (!result.ok) {
      cards.clear();
      const retry = textButton("Try again", "retry-button", renderList);
      listSlot.replaceChildren(h("p", "ai-app-line", inlineError(result.message), retry));
      return;
    }
    const { apps } = result;
    for (const known of cards.keys()) if (!apps.some((a) => a.id === known)) cards.delete(known);
    const items = apps.map((app) => {
      const card = cards.get(app.id) ?? appCard(app);
      cards.set(app.id, card);
      card.show(app);
      return card.el;
    });
    if (items.length === 0) {
      listSlot.replaceChildren(renderEmpty(AI_NONE), ...(listed ? [h("p", "hint", AI_ELSEWHERE)] : []));
      return;
    }
    const list = listSlot.querySelector("ul") ?? h("ul", "ai-apps");
    if (items.length !== list.children.length || items.some((item, i) => list.children[i] !== item)) list.replaceChildren(...items);
    if (!list.isConnected || list.parentNode !== listSlot) listSlot.replaceChildren(list, h("p", "hint", AI_DISCONNECT_HINT));
  }

  // take shows the boards that may still be open. After a success the server can be reached, so what an
  // earlier try left is finished first, and only what is left then is named.
  function take(result: AiResult): void {
    if (result.ok && result.left.length > 0) void finish(result.left);
    else if (looked(result)) renderLeft(result.left);
  }

  // looked reports whether a result says which boards are left. One that could not look names none.
  function looked(result: AiResult): boolean {
    return result.ok || result.left.length > 0 || !["ai_busy", "browser_storage", "list_newer"].includes(result.code);
  }

  // finish finishes what a closed tab, a lost connection or an earlier try left. known is what is named
  // when that is not possible now. end: the person asked to end that access.
  async function finish(known: AiLeft[] = [], end = false): Promise<AiResult> {
    const open = hasAiSteps();
    const result = await finishAiSteps(api, end);
    if (closed) return result;
    if (looked(result)) renderLeft(result.left);
    else if (known.length > 0) renderLeft(known);
    if (open) {
      o.onChanged();
      renderList();
    }
    return result;
  }

  // hushLeft takes the notice, which holds names of boards, out of what a screen reader finds.
  function hushLeft(): void {
    if (leftSlot.childElementCount > 0) announceAlert("");
  }

  let named = ""; // what the notice says: its words also change with the time, and it speaks only once
  function renderLeft(left: AiLeft[]): void {
    // Without a join or owner link of a board this browser cannot end it, however often it tries.
    const can = left.filter((l) => mayEnd(l.roomId));
    if (named === (named = JSON.stringify([left, can]))) return;
    if (left.length === 0) {
      const lost = leftSlot.contains(document.activeElement);
      hushLeft();
      clear(leftSlot);
      if (lost) title.focus();
      return;
    }
    const say = (boards: AiLeft[], how: string): string =>
      boards.length === 0 ? "" : `${boardNames(boards)} may still be open to an AI app that should not have access. ${how}`;
    const text = `${say(can, AI_END_HERE)} ${say(left.filter((l) => !can.includes(l)), AI_END_THERE)}`.trim();
    const retry = textButton("End access", "ai-left-retry secondary-button compact-button", () => {
      retry.disabled = true;
      clear(problem);
      void finish([], true).then((result) => {
        if (closed) return;
        retry.disabled = false;
        if (result.ok && result.left.length === 0) {
          announce("Access has ended.");
          title.focus();
          return;
        }
        // A notice with fewer boards has spoken for itself.
        if (!result.ok || leftSlot.contains(retry)) {
          const why = result.ok ? AI_NOT_ENDED : result.message;
          leftSlot.querySelector(".ai-left-problem")?.replaceChildren(inlineError(why));
          announceAlert(why);
        }
        if (nothingFocused()) (leftSlot.querySelector<HTMLElement>(".ai-left-retry") ?? title).focus();
      });
    });
    const hide = textButton("I did that", "ai-left-hide secondary-button compact-button", () => {
      for (const b of left) void forgetAiLeft(b);
      renderLeft([]);
      title.focus();
    });
    const problem = h("p", "ai-left-problem");
    leftSlot.replaceChildren(h("div", "ai-left", h("p", {}, text), problem, h("div", "ai-actions", can.length > 0 && retry, hide)));
    announceAlert(text);
  }

  // ---- Start ---------------------------------------------------------------------------------------

  renderList();
  void finish();
  let reload = false;
  const refresh = (): void => {
    if (reload) return;
    reload = true;
    after(RELOAD_MS, () => {
      reload = false;
      const hadFocus = el.contains(document.activeElement);
      renderList();
      if (hadFocus && nothingFocused()) title.focus();
    });
  };
  const stopWatch = watchAiApps(refresh);
  // The sync of the person's list ends an app that another browser disconnected, and when the list has ended this
  // browser can lose an app. Only then: a sync that changes nothing must not read every app again.
  const looks = (): string => JSON.stringify([listAiApps(), codeState().state]);
  let seen = looks();
  const stopCode = watchMyBoards(() => {
    if (seen !== (seen = looks())) refresh();
  });
  const stopOnline = listen(window, "online", () => {
    if (hasAiSteps()) void finish();
    else if ([...cards.values()].some((c) => c.outdated())) refresh();
  });
  // Coming back from the AI app: nothing in this browser changed when it got its tokens. (Leaving asks too: harmless.)
  const stopLook = listen(document, "visibilitychange", () => {
    for (const card of cards.values()) void card.ask();
  });

  return {
    el,
    holds: () => (once ? "token" : making && !givenUp ? "making" : null),
    focusToken: () => once?.focusCopy(),
    giveUp: () => {
      givenUp = making;
      if (once) endStep();
    },
    refresh,
    setListed: (web) => {
      if (listed === web) return;
      listed = web;
      if (cards.size === 0) renderList();
    },
    kind: ways.kind,
    lock: ways.lock,
    close: () => {
      closed = true;
      hushLeft();
      once?.wipe();
      once = null;
      stopWatch();
      stopCode();
      stopOnline();
      stopLook();
      for (const timer of timers) clearTimeout(timer);
    },
  };
}
