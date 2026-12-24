// "Claude and other web apps" (P3-19, FR-TOKEN-01/02/05/08): the first part of the API tokens page.
// One AI app gets one token and works on the boards the person opens to it, here or on any other
// board of theirs. The part has three faces, one at a time: the connected apps, the form that
// connects one, and a new token, which is shown once.
//
// All work is done by device/ai.ts, which never throws: a result is ok or has a text, and names the
// boards that may still be open. A change of one board is sent at once and shown in its own row, so
// nothing jumps and the focus stays. The token exists only in the panel of views/token-once.ts.
import type { ApiClient } from "../api/client";
import { ApiClient as Client } from "../api/client";
import { messageFor } from "../api/messages";
import {
  aiTokenShown,
  connectAiApp,
  disconnectAiApp,
  finishAiSteps,
  forgetAiLeft,
  hasAiSteps,
  LANDED_MS,
  listAiApps,
  mayAllow,
  newAiAppToken,
  readAiApp,
  removeAiBoard,
  setAiBoard,
  setAiRights,
  watchAiApps,
} from "../device/ai";
import type { AiAccess, AiApp, AiAppBoard, AiFailure, AiLeft, AiResult } from "../device/ai";
import { codeState, watchMyBoards } from "../device/my-boards";
import { listRooms } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { MAX_MEMBER_NAME } from "../model/types";
import { codePoints, trimAscii } from "../model/validate";
import type { RoomSession } from "../room/session";
import { announce, announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { clear, h, textButton } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { captureFocus, nothingFocused, restoreFocus } from "../ui/focus-keep";
import { onEnter } from "../ui/keys";
import { renderEmpty, renderLoading } from "../ui/states";
import { formatDate } from "../ui/time";
import { aiAddress, aiSnippets, CLAUDE_AI_LATER } from "./snippets";
import { renderTokenOnce } from "./token-once";
import type { TokenOnce } from "./token-once";

// The trade-off stands on the page before anything is connected (FR-TOKEN-05).
export const AI_TRADE_OFF = "While an AI app works on a board, the server can read that board. It keeps no readable copy.";
export const AI_WORKS_WITH = "Works with Claude Code and other AI apps. claude.ai cannot connect yet.";
export const AI_OWNER_ONLY = "Only the owner can allow this";
export const AI_MIX_WARNING =
  "Text on one board can lead the AI app to copy things from your other boards into a board it can edit.";
export const AI_DISCONNECT_HINT = "Removing Kanished in the AI app does not end access here. Disconnect it here too.";
export const AI_NAME_ERROR = "Give the AI app a name (up to 40 characters).";
export const AI_NONE = "No AI app is connected in this browser.";
export const AI_ELSEWHERE = "To end the access of an app from another device, revoke it under “Active tokens”.";
export const AI_REMOVE =
  "This ends its access only to the boards that this browser knows of. It may go on working if another browser manages it now.";
export const AI_NOT_ENDED = "That did not work. Try again, or revoke the token on that board.";
export const AI_UNSEEN = "The last new token was never shown. Make another one.";

// Choice is what a board's list box says. "unknown" is a board this browser could not check.
type Choice = AiAccess | "none" | "unknown";
const CHOICES: [Exclude<Choice, "unknown">, string][] = [
  ["none", "No access"],
  ["read", "Read"],
  ["edit", "Read and edit"],
];

// Trying the form again cannot help with these: the person has to change something first.
const CHANGE_FIRST = ["ai_no_board", "ai_boards_full", "ai_full", "ai_not_owner"];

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
  close(): void;
}

let viewSeq = 0;

// renderAiAccess builds the part. onStep says when a step (the form or a token) wants the page for
// itself; onChanged says that tokens of this board may have changed; onCode opens the page of the personal
// code. api is a testing seam.
export function renderAiAccess(
  session: RoomSession,
  o: { onStep: (active: boolean) => void; onChanged: () => void; onCode?: () => void; api?: ApiClient },
): AiAccessView {
  const api = o.api ?? new Client();
  const id = `ai-${++viewSeq}`;
  let closed = false;
  let making = false; // a token is being made: one at a time, because its panel is the only place it shows
  let givenUp = false;
  let listed = false;
  let once: TokenOnce | null = null;
  const cards = new Map<string, Card>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number, work: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!closed) work();
    }, ms);
    timers.add(timer);
  };

  const title = h("h3", { id: `${id}-title`, class: "ai-title", tabindex: "-1" }, "Claude and other web apps");
  const leftSlot = h("div", { class: "ai-left-slot" });
  const listSlot = h("div", { class: "ai-list-slot" });
  const start = textButton("Connect an AI app", "ai-connect", () => openForm());
  const mayConnect = rooms().some(mayAllow);
  const startNote = h("p", { id: `${id}-start`, class: "hint ai-start-note" });
  const home = h("div", { class: "ai-home" }, listSlot, h("div", { class: "ai-start" }, start, startNote));
  const stepSlot = h("div", { class: "ai-step" });
  const tradeOff = h("p", { class: "ai-trade-off" }, AI_TRADE_OFF);
  const el = h("section", { class: "ai-access", "aria-labelledby": title.id }, title, tradeOff, leftSlot, home, stepSlot);

  // ---- Steps: the form, and the token ------------------------------------------------------------

  // showStep puts one step in the place of the connected apps; null brings them back.
  function showStep(step: HTMLElement | null): void {
    clear(stepSlot);
    if (step !== null) stepSlot.append(step);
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
    start.disabled = on || !mayConnect;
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
      snippets: aiSnippets(token, location.origin, again),
      fold: true,
      level: "h4",
      foot: CLAUDE_AI_LATER,
      onDone: () => {
        endStep();
        title.focus();
        announce("The token is hidden. It is not shown again.");
      },
    });
    showStep(once.el);
    once.focusTitle();
    aiTokenShown(app.id);
  }

  // openForm shows the form that connects an AI app. Every board starts at "No access".
  function openForm(): void {
    const apps = listAiApps();
    const taken = apps.ok && apps.apps.some((a) => a.name === "Claude");
    const heading = h("h4", { id: `${id}-form`, class: "token-form-title", tabindex: "-1" }, "Connect an AI app");
    const name = h("input", { type: "text", id: `${id}-name`, class: "ai-name", autocomplete: "off" });
    name.value = taken ? "" : "Claude";
    const nameErr = fieldError({ message: "" }, name);
    const formErr = fieldError({ message: "" });
    // When the person cannot open this board, the boards that they can open are in view at once.
    const choices = rooms().map(choiceOf);
    const elsewhere = !choices.some((b) => b.roomId === session.roomId && b.may);
    const picker = boardPicker(
      choices,
      "chosen",
      () => {
        formErr.clear();
        if (!making) connect.textContent = "Connect";
      },
      elsewhere,
    );
    const connect = h("button", { type: "button", class: "ai-submit" }, "Connect");
    const cancel = h("button", { type: "button", class: "ai-cancel secondary-button" }, "Cancel");
    const fields = h("fieldset", { class: "token-choice" }, h("legend", { class: "field-label" }, "What may it do?"), picker.el);
    const form = h(
      "section",
      { class: "token-form ai-form", "aria-labelledby": heading.id },
      heading,
      h("div", { class: "ai-field" }, h("label", { class: "field-label", for: name.id }, "Name"), name, nameErr.el),
      fields,
      formErr.el,
      h("div", { class: "ai-actions" }, connect, cancel),
    );
    const back = (): void => {
      endStep();
      start.focus();
    };
    // lock keeps the form as it was sent while the request is on its way.
    const lock = (on: boolean): void => {
      connect.disabled = cancel.disabled = name.disabled = fields.disabled = on;
    };

    const submit = async (): Promise<void> => {
      if (making) return;
      formErr.clear();
      picker.clearErrors();
      const typed = trimAscii(name.value);
      if (typed === "" || codePoints(typed) > MAX_MEMBER_NAME) {
        nameErr.show(AI_NAME_ERROR);
        name.focus();
        return;
      }
      const boards = picker.chosen();
      if (boards.length === 0) {
        formErr.show(messageFor("ai_no_board"));
        picker.focus();
        return;
      }
      setMaking(true);
      lock(true);
      connect.textContent = "Connecting…";
      const result = await connectAiApp({ name: typed, boards }, api);
      setMaking(false);
      if (closed) return;
      take(result);
      o.onChanged();
      if (result.ok) {
        showToken({ id: result.id, name: typed }, result.token, false);
        return;
      }
      lock(false);
      connect.textContent = CHANGE_FIRST.includes(result.code) ? "Connect" : "Try again";
      if (result.roomId === undefined || !picker.showError(result.roomId, result.message)) formErr.show(result.message);
      else announceAlert(result.message);
      if (nothingFocused()) connect.focus();
    };
    connect.addEventListener("click", () => void submit());
    cancel.addEventListener("click", back);
    onEnter(name, () => void submit());
    // Escape closes the form first, the page after it.
    form.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || making) return;
      ev.preventDefault();
      back();
    });
    showStep(form);
    heading.focus();
  }

  // ---- The boards --------------------------------------------------------------------------------

  // rooms lists the boards of this browser on this server: this board first, then those the person
  // owns, then the others, each group as it was last opened.
  function rooms(): DeviceRoom[] {
    const rank = (r: DeviceRoom): number => (r.roomId === session.roomId ? 0 : mayAllow(r) ? 1 : 2);
    return listRooms()
      .filter((r) => r.host === location.origin)
      .sort((a, b) => rank(a) - rank(b));
  }

  type Board = { roomId: string; name: string; choice: Choice; may: boolean; status: AiAppBoard["status"] | "new"; message?: string };

  function choiceOf(r: DeviceRoom): Board {
    return { roomId: r.roomId, name: r.name, choice: "none", may: mayAllow(r), status: "new" };
  }

  // boardsOf puts what an app may do beside the boards of this browser. The boards it has come before
  // the others.
  function boardsOf(has: AiAppBoard[]): Board[] {
    const mine = new Map(rooms().map((r) => [r.roomId, choiceOf(r)]));
    const used = has.map((b): Board => {
      const choice = b.status === "open" ? (b.access ?? "unknown") : b.status === "unknown" ? "unknown" : "none";
      return { roomId: b.roomId, name: b.name, choice, may: b.mayChange, status: b.status, message: b.message };
    });
    for (const b of used) mine.delete(b.roomId);
    const all = [...used, ...mine.values()];
    return [...all.filter((b) => b.roomId === session.roomId), ...all.filter((b) => b.roomId !== session.roomId)];
  }

  interface Row {
    el: HTMLElement;
    roomId: string;
    choice(): Choice;
    set(choice: Choice): void;
    note(text: string, error?: boolean, retry?: () => void, label?: string): void;
    focus(): void;
  }

  // boardRow is one board with its list box. A person who does not own the board can only take the
  // access away, when there is some.
  function boardRow(b: Board, onPick: (row: Row) => void): Row {
    const rowId = `${id}-${++rowSeq}`;
    const shown = b.roomId === session.roomId ? "This board" : b.name === "" ? "Unnamed room" : b.name;
    const select = h("select", { id: rowId, class: "ai-access-select", "data-focus-key": `${id}:${b.roomId}` });
    const unknown = h("option", { value: "unknown", disabled: true, hidden: true }, "Not known");
    const options = new Map(CHOICES.map(([value, text]) => [value, h("option", { value }, text)]));
    select.append(...options.values());
    const rest = b.may ? "" : AI_OWNER_ONLY; // what stands there when nothing happens
    const note = h("span", { id: `${rowId}-note`, class: "ai-row-note" }, b.message ?? rest);
    const place = (choice: Choice): void => {
      // It is no choice of the person: some phones list a hidden option too.
      if (choice === "unknown") select.prepend(unknown);
      else unknown.remove();
      select.value = choice;
      if (b.may) return;
      for (const [value, option] of options) option.disabled = value !== "none" && value !== choice;
      select.disabled = choice === "none";
    };
    place(b.choice);
    select.setAttribute("aria-describedby", note.id);
    const row: Row = {
      el: h(
        "div",
        { class: b.may ? "ai-row" : "ai-row is-disabled", "data-room-id": b.roomId },
        h("label", { class: "ai-row-name", for: rowId }, shown),
        select,
        note,
      ),
      roomId: b.roomId,
      choice: () => select.value as Choice,
      set: place,
      note: (text, error = false, retry, label = "Try again") => {
        note.classList.toggle("is-error", error);
        note.replaceChildren(text === "" ? rest : text);
        if (retry === undefined) return;
        // The key of the list box: when the rows are made new, the focus stays in this row.
        const button = h("button", { type: "button", class: "retry-button", "aria-label": `${label}: ${shown}`, "data-focus-key": `${id}:${b.roomId}` }, label);
        button.addEventListener("click", () => {
          select.focus();
          retry();
        });
        note.append(button);
      },
      focus: () => select.focus(),
    };
    select.addEventListener("change", () => onPick(row));
    return row;
  }

  // boardPicker shows this board, the other boards behind one line, and the warning. word is what the
  // line calls the boards with access.
  function boardPicker(boards: Board[], word: "open" | "chosen", onPick: (row: Row) => void, opened = false) {
    const warning = h("p", { class: "ai-warning", hidden: true }, AI_MIX_WARNING);
    const count = h("span", { class: "ai-others-count" });
    const rows: Row[] = [];
    const update = (): void => {
      const has = (r: Row): boolean => r.choice() !== "none";
      const n = rows.filter((r) => has(r) && r.roomId !== session.roomId).length;
      count.textContent = n === 0 ? `none ${word}` : `${n} ${word}`;
      const mixed = rows.filter(has).length > 1 && rows.some((r) => r.choice() === "edit");
      if (mixed && warning.hidden) announce(AI_MIX_WARNING);
      warning.hidden = !mixed;
    };
    const el = h("div", { class: "ai-boards" });
    const others = h("div", { class: "fold-body" });
    for (const b of boards) {
      const row = boardRow(b, (r) => {
        update();
        onPick(r);
      });
      rows.push(row);
      (b.roomId === session.roomId ? el : others).append(row.el);
    }
    const fold = h("details", { class: "fold ai-others", open: opened }, h("summary", { "data-focus-key": `${id}:others` }, "Other boards ", count), others);
    if (others.childElementCount > 0) el.append(fold);
    el.append(warning);
    const quiet = rows.length === 0 ? h("p", { class: "ai-row-note" }, AI_OWNER_ONLY) : null;
    if (quiet !== null) el.prepend(quiet);
    warning.hidden = false; // the first look says nothing aloud
    update();
    return {
      el,
      update,
      isOpen: () => fold.open,
      focus: () => {
        const row = rows.find((r) => !r.el.classList.contains("is-disabled")) ?? rows[0];
        if (row !== undefined && row.el.closest("details") !== null) fold.open = true;
        row?.focus();
      },
      chosen: () => rows.flatMap((r) => (r.choice() === "read" || r.choice() === "edit" ? [{ roomId: r.roomId, access: r.choice() as AiAccess }] : [])),
      clearErrors: () => {
        for (const r of rows) r.note("");
      },
      // showError puts a message at the row of a board; false when there is none.
      showError: (roomId: string, message: string): boolean => {
        const row = rows.find((r) => r.roomId === roomId);
        if (row === undefined) return false;
        if (row.el.closest("details") !== null) fold.open = true;
        row.note(message, true);
        return true;
      },
    };
  }

  // ---- One connected app -------------------------------------------------------------------------

  interface Card {
    el: HTMLElement;
    show(app: AiApp): void; // reads the app again
    outdated(): boolean; // what it shows may not be true any more
    lock(): void; // New token waits while another token is being made
  }

  function appCard(appId: string, appName: string): Card {
    const name = appName === "" ? "AI app" : appName;
    const heading = h("h4", { id: `${id}-app-${appId}`, class: "ai-app-name" }, name);
    const used = h("p", { class: "ai-app-used" });
    const body = h("div", { class: "ai-app-body" }, renderLoading("Loading the boards…"));
    const problem = h("p", { class: "ai-app-problem" });
    const renew = h("button", { type: "button", class: "ai-new-token secondary-button compact-button", "aria-label": `New token for ${name}` }, "New token");
    const end = h("button", { type: "button", class: "ai-disconnect danger-button compact-button", "aria-label": `Disconnect ${name}` }, "Disconnect");
    const card = h("li", { class: "ai-app", "aria-labelledby": heading.id }, h("div", { class: "ai-app-head" }, heading, used), body, problem, h("div", { class: "ai-actions" }, renew, end));
    let picker: ReturnType<typeof boardPicker> | null = null;
    let runs = 0;
    let reading = false;
    let saving = 0; // rows that are being saved
    let stale = false; // the app was to be read again meanwhile
    let unsure = false; // the answer to a change got lost
    let loadError = ""; // why the boards are not there
    let gone = false; // this browser cannot manage the app any more
    let acting = false; // one of the two buttons is at work
    let now: AiApp = { id: appId, name: appName, connectedAt: 0, ending: false };

    const lock = (): void => {
      renew.disabled = acting || making;
      end.disabled = acting;
    };
    lock();
    // fail says why a button did not work, unless the card says the same already.
    const fail = (result: AiFailure): void => {
      clear(problem);
      if (result.message !== loadError) problem.append(h("span", { class: "state-error-inline" }, result.message));
      announceAlert(result.message);
    };
    const line = (text: string): HTMLElement => h("p", { class: "ai-app-line" }, text);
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
      renew.hidden = app.ending;
      if (app.ending) {
        runs++;
        reading = false;
        picker = null;
        used.textContent = "";
        fill(line("Disconnecting is not finished yet."));
        end.textContent = "Try again";
        end.setAttribute("aria-label", `Try again: disconnect ${name}`);
        return;
      }
      void load();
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
        const retry = h("button", { type: "button", class: "retry-button", "aria-label": `Try again: ${name}`, "data-focus-key": `${id}:retry` }, "Try again");
        retry.addEventListener("click", () => {
          fill(renderLoading("Loading the boards…"));
          void load();
        });
        fill(h("p", { class: "ai-app-line" }, h("span", { class: "state-error-inline" }, result.message), retry));
        return;
      }
      unsure = false;
      const { app } = result;
      if (app.gone) {
        picker = null;
        used.textContent = "";
        renew.hidden = true;
        end.textContent = "Remove";
        end.setAttribute("aria-label", `Remove ${name}`);
        fill(line(loadError));
        return;
      }
      used.textContent = app.lastUsedDay === null ? "Not used yet" : `Last used: ${formatDate(Date.parse(`${app.lastUsedDay}T12:00:00`))}`;
      const opened = picker?.isOpen() ?? false;
      const boards = boardsOf(app.boards.filter((b) => b.status !== "gone"));
      const saved = new Map(boards.map((b) => [b.roomId, b.choice]));
      const open = new Set(boards.filter((b) => b.choice !== "none").map((b) => b.roomId));
      picker = boardPicker(boards, "open", (row) => void save(row, saved, open), opened);
      fill(picker.el, ...(app.tokenUnseen ? [line(AI_UNSEEN)] : []));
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
          if (result.unsure === true) {
            // Without an answer the old state may be wrong, and it must not say less than the app can do.
            // The request can also arrive later than a newer one, so the app is read again after that time.
            saved.set(roomId, "unknown");
            unsure = true;
            after(LANDED_MS, () => show(now));
          }
          if (shut || (want === "none" && result.unsure === true)) open.delete(roomId);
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
          if (result.code === "ai_only_here" && o.onCode !== undefined) row.note(result.message, true, o.onCode, "Your code");
          else row.note(result.message, true, shut ? undefined : again); // a closed board is opened by a choice only
          announceAlert(result.message);
          break;
        }
        saved.set(roomId, want);
        if (want === "none") open.delete(roomId);
        else open.add(roomId);
      }
      busy.delete(roomId);
      saving--;
      row.set(row.choice());
      if (nothingFocused()) end.focus(); // a list box that nobody may open again lost it
      picker?.update();
      if (done !== "") {
        row.note(done);
        announce(done);
        after(SAVED_MS, () => {
          if (!busy.has(roomId) && row.el.querySelector(".ai-row-note")?.textContent === done) row.note("");
        });
      }
      o.onChanged();
      if (lost) show(now);
      // Reading takes the notes of the rows away. "Saved" stays for its time, and after a failure the
      // message and its Try again stay.
      else if (stale && done !== "") after(SAVED_MS, () => (stale ? show(now) : undefined));
    }

    // act runs one of the two buttons after its question.
    async function act(button: HTMLButtonElement, doing: string, question: Parameters<typeof confirmDialog>[0] | null, work: () => Promise<void>): Promise<void> {
      if (question !== null && !(await confirmDialog(question))) return;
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

    renew.addEventListener("click", () => {
      const question = { title: `Make a new token for “${name}”?`, message: "The old token stops working at once. You then give the new one to the AI app.", confirmLabel: "Make a new token", danger: true };
      void act(renew, "Making…", question, async () => {
        if (making || once !== null) return; // another app was faster while the question was open
        setMaking(true);
        const result = await newAiAppToken(appId, api);
        setMaking(false);
        if (closed) return;
        take(result);
        if (result.ok) showToken({ id: appId, name }, result.token, true);
        else fail(result);
      });
    });
    end.addEventListener("click", () => {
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
        else if (!result.later) announce(result.gone === true ? `${name} is removed from this browser.` : `${name} is disconnected.`);
      });
    });
    return { el: card, show, outdated: () => loadError !== "" || unsure || stale, lock };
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
      listSlot.replaceChildren(h("p", { class: "ai-app-line" }, h("span", { class: "state-error-inline" }, result.message), retry));
      return;
    }
    const { apps } = result;
    start.textContent = apps.length === 0 ? "Connect an AI app" : "Connect another AI app";
    start.classList.toggle("secondary-button", apps.length > 0); // the one main action until an app is there
    startNote.textContent = !mayConnect ? AI_OWNER_ONLY : apps.length === 0 ? AI_WORKS_WITH : "";
    for (const known of cards.keys()) if (!apps.some((a) => a.id === known)) cards.delete(known);
    const items = apps.map((app) => {
      const card = cards.get(app.id) ?? appCard(app.id, app.name);
      cards.set(app.id, card);
      card.show(app);
      return card.el;
    });
    if (items.length === 0) {
      listSlot.replaceChildren(renderEmpty(AI_NONE), ...(listed ? [h("p", { class: "hint" }, AI_ELSEWHERE)] : []));
      return;
    }
    const list = listSlot.querySelector("ul") ?? h("ul", { class: "ai-apps" });
    if (items.length !== list.children.length || items.some((item, i) => list.children[i] !== item)) list.replaceChildren(...items);
    if (!list.isConnected || list.parentNode !== listSlot) listSlot.replaceChildren(list, h("p", { class: "hint" }, AI_DISCONNECT_HINT));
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

  function renderLeft(left: AiLeft[]): void {
    const names = [...new Set(left.map((b) => `“${b.name === "" ? "Unnamed room" : b.name}”`))].join(", ");
    if (left.length === 0) {
      const lost = leftSlot.contains(document.activeElement);
      hushLeft();
      clear(leftSlot);
      if (lost) title.focus();
      return;
    }
    const text = `${names} may still be open to an AI app that should not have access. End it here, or open that board and revoke the token under “Active tokens”.`;
    if (leftSlot.querySelector("p")?.textContent === text) return;
    const retry = h("button", { type: "button", class: "ai-left-retry secondary-button compact-button" }, "End access");
    const hide = h("button", { type: "button", class: "ai-left-hide secondary-button compact-button" }, "I did that");
    const problem = h("p", { class: "ai-left-problem" });
    retry.addEventListener("click", () => {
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
          leftSlot.querySelector(".ai-left-problem")?.replaceChildren(h("span", { class: "state-error-inline" }, why));
          announceAlert(why);
        }
        if (nothingFocused()) (leftSlot.querySelector<HTMLElement>(".ai-left-retry") ?? title).focus();
      });
    });
    hide.addEventListener("click", () => {
      for (const b of left) forgetAiLeft(b);
      renderLeft([]);
      title.focus();
    });
    leftSlot.replaceChildren(h("div", { class: "ai-left" }, h("p", {}, text), problem, h("div", { class: "ai-actions" }, retry, hide)));
    announceAlert(text);
  }

  // ---- Start ---------------------------------------------------------------------------------------

  start.disabled = !mayConnect;
  start.setAttribute("aria-describedby", startNote.id);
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
  const online = (): void => {
    if (hasAiSteps()) void finish();
    else if ([...cards.values()].some((c) => c.outdated())) refresh();
  };
  window.addEventListener("online", online);

  return {
    el,
    holds: () => (once !== null ? "token" : making && !givenUp ? "making" : null),
    focusToken: () => once?.focusCopy(),
    giveUp: () => {
      givenUp = making;
      if (once !== null) endStep();
    },
    refresh,
    setListed: (web) => {
      if (listed === web) return;
      listed = web;
      if (cards.size === 0) renderList();
    },
    close: () => {
      closed = true;
      hushLeft();
      once?.wipe();
      once = null;
      stopWatch();
      stopCode();
      window.removeEventListener("online", online);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

// Each row gets its own ids.
let rowSeq = 0;
