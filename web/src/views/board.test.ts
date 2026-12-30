import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ApiClient } from "../api/client";
import { messageFor } from "../api/messages";
import { renderBoard as render } from "./board";
import type { LeaveGuard } from "./board";
import { clearDraft, draftCards, getDraft, giveUpDrafts, setDraft } from "./card/drafts";
import { closeAllDialogs, confirmDialog } from "../ui/dialog";
import { rebuilding } from "../ui/focus-keep";
import { closeMenu } from "../ui/menu";
import { closeAllPanels } from "../ui/panels";
import { makeCard, makeFakeSession, makeState, memoryAddress, stubMediaQuery, TEST_ROOM } from "../testutil/fakes";
import { closeToast, showToast } from "../ui/toast";
import { formatLink } from "../crypto/link";
import { b64u } from "../crypto/b64u";
import type { MyBoards } from "../crypto/my-boards";
import { changeCode, noteChange, readCode } from "../device/code";
import type { CodeStore } from "../device/code";
import { stopCode } from "../device/my-boards";
import { getRoom, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import * as datesModule from "../model/dates";
import type { PageAddress } from "./page-address";
import type { Change } from "../room/change";
import { waitUntil } from "../testutil/wait";

// The board reads its local date from model/dates (P2-10). Control it in the interval test.
vi.mock("../model/dates", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../model/dates")>();
  let today = "2026-12-01";
  return {
    ...mod,
    localToday: () => today,
    __setTestToday: (v: string) => {
      today = v;
    },
  };
});

// Every board is taken down after its test: a board that stays keeps its listeners on the window,
// and its unsaved text would answer the "beforeunload" of the next test.
const openBoards: Array<() => void> = [];
function renderBoard(root: HTMLElement, session: Parameters<typeof render>[1], o: Partial<Parameters<typeof render>[2]> = {}): () => void {
  const cleanup = render(root, session, { address: memoryAddress(), ...o });
  let open = true;
  const once = (): void => {
    if (open) cleanup();
    open = false;
  };
  openBoards.push(once);
  return once;
}
afterEach(() => {
  for (const cleanup of openBoards.splice(0)) cleanup();
});

// roomMenu opens the header's Room menu and presses one of its items, the way a person does
// (P2-FIX-39): the press puts the focus on the Room button first.
function roomMenu(root: HTMLElement, item: string): void {
  const button = root.querySelector(".room-menu-button") as HTMLButtonElement;
  button.focus();
  button.click();
  (document.querySelector(`.menu .${item}`) as HTMLElement).click();
}

// roomMenuLabels opens the Room menu, reads the names of its items and closes it.
function roomMenuLabels(root: HTMLElement): string[] {
  (root.querySelector(".room-menu-button") as HTMLButtonElement).click();
  const labels = Array.from(document.querySelectorAll(".menu .menu-item .menu-label")).map((el) => el.textContent ?? "");
  closeMenu();
  return labels;
}

// tokenNameInput chooses a program on the API tokens page, which brings the form of a local token, and returns its field.
function tokenNameInput(root: HTMLElement): HTMLInputElement {
  (root.querySelector('.tokens-page input[value="code"]') as HTMLElement).click();
  return root.querySelector(".token-name-input") as HTMLInputElement;
}

// tokensItemCurrent says how the Room menu marks "AI connections": "page" while the API tokens page is
// on screen, else null.
function tokensItemCurrent(root: HTMLElement): string | null {
  (root.querySelector(".room-menu-button") as HTMLButtonElement).click();
  const current = (document.querySelector(".menu .menu-tokens") as HTMLElement).getAttribute("aria-current");
  closeMenu();
  return current;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

// dismissBar presses the × of the red bar over the columns, and says Yes when it asks for the texts there.
async function dismissBar(root: HTMLElement): Promise<void> {
  root.querySelector<HTMLElement>(".msg-bar [aria-label='Dismiss']")?.click();
  await flush();
  document.querySelector<HTMLElement>(".dialog-confirm")?.click();
  await flush();
}

describe("renderBoard", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("renders the room name, role badge, columns and card titles in order", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "edit");
    renderBoard(root, session);
    expect(root.querySelector(".board-name")?.textContent).toBe("Uni project");
    expect(root.querySelector(".role-badge")?.textContent).toBe("Can edit");
    const cols = Array.from(root.querySelectorAll(".column"));
    expect(cols.map((c) => c.getAttribute("data-column-id"))).toEqual(["colA", "colB"]);
    expect(cols[0]?.querySelector(".column-title")?.textContent).toBe("To do");
    expect(cols[0]?.querySelector(".column-count")?.textContent).toBe("2");
    const cards = Array.from(cols[0]?.querySelectorAll(".card") ?? []).map((c) => c.textContent);
    expect(cards).toEqual(["First", "Second"]);
    expect(cols[1]?.querySelector(".empty-note")?.textContent).toBe("No cards yet");
    expect(root.querySelector(".add-column-button")).not.toBeNull();
  });

  it("keeps both drafts at the room limits and sends neither creation", () => {
    const root = document.createElement("div");
    const state = makeState();
    state.columns.push({ columnId: "colC", title: "Later", cards: [], done: false, limit: null });
    const session = makeFakeSession(state);
    Object.assign(session.limits, { maxCardsPerRoom: 2, maxColumnsPerBoard: 3 });
    renderBoard(root, session);
    const click = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!.click();
    click(".add-card");
    const card = root.querySelector<HTMLTextAreaElement>(".add-card-input")!;
    card.value = "Keep this card";
    card.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(root.querySelector(".add-card-form .field-error")?.textContent).toBe(
      "This board has reached its limit of 2 cards (archived cards count too). Delete cards you no longer need to add new ones.",
    );
    click(".add-column-button");
    root.querySelector<HTMLInputElement>(".add-column-input")!.value = "Keep this column";
    click(".add-column-submit");
    session.notify();
    expect(root.querySelector<HTMLTextAreaElement>(".add-card-input")?.value).toBe("Keep this card");
    expect(root.querySelector<HTMLInputElement>(".add-column-input")?.value).toBe("Keep this column");
    expect(root.querySelector(".add-column .field-error")?.textContent).toBe(
      "This board has reached its limit of 3 columns. Delete a column to add a new one.",
    );
    expect(session.send).not.toHaveBeenCalled();
  });

  it("updates the header at 90 percent, including archived cards, and clears it after deletion", () => {
    const root = document.createElement("div");
    const state = makeState();
    const session = makeFakeSession(state);
    Object.assign(session.limits, { maxCardsPerRoom: 10, maxColumnsPerBoard: 2 });
    for (let i = 0; i < 6; i++) state.cards["old" + i] = makeCard({ archived: true });
    renderBoard(root, session);
    const usage = () => root.querySelector(".board-header .board-usage")?.textContent;
    expect(usage()).toBe("2 of 2 columns");
    state.cards.last = makeCard({ archived: true });
    session.notify();
    expect(usage()).toContain("9 of 10 cards");
    delete state.cards.last;
    session.notify();
    expect(usage()).toBe("2 of 2 columns");
  });

  it("restores a card and inline warning if a concurrent edit took the last slot", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const message = "This board has reached its limit of 3 cards (archived cards count too). Delete cards you no longer need to add new ones.";
    session.send.mockResolvedValueOnce({ ok: false, code: "card_limit", message });
    renderBoard(root, session);
    root.querySelector<HTMLButtonElement>(".add-card")!.click();
    root.querySelector<HTMLTextAreaElement>(".add-card-input")!.value = "Last slot";
    root.querySelector<HTMLButtonElement>(".add-card-submit")!.click();
    await flush();
    expect(root.querySelector<HTMLTextAreaElement>(".add-card-input")?.value).toBe("Last slot");
    expect(root.querySelector(".add-card-form .field-error")?.textContent).toBe(message);
  });

  it("view role renders no edit controls but cards still open", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "view");
    renderBoard(root, session);
    expect(root.querySelector(".role-badge")?.textContent).toBe("View only");
    expect(root.querySelector(".add-column-button")).toBeNull();
    expect(root.querySelector(".column-menu")).toBeNull();
    expect(root.querySelector(".add-card")).toBeNull();
    expect(root.querySelector(".card")).not.toBeNull();
  });

  it("shows the unreadable note and dismisses it", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    (session as { unreadable: number }).unreadable = 3;
    renderBoard(root, session);
    expect(root.querySelector(".unreadable-note")?.textContent).toContain("3 changes");
    (root.querySelector('.unreadable-note + .icon-button') as HTMLElement).click();
    expect(root.querySelector(".unreadable-note")).toBeNull();
  });

  it("shows the reload note and Reload button when the page is out of date", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    expect(root.querySelector(".outdated-note")).toBeNull();

    (session as { outdated: boolean }).outdated = true;
    session.notify({ kind: "outdated" });
    expect(root.querySelector(".outdated-note")?.textContent).toBe(
      "A new version of Kanished is available. Reload the page to see every change.",
    );
    const reload = root.querySelector(".outdated-note + .retry-button") as HTMLElement;
    expect(reload.textContent).toBe("Reload");
    // Not dismissible: no close button next to it, and the note stays after another event.
    expect(root.querySelector(".outdated-note + .icon-button")).toBeNull();
    session.notify();
    expect(root.querySelector(".outdated-note")).not.toBeNull();
    // The control is a plain button (a click reloads the page; jsdom cannot observe that).
    expect(reload.getAttribute("type")).toBe("button");
  });

  it("shows the history gap note when the history has a gap, nothing otherwise", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    expect(root.querySelector(".history-gap-note")).toBeNull();
    (session as { historyGapFrom: number | null }).historyGapFrom = 1501;
    session.notify();
    expect(root.querySelector(".history-gap-note")?.textContent).toBe("History before #1501 is not available.");
  });

  it("save status goes Saving… → Saved on a column add", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    const input = root.querySelector(".add-column-input") as HTMLInputElement;
    input.value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    expect(root.querySelector(".save-status")?.textContent).toBe("Saving…");
    await flush();
    expect(root.querySelector(".save-status")?.textContent).toBe("Saved");
    expect(session.send).toHaveBeenCalledTimes(1);
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("column.created");
    expect(data.title).toBe("Doing");
    expect(data.after).toBe("colB"); // after the last column
  });

  it.each([true, false])("a queued edit only says Saved after confirmation, rollback %s", async (rollback) => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const stop = renderBoard(root, session);
    session.setPending(1);
    root.querySelector<HTMLButtonElement>(".add-column-button")!.click();
    root.querySelector<HTMLInputElement>(".add-column-input")!.value = "Next";
    root.querySelector<HTMLButtonElement>(".add-column-submit")!.click();
    await flush();
    const line = root.querySelector(".save-line")!;
    expect(line.textContent).toContain("Saving");
    session.setPending(0);
    session.notify({ kind: "state", rollback });
    if (rollback) session.notify({ kind: "rejected", message: "Refused" });
    expect(line.textContent).toBe(rollback ? "" : "Saved");
    stop();
  });

  it("carries the pending count as data-pending on the board root (P2-FIX-14)", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const board = root.querySelector("main.board");
    expect(board?.getAttribute("data-pending")).toBe("0");

    // A queued change: the browser shows it, the server has not confirmed it yet.
    session.setPending(2);
    session.notify();
    expect(board?.getAttribute("data-pending")).toBe("2");

    // The confirmations arrived on the stream (any event recounts, not only a state event).
    session.setPending(0);
    session.notify({ kind: "status", status: "online" });
    expect(board?.getAttribute("data-pending")).toBe("0");
  });

  it("send error shows the plain-words alert and Try again re-uses the same event id", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    session.send.mockRejectedValueOnce(new Error("secret xyz"));
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();
    const alert = root.querySelector(".save-status .state-error-inline");
    expect(alert?.textContent).toBe("Something went wrong.");
    expect(alert?.textContent).not.toContain("secret xyz");
    const firstId = (session.send.mock.calls[0] as [string, unknown, string])[2];
    (root.querySelector(".retry-button") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(2);
    expect((session.send.mock.calls[1] as [string, unknown, string])[2]).toBe(firstId);
  });

  it("ignored (reducer refused) shows 'could not be applied' without retry", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    session.send.mockResolvedValueOnce({ ok: false, code: "ignored", message: "This change is not possible right now." });
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();
    expect(root.querySelector(".save-status")?.textContent).toContain("This change could not be applied.");
    expect(root.querySelector(".retry-button")).toBeNull();
  });

  it("no_member → name prompt → join → the original send repeats with the same id", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    session.send.mockResolvedValueOnce({ ok: false, code: "no_member", message: "Set your name on this board first." });
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();
    // the prompt dialog is open
    const input = document.querySelector(".dialog-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = "Ana";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.join).toHaveBeenCalledWith("Ana");
    expect(session.send).toHaveBeenCalledTimes(2);
    const id1 = (session.send.mock.calls[0] as [string, unknown, string | undefined])[2];
    const id2 = (session.send.mock.calls[1] as [string, unknown, string | undefined])[2];
    expect(id2).toBe(id1);
    expect((session.send.mock.calls[1] as [string, Record<string, unknown>])[1].title).toBe("Doing");
  });

  it("restores focus to the same card button after a re-render", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const cardBtn = root.querySelector('[data-focus-key="card:card1"]') as HTMLElement;
    cardBtn.focus();
    expect(document.activeElement).toBe(cardBtn);
    session.notify(); // re-render
    const again = root.querySelector('[data-focus-key="card:card1"]') as HTMLElement;
    expect(document.activeElement).toBe(again);
  });
});

describe("renderBoard live status (P2-02)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("status offline shows the banner with the pending count and disables Add card; online hides it", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    (session as unknown as { pendingCount: number }).pendingCount = 2;
    renderBoard(root, session);
    expect(root.querySelector(".banner-offline")).toBeNull();
    session.notify({ kind: "status", status: "offline" });
    const banner = root.querySelector(".banner-offline");
    expect(banner?.textContent).toContain("Offline — reconnecting…");
    expect(banner?.textContent).toContain("2 changes waiting to be sent.");
    expect((root.querySelector(".add-column-button") as HTMLButtonElement).disabled).toBe(true);
    expect(root.querySelector(".board")?.getAttribute("data-offline")).toBe("true");
    (session as unknown as { pendingCount: number }).pendingCount = 0;
    session.notify({ kind: "status", status: "online" });
    expect(root.querySelector(".banner-offline")).toBeNull();
    expect((root.querySelector(".add-column-button") as HTMLButtonElement).disabled).toBe(false);
    expect(root.querySelector(".board")?.getAttribute("data-offline")).toBeNull();
  });

  it("pending count 1 says '1 change waiting to be sent.'", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    (session as unknown as { pendingCount: number }).pendingCount = 1;
    renderBoard(root, session);
    session.notify({ kind: "status", status: "offline" });
    expect(root.querySelector(".banner-offline")?.textContent).toContain("1 change waiting to be sent.");
  });

  it("a board too large to be compacted says so, and the note goes when it fits again", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    expect(root.querySelector(".room-size-note")).toBeNull();
    (session as { snapshotTooLarge: boolean }).snapshotTooLarge = true;
    session.notify({ kind: "size" });
    expect(root.querySelector(".room-size-note")?.textContent).toContain("Delete cards you no longer need");
    (session as { snapshotTooLarge: boolean }).snapshotTooLarge = false;
    session.notify({ kind: "size" });
    expect(root.querySelector(".room-size-note")).toBeNull();
  });

  it("a rejected event shows a dismissible message bar", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    session.notify({ kind: "rejected", message: "The server did not accept this request." });
    const bar = root.querySelector(".msg-bar");
    expect(bar?.getAttribute("role")).toBeNull(); // plain text; spoken once elsewhere (P2-FIX-28)
    expect(bar?.textContent).toContain("The server did not accept this request.");
    (bar?.querySelector("button") as HTMLElement).click();
    expect(root.querySelector(".msg-bar")).toBeNull();
  });

  it("a refused change gives its text back, and the bar stays while the text needs it", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    onTestFinished(cleanup);
    const cardId = Object.keys(session.state.cards)[0] ?? "";
    const message = "This room is full (50 MB).";
    // A new card: the form opens with the title.
    session.notify({ kind: "rejected", message, change: { type: "card.created", data: { cardId: "n", columnId: "colA", title: "Typed card", after: null } } });
    expect(root.querySelector<HTMLTextAreaElement>(".add-card-input")?.value).toBe("Typed card");
    // A description: the card holds it, and the bar opens that card with its editor.
    session.notify({ kind: "rejected", message, change: { type: "card.updated", data: { cardId, description: "Typed description" } } });
    session.notify(); // any later change of the board
    expect(root.querySelector(".msg-bar")?.textContent).toContain(message);
    root.querySelector<HTMLButtonElement>(".msg-open-card")?.click();
    expect(document.querySelector<HTMLTextAreaElement>(".card-panel-desc-input")?.value).toBe("Typed description");
    // Discarded there: nothing depends on the bar any more.
    document.querySelector<HTMLButtonElement>(".card-panel .draft-discard")?.click();
    session.notify();
    expect(root.querySelector(".msg-bar")).toBeNull();
  });

  it("refused text without a field is shown above the columns; × asks before it goes (P3-FIX-13)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    onTestFinished(closeAllDialogs);
    const refuse = (text: string) => {
      session.notify({ kind: "rejected", message: "No.", change: { type: "comment.added", data: { cardId: "gone", commentId: "n", text } } });
    };
    const texts = () => Array.from(root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")).map((t) => t.value);
    const press = async (selector: string) => {
      document.querySelector<HTMLElement>(selector)?.click();
      await flush();
    };
    refuse("Typed comment");
    session.notify();

    await press(".msg-bar [aria-label='Dismiss']");
    expect(document.querySelector(".dialog")?.textContent).toContain("Delete the text above the columns?");
    await press(".dialog-cancel");
    expect(texts()).toEqual(["Typed comment"]);

    // A text that comes while the question is open was not asked about: it stays alone.
    await press(".msg-bar [aria-label='Dismiss']");
    refuse("Another one");
    await press(".dialog-confirm");
    expect(texts()).toEqual(["Another one"]);
    expect(root.querySelector(".msg-bar")).not.toBeNull();

    // A refusal without a text does not keep it.
    await press(".msg-bar [aria-label='Dismiss']");
    session.notify({ kind: "rejected", message: "No.", change: { type: "card.moved", data: { cardId: "card1", columnId: "colA", after: null } } });
    await press(".dialog-confirm");
    expect(root.querySelector(".msg-bar, .unsaved-texts")).toBeNull();
  });

  it("the × of the bar takes the toast with “Show text” along, and no other one (P3-FIX-13)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    onTestFinished(() => {
      closeAllPanels();
      closeToast();
    });
    const toast = () => document.querySelector(".toast-action")?.textContent;
    const refuse = (change: Change) => {
      roomMenu(root, "menu-labels"); // over a panel the refusal is a toast too
      session.notify({ kind: "rejected", message: "No.", change });
      closeAllPanels();
    };
    const comment: Change = { type: "comment.added", data: { cardId: "gone", commentId: "n", text: "Typed comment" } };
    refuse(comment);
    expect(toast()).toBe("Show text");
    await dismissBar(root);
    expect(root.querySelector(".msg-bar")).toBeNull();
    expect(toast()).toBeUndefined();

    for (const change of [comment, { type: "card.moved", data: { cardId: "card1", columnId: "colA", after: null } }]) {
      refuse(change);
      showToast({ text: "Card archived", action: { label: "Undo", onSelect: () => {} } });
      await dismissBar(root);
      expect(root.querySelector(".msg-bar")).toBeNull();
      expect(toast()).toBe("Undo");
    }
  });

  it("over an open card the refusal is said in a toast, and the comment is back in its field", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    onTestFinished(renderBoard(root, session));
    const tile = root.querySelector<HTMLElement>(".card-open");
    const cardId = tile?.dataset.cardId ?? "";
    tile?.click();
    session.notify({ kind: "rejected", message: "This room is full (50 MB).", change: { type: "comment.added", data: { cardId, commentId: "n", text: "Typed comment" } } });
    expect(document.querySelector(".toast-alert")?.textContent).toContain("This room is full (50 MB). Your text is back in its field.");
    expect(document.querySelector<HTMLTextAreaElement>(".comment-add-input")?.value).toBe("Typed comment");
  });

  it("a fatal event replaces the board with the error page; a room that is gone offers no retry", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    session.notify({ kind: "fatal", code: "room_not_found" });
    expect(root.querySelector(".board")).toBeNull();
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This room no longer exists");
    const buttons = Array.from(root.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
    (buttons[0] as HTMLElement).click();
    expect(location.pathname).toBe("/"); // the router's navigate, no reload
  });

  it("a fatal event that can pass keeps Try again before Back to start (P2-FIX-37)", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    session.notify({ kind: "fatal", code: "unreadable_data" });
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("The room could not be opened");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("Some data could not be read.");
    const buttons = Array.from(root.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Try again", "Back to start"]);
  });

  it("a fatal unauthorized event (a reset link) shows the replaced-link page, not a retry", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
    expect(root.querySelector(".link-replaced p")?.textContent).toContain("“Uni project”");
    expect(root.querySelector(".state-error")).toBeNull();
    expect(root.querySelector(".link-replaced .problem-actions button")?.textContent).toBe("Remove from this device");
  });

  it("a reset view link on a device that remembers another link offers that one and keeps the record", () => {
    onTestFinished(() => localStorage.clear());
    const linkOf = (fill: number) => ({ host: location.origin, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(fill) });
    saveRoom({
      roomId: TEST_ROOM, host: location.origin, link: formatLink(linkOf(2)), role: "edit", name: "Uni project",
      memberId: "BBBBBBBBBBB", memberName: "Ana", joined: true, ownerKeySaved: false, ownerKeyReminderOff: false,
      addedAt: 1, lastOpenedAt: 1,
    });
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "view");
    Object.assign(session, { link: linkOf(3) });
    const onClosed = vi.fn();
    renderBoard(root, session, { onClosed });
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector(".link-replaced-remove")).toBeNull();
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("This link was replaced");
    expect(root.querySelector(".problem-open-saved")?.textContent).toBe("Open the saved room");
    expect(getRoom(TEST_ROOM)).not.toBeNull();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("a state event re-renders and keeps the focused card tile focused", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const cardBtn = root.querySelector('[data-focus-key="card:card1"]') as HTMLElement;
    cardBtn.focus();
    expect(document.activeElement).toBe(cardBtn);
    session.notify({ kind: "state" });
    const again = root.querySelector('[data-focus-key="card:card1"]') as HTMLElement;
    expect(document.activeElement).toBe(again);
  });
});

// P2-04: the header lives above the board, the stored room name follows the board's name, and the
// owner-key reminder is shown/dismissed per the device record.
describe("renderBoard header + device record (P2-04)", () => {
  function rec(over: Partial<DeviceRoom> = {}): DeviceRoom {
    return {
      roomId: TEST_ROOM,
      host: "http://localhost:8080",
      link: formatLink({ host: "http://localhost:8080", roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) }),
      role: "owner",
      name: "Uni project",
      memberId: "BBBBBBBBBBB",
      memberName: "Ana",
      joined: true,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: 1,
      lastOpenedAt: 2,
      ...over,
    };
  }

  afterEach(() => {
    localStorage.clear();
    document.body.replaceChildren();
  });

  it("a state event with a new name updates the heading and the stored DeviceRoom.name", () => {
    saveRoom(rec());
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    renderBoard(root, session);
    expect(root.querySelector(".board-name")?.textContent).toBe("Uni project");
    // Who you are is the first line of the Room menu (P2-FIX-39).
    (root.querySelector(".room-menu-button") as HTMLElement).click();
    expect(document.querySelector(".menu .menu-head-name")?.textContent).toBe("Ana");
    closeMenu();
    session.state.name = "Alpha 2";
    session.notify({ kind: "state" });
    expect(root.querySelector(".board-name")?.textContent).toBe("Alpha 2");
    expect(getRoom(TEST_ROOM)?.name).toBe("Alpha 2");
  });

  it("owner-key reminder: the chip for an owner without a saved key; its × persists ownerKeyReminderOff and hides it (OQ-34)", () => {
    saveRoom(rec());
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "owner");
    renderBoard(root, session);
    const chip = root.querySelector(".key-chip") as HTMLElement;
    expect(chip.hidden).toBe(false);
    expect(chip.querySelector(".key-chip-open")?.textContent).toContain("Key not saved");
    expect(chip.querySelector(".key-chip-open")?.textContent).toContain("Save your owner key");
    (chip.querySelector(".key-chip-dismiss") as HTMLElement).click();
    expect(getRoom(TEST_ROOM)?.ownerKeyReminderOff).toBe(true);
    expect(chip.hidden).toBe(true);
    // The focus does not stay on a hidden button: it is on the Room button.
    expect(document.activeElement).toBe(root.querySelector(".room-menu-button"));
    // The Room menu keeps the way to the key and still says that it is not saved.
    (root.querySelector(".room-menu-button") as HTMLElement).click();
    expect(document.querySelector(".menu .menu-owner-key .menu-meta")?.textContent).toBe("Not saved");
    closeMenu();
  });

  it("'Key not saved' → show QR → chip gone and ownerKeySaved persisted", async () => {
    saveRoom(rec());
    const root = document.createElement("div");
    const session = makeFakeSession(makeState(), "owner");
    // The fake's link is empty; the owner-key dialog formats it, so give it a real one.
    (session as unknown as { link: unknown }).link = {
      host: "http://localhost:8080",
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    renderBoard(root, session);
    const chip = root.querySelector(".key-chip") as HTMLElement;
    expect(chip.hidden).toBe(false);
    (chip.querySelector(".key-chip-open") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Owner key");
    (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    expect(getRoom(TEST_ROOM)?.ownerKeySaved).toBe(true);
    expect(chip.hidden).toBe(true);
    (document.querySelector(".dialog-cancel") as HTMLElement | null)?.click();
    // The menu item stays and no longer says "Not saved".
    (root.querySelector(".room-menu-button") as HTMLElement).click();
    expect(document.querySelector(".menu .menu-owner-key .menu-label")?.textContent).toBe("Save owner key");
    expect(document.querySelector(".menu .menu-owner-key .menu-meta")).toBeNull();
    closeMenu();
  });

  describe("a room that this browser does not keep", () => {
    const LINE = "This browser does not keep this room. Save the owner key now, or you can lose the room.";
    function mountOwner(role: "owner" | "edit" = "owner") {
      const root = document.createElement("div");
      document.body.append(root);
      const session = makeFakeSession(makeState(), role);
      const secret = new Uint8Array(32).fill(2);
      (session as unknown as { link: unknown }).link = { host: "http://localhost:8080", roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret };
      let guard: LeaveGuard | null = null;
      renderBoard(root, session, { onGuard: (g) => (guard = g) });
      return { root, session, guard: guard as unknown as LeaveGuard };
    }
    const banner = (root: HTMLElement): string | undefined => root.querySelector(".banner-sync")?.textContent ?? undefined;
    const saveQr = (): void => (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    const isHeldBack = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

    it("the storage refuses: the chip, the banner and the key dialog say so, and Rooms asks until the key is saved", async () => {
      history.replaceState(null, "", `/r/${TEST_ROOM}`);
      const { root, session, guard } = mountOwner();
      expect(root.querySelector(".key-chip-open")?.textContent).toBe(`Key not saved. ${LINE}`);
      expect(root.querySelector<HTMLElement>(".key-chip-open")?.title).toBe(LINE);
      expect(banner(root)).toContain(LINE);
      // The address still has the key here, so a reload loses nothing.
      expect([guard.needed(), isHeldBack()]).toEqual([true, false]);

      const button = root.querySelector<HTMLElement>(".banner-sync button");
      session.notify({ kind: "sync" });
      expect(root.querySelector(".banner-sync button")).toBe(button); // a focus on it stays

      (root.querySelector(".all-rooms-button") as HTMLElement).click();
      await flush();
      expect(document.querySelector(".dialog p")?.textContent).toBe(LINE);
      expect(Array.from(document.querySelectorAll(".dialog button"), (b) => b.textContent)).toEqual(["Stay", "Save owner key", "Leave"]);
      expect(document.activeElement?.textContent).toBe("Stay");
      document.querySelector<HTMLElement>(".dialog-save-key")?.click();
      await flush();
      expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
      expect(document.querySelector(".owner-key-dialog")?.textContent).toContain(LINE);
      expect(document.querySelector(".owner-key-dialog")?.textContent).not.toContain("stored only in this browser");
      saveQr();
      expect([banner(root), root.querySelector<HTMLElement>(".key-chip")?.hidden, guard.needed()]).toEqual([undefined, true, false]);
      expect(getRoom(TEST_ROOM)).toBeNull();
      closeAllDialogs();
    });

    it.each<[string, (session: ReturnType<typeof makeFakeSession>) => void]>([
      ["offline", (session) => session.notify({ kind: "status", status: "offline" })],
      ["in the pause of a rate limit", (session) => void ((session as { rateLimitMessage: string | null }).rateLimitMessage = "Saving again in 30 s.")],
    ])("%s with nothing unsaved: Rooms asks about the key and does not speak of lost changes", async (_how, stop) => {
      const { session, guard } = mountOwner();
      stop(session);
      const asked = async (): Promise<string[]> => {
        guard.leave(() => {});
        await flush();
        const lines = Array.from(document.querySelectorAll(".dialog p"), (p) => p.textContent ?? "");
        closeAllDialogs();
        await flush();
        return lines;
      };
      expect(await asked()).toEqual([LINE]);
      (session as { unsentCount: number }).unsentCount = 1;
      expect(await asked()).toEqual([LINE, "Some of your changes are not saved yet. They are lost when you leave."]);
    });

    it.each([
      ["another tab removed it", (): void => void window.dispatchEvent(new StorageEvent("storage", { key: "kanished.rooms.v1" }))],
      ["the site data was cleared", (): void => void window.dispatchEvent(new Event("focus"))],
    ])("%s while the board is open: it says so and never writes the room back", (_how, tell) => {
      saveRoom(rec({ ownerKeyReminderOff: true }));
      const { root, session, guard } = mountOwner();
      expect([banner(root), guard.needed(), root.querySelector<HTMLElement>(".key-chip")?.hidden]).toEqual([undefined, false, true]);
      localStorage.clear();
      tell();
      expect(banner(root)).toContain(LINE);
      expect(root.querySelector<HTMLElement>(".key-chip")?.hidden).toBe(false);
      expect([guard.needed(), isHeldBack()]).toEqual([true, true]); // a reload has no key any more
      session.state.name = "Renamed";
      session.notify();
      expect(getRoom(TEST_ROOM)).toBeNull();
      // "Hide" ends the reminder, not the question before the last way to the room is gone.
      root.querySelector<HTMLElement>(".key-chip-dismiss")?.click();
      expect([banner(root), guard.needed()]).toEqual([undefined, true]);
    });

    it.each(["room_not_found", "burned-by-you"])("a room that is deleted has nothing to keep: no word about the key, and leaving asks only about the text (%s, P4-04)", async (code) => {
      history.replaceState(null, "", `/r/${TEST_ROOM}`);
      saveRoom(rec());
      const { root, session, guard } = mountOwner();
      root.querySelector<HTMLElement>(".add-card")?.click();
      const input = root.querySelector(".add-card-input") as HTMLTextAreaElement;
      input.value = "Typed";
      input.dispatchEvent(new Event("input"));
      session.notify({ kind: "fatal", code });
      const live = document.querySelector<HTMLElement>("[aria-live=polite]");
      if (live !== null) live.textContent = "";
      localStorage.clear(); // removed here or in another tab
      window.dispatchEvent(new StorageEvent("storage", { key: "kanished.rooms.v1" }));
      window.dispatchEvent(new Event("focus"));
      await flush();
      expect(document.body.textContent).not.toContain(LINE);
      guard.leave(() => {});
      await flush();
      expect(Array.from(document.querySelectorAll(".dialog p"), (p) => p.textContent)).toEqual(["You typed text that is not saved. It is lost when you leave."]);
      expect(document.querySelector(".dialog-save-key")).toBeNull();
      closeAllDialogs();
      await flush();
      root.querySelector<HTMLElement>(".unsaved-text-remove")?.click();
    });

    it("a room that this page burns itself has nothing to keep either (P4-04)", () => {
      saveRoom(rec());
      const { root, session, guard } = mountOwner();
      session.whenGone = () => {};
      localStorage.clear(); // the burn takes the room away before the board ends
      window.dispatchEvent(new Event("focus"));
      expect([banner(root), guard.needed()]).toEqual([undefined, false]);
      session.whenGone = undefined;
      window.dispatchEvent(new Event("focus"));
      expect([banner(root), guard.needed()]).toEqual([expect.stringContaining(LINE), true]);
    });

    it("says nothing when the key was saved, or to a member, whose link somebody else can send again", () => {
      saveRoom(rec({ ownerKeySaved: true }));
      const owner = mountOwner();
      localStorage.clear();
      window.dispatchEvent(new Event("focus"));
      const member = mountOwner("edit");
      expect([banner(owner.root), owner.guard.needed(), banner(member.root), member.guard.needed()]).toEqual([undefined, false, undefined, false]);
    });
  });

  it("no reminder when the key was saved, when it was dismissed, or for a non-owner", () => {
    const chipHidden = (root: HTMLElement): boolean => (root.querySelector(".key-chip") as HTMLElement).hidden === true;
    const ownerKeyMeta = (root: HTMLElement): string | null => {
      (root.querySelector(".room-menu-button") as HTMLElement).click();
      const meta = document.querySelector(".menu .menu-owner-key .menu-meta")?.textContent ?? null;
      closeMenu();
      return meta;
    };
    saveRoom(rec({ ownerKeySaved: true }));
    let root = document.createElement("div");
    renderBoard(root, makeFakeSession(makeState(), "owner"));
    expect(chipHidden(root)).toBe(true);
    expect(ownerKeyMeta(root)).toBeNull();

    // Dismissed and not saved: no chip, and the menu still says "Not saved" (OQ-34).
    saveRoom(rec({ ownerKeySaved: false, ownerKeyReminderOff: true }));
    root = document.createElement("div");
    renderBoard(root, makeFakeSession(makeState(), "owner"));
    expect(chipHidden(root)).toBe(true);
    expect(ownerKeyMeta(root)).toBe("Not saved");

    saveRoom(rec({ role: "edit" }));
    root = document.createElement("div");
    renderBoard(root, makeFakeSession(makeState(), "edit"));
    expect(root.querySelector(".key-chip")).toBeNull();
    // Rename room and Save owner key are the owner's: an edit link's menu has neither.
    expect(roomMenuLabels(root)).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]);
  });

  describe("with a personal code (P3-21)", () => {
    const CODE = "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG";
    const own = { host: location.origin, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
    const empty: MyBoards = { v: 1, boards: [], gone: [], ai: [] };
    const listed: MyBoards = { ...empty, boards: [{ r: TEST_ROOM, k: b64u(own.key), l: { owner: [1, b64u(own.secret)] } }] };
    // use stores a code whose list has the board, as a sync leaves it, and tells the page.
    const use = (over: Partial<CodeStore> = {}): void => {
      changeCode((s) => void Object.assign(s, { code: CODE, saved: true, list: listed }, over));
      noteChange();
    };
    function open(over: Partial<DeviceRoom> = {}) {
      saveRoom(rec({ host: location.origin, link: formatLink(own), ...over }));
      const root = document.createElement("div");
      document.body.append(root);
      const session = makeFakeSession(makeState(), "owner");
      (session as unknown as { link: unknown }).link = own;
      const close = renderBoard(root, session);
      const chip = root.querySelector(".key-chip") as HTMLElement;
      const meta = (): string | null => {
        (root.querySelector(".room-menu-button") as HTMLElement).click();
        const text = document.querySelector(".menu .menu-owner-key .menu-meta")?.textContent ?? null;
        closeMenu();
        return text;
      };
      return { root, close, shows: () => [!chip.hidden, meta()] };
    }

    it("the chip and the menu are quiet as long as a saved code keeps the board", () => {
      const { shows } = open();
      expect(shows()).toEqual([true, "Not saved"]);
      use({ saved: false }); // nobody has the code
      expect(shows()).toEqual([true, "Not saved"]);
      use();
      expect(shows()).toEqual([false, null]);
      use({ only: [TEST_ROOM] });
      expect(shows()).toEqual([true, "Not saved"]);
      use({ only: [], list: empty }); // the next sync brings it into the list
      expect(shows()).toEqual([false, null]);
    });

    it("comes back once when this browser stops using the code, also after the ×", async () => {
      const { root, shows } = open();
      (root.querySelector(".key-chip-dismiss") as HTMLElement).click();
      expect(shows()).toEqual([false, "Not saved"]);
      use();
      const { id = "", code } = readCode() ?? {};
      expect(await stopCode(id, { evenUnsent: true })).toEqual({ ok: true, used: code });
      expect(shows()).toEqual([true, "Not saved"]);
      (root.querySelector(".key-chip-dismiss") as HTMLElement).click();
      noteChange();
      expect(shows()).toEqual([false, "Not saved"]);
    });

    it("on a phone the dot and the name of the menu button follow", () => {
      stubMediaQuery(true);
      onTestFinished(() => void vi.unstubAllGlobals());
      const { root } = open();
      const button = root.querySelector(".header-menu-button") as HTMLElement;
      const dot = root.querySelector(".header-menu-dot") as HTMLElement;
      expect([button.getAttribute("aria-label"), dot.hidden]).toEqual(["Menu. Owner key not saved.", false]);
      use();
      expect([button.getAttribute("aria-label"), dot.hidden]).toEqual(["Menu", true]);
    });

    it("a board that is closed follows nothing any more", () => {
      const { root, close } = open();
      close();
      const chip = root.querySelector(".key-chip") as HTMLElement | null;
      const before = chip?.hidden;
      use();
      expect(chip?.hidden).toBe(before);
    });
  });
});

// P2-05: a view link opens the board read-only (FR-LINK-01) — no edit control anywhere.
describe("renderBoard read-only view role (P2-05)", () => {
  // jsdom has no PointerEvent: MouseEvent + defined pointerType/pointerId (as in ui/drag.test.ts).
  function pe(type: string, x: number, y: number): Event {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1 });
    Object.defineProperty(e, "pointerType", { value: "mouse" });
    Object.defineProperty(e, "pointerId", { value: 1 });
    return e;
  }

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("view: no Add column, no column menu, no Add card; edit: the controls exist", () => {
    const viewRoot = document.createElement("div");
    renderBoard(viewRoot, makeFakeSession(makeState(), "view"));
    expect(viewRoot.querySelector(".add-column-button")).toBeNull();
    expect(viewRoot.querySelector(".column-menu")).toBeNull();
    expect(viewRoot.querySelector(".add-card")).toBeNull();

    const editRoot = document.createElement("div");
    renderBoard(editRoot, makeFakeSession(makeState(), "edit"));
    expect(editRoot.querySelector(".add-column-button")).not.toBeNull();
    expect(editRoot.querySelector(".column-menu")).not.toBeNull();
    expect(editRoot.querySelector(".add-card")).not.toBeNull();
  });

  it("a card that the filter hides is not added without a word: the line offers to clear the filters, which shows it", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    // The board answers like the real one: the new card is there before the save is over.
    session.send.mockImplementation(async (_type: string, data: { cardId: string; title: string }) => {
      session.state.cards[data.cardId] = makeCard({ title: data.title });
      session.state.columns[0]!.cards.push(data.cardId);
      session.notify();
      return { ok: true, id: "x" };
    });
    const add = async (title: string): Promise<void> => {
      root.querySelector<HTMLElement>(".add-card")?.click();
      const field = root.querySelector(".add-card-input") as HTMLTextAreaElement;
      field.value = title;
      root.querySelector<HTMLElement>(".add-card-submit")?.click();
      await flush();
    };
    const toast = (): string | undefined => document.querySelector(".toast-text")?.textContent ?? undefined;
    const search = root.querySelector(".filter-search") as HTMLInputElement;
    search.value = "cook";
    search.dispatchEvent(new Event("input"));
    await waitUntil(() => root.querySelectorAll(".card").length === 0, "the filtered board");
    await add("Cook dinner");
    expect([root.querySelectorAll(".card").length, toast()]).toEqual([1, undefined]);
    await add("Drinks");
    expect([root.querySelectorAll(".card").length, toast()]).toEqual([1, "Card added. The filter hides it."]);
    document.querySelector<HTMLElement>(".toast-action")?.click();
    expect([root.querySelectorAll(".card").length, search.value, toast()]).toEqual([4, "", undefined]);
    expect(document.activeElement?.textContent).toContain("Drinks");
    sessionStorage.clear();
  });

  it.each(["pointerup", "pointercancel"])("a card that is pressed stays until the press ends with %s (P3-FIX-13)", async (end) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const card = root.querySelector('[data-card-id="card1"]') as HTMLElement;
    card.dispatchEvent(pe("pointerdown", 10, 120));
    session.state.columns[0]!.title = "Theirs";
    session.notify();
    session.notify({ kind: "status", status: "online" });
    expect(card.isConnected).toBe(true);
    const title = () => root.querySelector(".column-title")?.textContent;
    expect(title()).toBe("To do");
    card.dispatchEvent(pe(end, 10, 120));
    await vi.advanceTimersByTimeAsync(1);
    expect(title()).toBe("Theirs");
    expect(card.isConnected).toBe(false);
  });

  it("view: dragging a card does not start a drag", async () => {
    // Fake clock: the drag's frame callbacks run when the test advances it, not after a real wait.
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "view"));
    const board = root.querySelector("main.board") as HTMLElement;
    const card = root.querySelector('[data-card-id="card1"]') as HTMLElement;
    card.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await vi.advanceTimersByTimeAsync(30); // a frame of the fake clock (P2-FIX-26)
    board.dispatchEvent(pe("pointermove", 500, 120));
    board.dispatchEvent(pe("pointerup", 500, 120));
    expect(document.querySelector(".drag-ghost")).toBeNull();
    expect(document.querySelector(".dragging")).toBeNull();
  });

  it("the date refresh interval re-renders the badges when the day changes, and stops on cleanup", () => {
    const setTestToday = (v: string) => {
      // test hook added by the vi.mock above; the real module does not export it
      (datesModule as unknown as { __setTestToday: (v: string) => void }).__setTestToday(v);
    };
    vi.useFakeTimers();
    try {
      setTestToday("2026-12-01");
      const state = makeState();
      state.cards = {
        card1: makeCard({ title: "First", columnId: "colA", dueDate: "2026-12-01" }),
        card2: makeCard({ title: "Second", columnId: "colA" }),
      };
      const root = document.createElement("div");
      const cleanup = renderBoard(root, makeFakeSession(state, "edit"));
      expect(root.textContent).toContain("Due today");
      expect(root.querySelector(".is-overdue")).toBeNull();
      // Due today stands out; only the day after it is overdue (P3-FIX-11).
      expect(root.querySelector(".card-due.is-near")?.textContent).toBe("Due today");

      setTestToday("2026-12-02");
      vi.advanceTimersByTime(60_000);
      expect(root.textContent).toContain("Overdue · yesterday");
      const overdue = root.querySelector(".is-overdue");
      expect(overdue?.textContent).toBe("Overdue · yesterday");
      expect(overdue?.getAttribute("aria-label")).toBe("Overdue, due yesterday");

      cleanup();
      setTestToday("2026-12-03");
      vi.advanceTimersByTime(180_000);
      expect(root.textContent).toContain("Overdue · yesterday"); // the interval stopped with the board
    } finally {
      vi.useRealTimers();
    }
  });
});

// P2-14: the filter bar on the board — filtered rendering, empty states, drag switch, storage.
describe("renderBoard filter and sort (P2-14)", () => {
  function pe(type: string, x: number, y: number): Event {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1 });
    Object.defineProperty(e, "pointerType", { value: "mouse" });
    Object.defineProperty(e, "pointerId", { value: 1 });
    return e;
  }

  afterEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
  });

  it("a filter that hides everything says so once, and the counts say what is shown (P3-FIX-11)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "edit"));

    vi.useFakeTimers();
    try {
      const search = root.querySelector(".filter-search") as HTMLInputElement;
      search.value = "zzz";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }

    const colA = root.querySelector('[data-column-id="colA"]') as HTMLElement;
    const colB = root.querySelector('[data-column-id="colB"]') as HTMLElement;
    expect(colA.querySelectorAll(".card")).toHaveLength(0);
    expect(colA.querySelector(".empty-note")).toBeNull();
    expect(colA.querySelector(".column-count")?.textContent).toBe("0");
    expect(colA.querySelector(".column-count")?.getAttribute("aria-label")).toBe("0 cards");
    expect(colB.querySelector(".empty-note")?.textContent).toBe("No cards yet"); // the board's own state
    expect(root.querySelector(".filter-status")?.textContent).toBe("No cards match");
    expect(root.textContent?.match(/match/g)).toHaveLength(1);

    // One "Clear filters" on the screen (P2-FIX-34).
    expect(root.querySelectorAll(".filter-clear")).toHaveLength(1);
    (root.querySelector(".filter-bar .filter-clear") as HTMLElement).click();
    const colAFresh = root.querySelector('[data-column-id="colA"]') as HTMLElement;
    expect(colAFresh.querySelectorAll(".card")).toHaveLength(2);
    expect(colAFresh.querySelector(".empty-note")).toBeNull();
    expect(colAFresh.querySelector(".column-count")?.textContent).toBe("2");
  });

  it("on a phone the filter line says that no card matches and carries Clear (P2-FIX-34, P2-FIX-53)", () => {
    stubMediaQuery(true);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "edit"));

    vi.useFakeTimers();
    try {
      const search = root.querySelector(".filter-search") as HTMLInputElement;
      search.value = "zzz";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }
    expect(root.querySelector(".filter-status")?.textContent).toBe("No cards match");
    const clear = root.querySelector(".filter-line-clear") as HTMLButtonElement;
    expect(clear.hidden).toBe(false);
    expect(clear.getAttribute("aria-label")).toBe("Clear filters");
    clear.click();
    expect(clear.hidden).toBe(true);
    expect(root.querySelector(".filter-status")?.textContent).toBe("");
    expect(root.querySelectorAll('[data-column-id="colA"] .card')).toHaveLength(2);
    expect((root.querySelector(".filter-search") as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(root.querySelector(".header-menu-button"));
  });

  it("Reset beside the sort note goes back to manual order; a redraw keeps the button (P2-FIX-53)", () => {
    for (const phone of [false, true]) {
      stubMediaQuery(phone);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const root = document.createElement("div");
      document.body.append(root);
      const session = makeFakeSession(makeState(), "edit");
      renderBoard(root, session);
      const select = root.querySelector(".filter-sort-select") as HTMLSelectElement;
      select.value = "due";
      select.dispatchEvent(new Event("change"));
      expect(root.querySelector(".filter-note")?.textContent).toBe(
        phone ? "Sorted by due date" : "Cards are sorted by due date. Choose Manual order to drag them.",
      );
      const reset = root.querySelector(".sort-reset") as HTMLButtonElement;
      expect(reset.textContent).toBe("Reset");
      reset.focus();
      session.notify();
      expect(root.querySelector(".sort-reset")).toBe(reset);
      expect(document.activeElement).toBe(reset);
      reset.click();
      expect(select.value).toBe("manual");
      expect(root.querySelector(".filter-note")).toBeNull();
      expect(document.activeElement).toBe(select);
      root.remove();
    }
  });

  it("sort not manual shows the hint and turns dragging off; Manual order turns it back on", async () => {
    // Fake clock: the drag's frame callbacks run when the test advances it, not after a real wait.
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "edit"));
    const board = root.querySelector("main.board") as HTMLElement;
    const select = root.querySelector(".filter-sort-select") as HTMLSelectElement;

    select.value = "priority";
    select.dispatchEvent(new Event("change"));
    expect(root.querySelector(".filter-note")?.textContent).toBe(
      "Cards are sorted by priority. Choose Manual order to drag them.",
    );
    const card = root.querySelector('[data-card-id="card1"]') as HTMLElement;
    card.dispatchEvent(pe("pointerdown", 10, 120));
    board.dispatchEvent(pe("pointermove", 400, 120));
    await vi.advanceTimersByTimeAsync(30); // a frame of the fake clock (P2-FIX-26)
    board.dispatchEvent(pe("pointermove", 500, 120));
    board.dispatchEvent(pe("pointerup", 500, 120));
    await vi.advanceTimersByTimeAsync(1); // the press is over after its click
    expect(document.querySelector(".dragging")).toBeNull(); // sorted: no drag

    select.value = "manual";
    select.dispatchEvent(new Event("change"));
    expect(root.querySelector(".filter-note")).toBeNull();
    expect(root.querySelector(".filter-menu")).toBeNull(); // no menu left open
  });

  it("the filter is saved to sessionStorage per room, kept on a reload, and never written to the URL", () => {
    const hrefBefore = window.location.href;
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    renderBoard(root, session);

    vi.useFakeTimers();
    try {
      const search = root.querySelector(".filter-search") as HTMLInputElement;
      search.value = "First";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }
    expect(sessionStorage.getItem(`kanished.filter.${TEST_ROOM}`)).toContain("First");
    expect(window.location.href).toBe(hrefBefore);
    expect(window.location.search).toBe("");
    expect(root.querySelectorAll('[data-column-id="colA"] .card')).toHaveLength(1);
    expect(root.querySelector(".filter-status")?.textContent).toBe("Showing 1 of 2 cards");

    // A reload: a fresh render of the same room keeps the stored filter (same tab).
    const root2 = document.createElement("div");
    document.body.append(root2);
    renderBoard(root2, makeFakeSession(makeState(), "edit"));
    expect(root2.querySelectorAll('[data-column-id="colA"] .card')).toHaveLength(1);
    expect((root2.querySelector(".filter-search") as HTMLInputElement).value).toBe("First");
  });
});

// P2-16: the keyboard model — focus movement, pick-up / preview / drop / cancel, announcements,
// the tile actions menu and the column move items.
describe("renderBoard keyboard moves (P2-16)", () => {
  function kbState() {
    const s = makeState();
    s.columns = [
      { columnId: "colA", title: "To do", done: false, limit: null, cards: ["cardA1", "cardA2"] },
      { columnId: "colB", title: "Doing", done: false, limit: null, cards: [] }, // empty: focus skips it
      { columnId: "colC", title: "Done", done: true, limit: null, cards: ["cardC1"] },
    ];
    s.cards = {
      cardA1: makeCard({ title: "A one", columnId: "colA" }),
      cardA2: makeCard({ title: "A two", columnId: "colA" }),
      cardC1: makeCard({ title: "C one", columnId: "colC" }),
    };
    return s;
  }

  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    // announce() sets the region text in a frame: run it at once for assertions.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
    document.body.replaceChildren();
    sessionStorage.clear(); // the filter bar persists the sort per room
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mount(role: "owner" | "edit" | "view" = "edit") {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(kbState(), role);
    cleanups.push(renderBoard(root, session));
    const btn = (id: string): HTMLButtonElement =>
      root.querySelector(`.card-open[data-card-id="${id}"]`) as HTMLButtonElement;
    return { root, session, btn };
  }

  function key(el: HTMLElement, k: string): void {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  }

  const region = (): string => document.querySelector('[aria-live="polite"]')?.textContent ?? "";

  it.each([false, true])("a local move into Done respects reduced motion (%s)", async (reduce) => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: reduce && query.includes("reduced-motion"),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    const { root, session, btn } = mount();
    key(btn("cardA1"), " ");
    key(btn("cardA1"), "ArrowRight");
    key(btn("cardA1"), "ArrowRight");
    key(btn("cardA1"), " ");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll(".finish-burst")).toHaveLength(reduce ? 0 : 1);
    vi.advanceTimersByTime(800);
    expect(root.querySelector(".finish-burst")).toBeNull();
  });

  it("arrow keys move the focus between tiles; empty columns are skipped", () => {
    const { btn } = mount();
    btn("cardA1").focus();
    key(btn("cardA1"), "ArrowDown");
    expect(document.activeElement).toBe(btn("cardA2"));
    key(btn("cardA2"), "ArrowUp");
    expect(document.activeElement).toBe(btn("cardA1"));
    key(btn("cardA1"), "ArrowUp"); // edge: stays
    expect(document.activeElement).toBe(btn("cardA1"));
    key(btn("cardA1"), "ArrowRight"); // colB is empty: lands in colC
    expect(document.activeElement).toBe(btn("cardC1"));
    key(btn("cardC1"), "ArrowLeft"); // back to colA at the same index (clamped)
    expect(document.activeElement).toBe(btn("cardA1"));
    key(btn("cardA1"), "ArrowRight"); // forward again: the empty colB is skipped
    expect(document.activeElement).toBe(btn("cardC1"));
    key(btn("cardC1"), "ArrowRight"); // last column: stays
    expect(document.activeElement).toBe(btn("cardC1"));
  });

  it("Space picks up, arrows move the preview without sending, Space drops and sends one move", async () => {
    const { root, session, btn } = mount();
    // A screen reader says on every card how to move it (P5-06).
    const hint = root.querySelector("#board-pickup-hint") as HTMLElement;
    expect([hint.className, hint.textContent]).toEqual(["sr-only", "Press Space to move this card."]);
    for (const el of root.querySelectorAll(".card-open")) expect(el.getAttribute("aria-describedby")).toBe(hint.id);
    btn("cardA2").focus();
    key(btn("cardA2"), " ");
    expect(btn("cardA2").classList.contains("is-picked")).toBe(true);
    // It is said on the picked card alone, also after a redraw.
    const described = (): (string | undefined)[] => Array.from(root.querySelectorAll<HTMLElement>("[aria-describedby='board-pickup-hint']"), (el) => el.dataset.cardId);
    expect(described()).toEqual(["cardA2"]);
    // The keys are on the screen for as long as the card is in the air (P3-FIX-11).
    expect([hint.className, hint.textContent]).toEqual(["toast", "Picked up. Use the arrow keys to move it, Space to drop, Escape to cancel."]);
    expect(region()).toContain("Picked up “A two”.");
    expect(session.send).not.toHaveBeenCalled();

    key(btn("cardA2"), "ArrowRight"); // one column right: into the empty colB at the top
    expect(session.send).not.toHaveBeenCalled();
    const moved = root.querySelector('[data-column-id="colB"] .card-open[data-card-id="cardA2"]') as HTMLElement;
    expect(moved).not.toBeNull(); // the preview shows it in the new place
    expect(moved.classList.contains("is-picked")).toBe(true);
    expect(described()).toEqual(["cardA2"]);
    expect(document.activeElement).toBe(moved); // the focus stays on the card
    expect(region()).toContain("“A two”, “Doing”, position 1 of 1");

    key(moved, " ");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send.mock.calls[0]![0]).toBe("card.moved");
    expect(session.send.mock.calls[0]![1]).toEqual({ cardId: "cardA2", columnId: "colB", after: null });
    expect([hint.className, hint.textContent]).toEqual(["sr-only", "Press Space to move this card."]);
    expect(described()).toHaveLength(root.querySelectorAll(".card-open").length);
    expect(region()).toContain("Dropped “A two” in “Doing”, position 1 of 1.");
  });

  it("Escape during pick-up puts the card back and sends nothing", async () => {
    const { root, session, btn } = mount();
    btn("cardA1").focus();
    key(btn("cardA1"), " ");
    key(btn("cardA1"), "ArrowRight");
    key(btn("cardA1"), "Escape");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".is-picked")).toBeNull();
    const back = root.querySelector('[data-column-id="colA"] .card-open[data-card-id="cardA1"]');
    expect(back).not.toBeNull();
    expect(region()).toBe("Move cancelled.");
  });

  // The keys of the line work only while the card has the focus (P3-FIX-11).
  it.each([".filter-search", '.card-open[data-card-id="cardC1"]'])("a pick-up ends when the focus goes to %s", async (elsewhere) => {
    const { root, session, btn } = mount();
    btn("cardA1").focus();
    key(btn("cardA1"), " ");
    key(btn("cardA1"), "ArrowRight");
    window.dispatchEvent(new Event("blur")); // another window: the card keeps the focus of the page
    await new Promise((done) => setTimeout(done, 5));
    expect(root.querySelector(".is-picked")).not.toBeNull();
    root.querySelector<HTMLElement>(elsewhere)?.focus();
    await vi.waitFor(() => expect(root.querySelector(".is-picked")).toBeNull());
    expect(root.querySelector("#board-pickup-hint")?.className).toBe("sr-only");
    expect(root.querySelector('[data-column-id="colA"] .card-open[data-card-id="cardA1"]')).not.toBeNull();
    expect(document.activeElement).toBe(root.querySelector(elsewhere));
    expect(region()).toBe("Move cancelled.");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a card that is dropped waits at its new place for its move, and goes back when that is refused (P5-FIX-06)", async () => {
    const { root, session, btn } = mount();
    const columnsWith = (id: string): (string | undefined)[] => Array.from(root.querySelectorAll<HTMLElement>(`.card-open[data-card-id="${id}"]`), (el) => el.closest<HTMLElement>("[data-column-id]")?.dataset.columnId);
    let answer: (r: { ok: false; code: string; message: string }) => void = () => {};
    session.send.mockImplementation(() => new Promise((done) => (answer = done)));
    const drop = async (): Promise<void> => {
      key(btn("cardA2"), " ");
      key(btn("cardA2"), "ArrowRight");
      key(btn("cardA2"), " ");
      await flush();
    };
    await drop();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(columnsWith("cardA2")).toEqual(["colB"]);
    session.notify(); // another change comes meanwhile
    expect(columnsWith("cardA2")).toEqual(["colB"]);
    answer({ ok: false, code: "ignored", message: "No." });
    await vi.waitFor(() => expect(columnsWith("cardA2")).toEqual(["colA"]));
    expect(region()).not.toContain("Dropped");

    // Somebody deletes the column, and then the card, while the move is on its way.
    await drop();
    const columns = session.state.columns;
    session.state.columns = columns.filter((c) => c.columnId !== "colB");
    session.notify();
    expect(columnsWith("cardA2")).toEqual(["colA"]);
    session.state.columns = columns.map((c) => ({ ...c, cards: c.cards.filter((id) => id !== "cardA2") }));
    delete session.state.cards.cardA2;
    session.notify();
    expect(columnsWith("cardA2")).toEqual([]);
    answer({ ok: false, code: "ignored", message: "No." });
    await flush();
    expect(columnsWith("cardA2")).toEqual([]);
  });

  it("a dropped card stands after the card of its move, also when somebody adds one above, and is sent once (P5-FIX-06)", async () => {
    const { root, session, btn } = mount();
    let answer = (): void => {};
    session.send.mockImplementation(() => new Promise((done) => (answer = () => done({ ok: true, id: "x" }))));
    key(btn("cardC1"), " ");
    key(btn("cardC1"), "ArrowLeft");
    key(btn("cardC1"), "ArrowLeft"); // colA, at the top
    key(btn("cardC1"), "ArrowDown");
    key(btn("cardC1"), " ");
    await flush();
    const order = (): (string | undefined)[] => Array.from(root.querySelectorAll<HTMLElement>('[data-column-id="colA"] .card-open'), (el) => el.dataset.cardId);
    expect(order()).toEqual(["cardA1", "cardC1", "cardA2"]);
    session.state.cards.cardNew = makeCard({ title: "New" });
    session.state.columns[0]!.cards.unshift("cardNew");
    session.notify();
    expect(order()).toEqual(["cardNew", "cardA1", "cardC1", "cardA2"]);
    // The next card is picked up and put down where it was, before the first move is saved: nothing more is sent.
    key(btn("cardA2"), " ");
    key(btn("cardA2"), " ");
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ cardId: "cardC1", columnId: "colA", after: "cardA1" }]);
    answer();
    await flush();
    expect(region()).toContain("Dropped");
  });

  it("a drop into a full column that gets another name during the question moves nothing (P2-FIX-50)", async () => {
    const { btn, session } = mount();
    session.state.columns[1]!.limit = 0;
    key(btn("cardA2"), " ");
    key(btn("cardA2"), "ArrowRight");
    key(btn("cardA2"), " ");
    await vi.waitFor(() => expect(document.querySelector(".dialog")?.textContent).toContain("Column is full"));
    const old = session.state.columns[1]!.title;
    session.state.columns = session.state.columns.map((c, i) => (i === 1 ? { ...c, title: "Blue" } : c));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain(`“${old}” is now “Blue”. The card was not moved.`));
    expect(session.send).not.toHaveBeenCalled();
  });

  it("with a sort active Space announces instead of picking up", () => {
    const { root, btn } = mount();
    const select = root.querySelector(".filter-sort-select") as HTMLSelectElement;
    select.value = "priority";
    select.dispatchEvent(new Event("change"));
    btn("cardA1").focus();
    key(btn("cardA1"), " ");
    expect(root.querySelector(".is-picked")).toBeNull();
    expect(region()).toContain("Cards are sorted. Use “Move to…” or choose Manual order.");
  });

  it("no card promises that Space moves it while the board is sorted, filtered or offline (P5-06)", () => {
    const { root, session } = mount();
    const hint = root.querySelector("#board-pickup-hint") as HTMLElement;
    const says = "Press Space to move this card.";
    const select = root.querySelector(".filter-sort-select") as HTMLSelectElement;
    const sort = (value: string): void => {
      select.value = value;
      select.dispatchEvent(new Event("change"));
    };
    const search = root.querySelector(".filter-search") as HTMLInputElement;
    const filter = (text: string): void => {
      search.value = text;
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(1000);
    };
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    expect(hint.textContent).toBe(says);
    for (const [refused, moves] of [
      [() => sort("priority"), () => sort("manual")],
      [() => filter("two"), () => filter("")],
      [() => session.notify({ kind: "status", status: "offline" }), () => session.notify({ kind: "status", status: "online" })],
    ] as const) {
      refused();
      expect(hint.textContent).toBe("");
      moves();
      expect(hint.textContent).toBe(says);
    }
  });

  it("a view link announces read-only", () => {
    const { root, btn } = mount("view");
    btn("cardA1").focus();
    key(btn("cardA1"), " ");
    expect(root.querySelector(".is-picked")).toBeNull();
    expect(region()).toBe("This board is read-only.");
    expect(root.querySelector(".card-actions")).toBeNull();
  });

  it("a remote change to the picked card cancels the pick-up", async () => {
    const { root, session, btn } = mount();
    btn("cardA1").focus();
    key(btn("cardA1"), " ");
    // Another browser deletes the card.
    delete session.state.cards["cardA1"];
    session.state.columns[0]!.cards = ["cardA2"];
    session.notify();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".is-picked")).toBeNull();
    expect(region()).toContain("was changed by someone else. Move cancelled.");
  });

  it("a pick-up ends when someone deletes the column that shows the preview (P2-FIX-58)", async () => {
    const { root, session, btn } = mount();
    btn("cardA2").focus();
    key(btn("cardA2"), " ");
    key(btn("cardA2"), "ArrowRight");
    session.state.columns.splice(1, 1); // "Doing" goes, the card itself is still in "To do"
    session.notify();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".is-picked")).toBeNull();
    expect(root.querySelector('[data-column-id="colA"] .card-open[data-card-id="cardA2"]')).not.toBeNull();
    expect(region()).toBe("That column was deleted. Move cancelled.");
  });

  it("the tile actions menu offers Open, Move to… and Archive; Escape returns the focus", () => {
    const { root } = mount();
    const actions = root.querySelector('.card-actions[data-focus-key="card-actions:cardA1"]') as HTMLButtonElement;
    actions.click();
    const items = Array.from(document.querySelectorAll(".menu [role='menuitem']")).map((i) => i.textContent);
    expect(items).toEqual(["Open", "Move to…", "Archive"]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.activeElement).toBe(actions);
  });

  it("column Move left and Move right send column.moved with the right after", async () => {
    const { root, session } = mount();
    const menuOf = (columnId: string) =>
      root.querySelector(`.column-menu[data-focus-key="col-menu:${columnId}"]`) as HTMLButtonElement;
    menuOf("colC").click();
    (Array.from(document.querySelectorAll(".menu [role='menuitem']"))
      .find((i) => i.textContent === "Move left") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send.mock.calls[0]![0]).toBe("column.moved");
    expect(session.send.mock.calls[0]![1]).toEqual({ columnId: "colC", after: "colA" });

    menuOf("colA").click();
    (Array.from(document.querySelectorAll(".menu [role='menuitem']"))
      .find((i) => i.textContent === "Move right") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(2);
    expect(session.send.mock.calls[1]![1]).toEqual({ columnId: "colA", after: "colB" });
  });

  it("the skip link focuses the board", () => {
    const { root } = mount();
    const skip = root.querySelector(".skip-link") as HTMLElement;
    skip.click();
    const main = root.querySelector("main.board") as HTMLElement;
    expect(document.activeElement).toBe(main);
    expect(main.getAttribute("tabindex")).toBe("-1");
  });
});

describe("renderBoard sync banner and beforeunload (P2-FIX-03b)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("shows a rate-limit countdown without a manual retry and clears it when saving resumes", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    const message = "Too many changes at once. Saving again in 3 s.";
    Object.assign(session, { rateLimitMessage: message });
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")?.textContent).toBe(message);
    expect(root.querySelector(".banner-sync-retry")).toBeNull();
    Object.assign(session, { rateLimitMessage: null });
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")).toBeNull();
    cleanup();
  });

  it("a sync error shows the retry banner, Retry now asks the session, and the banner goes when it clears", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    expect(root.querySelector(".banner-sync")).toBeNull();
    (session as unknown as { syncError: string | null }).syncError = "network";
    session.notify({ kind: "sync" });
    const banner = root.querySelector(".banner-sync");
    expect(banner?.textContent).toContain("Some changes could not be loaded. Retrying…");
    (banner?.querySelector(".banner-sync-retry") as HTMLButtonElement).click();
    expect((session as unknown as { retrySync: ReturnType<typeof vi.fn> }).retrySync).toHaveBeenCalledTimes(1);
    (session as unknown as { syncError: string | null }).syncError = null;
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")).toBeNull();
  });

  it("the offline banner wins over the sync banner while the stream is offline", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    (session as unknown as { syncError: string | null }).syncError = "network";
    renderBoard(root, session);
    expect(root.querySelector(".banner-sync")).not.toBeNull();
    session.notify({ kind: "status", status: "offline" });
    expect(root.querySelector(".banner-offline")).not.toBeNull();
    expect(root.querySelector(".banner-sync")).toBeNull();
  });

  it("beforeunload is prevented only while a change is unsent, and the cleanup removes the listener", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    const prevented = (): boolean => {
      const ev = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(prevented()).toBe(false); // nothing unsent
    (session as unknown as { unsentCount: number }).unsentCount = 1;
    expect(prevented()).toBe(true);
    cleanup();
    (session as unknown as { unsentCount: number }).unsentCount = 3;
    expect(prevented()).toBe(false); // the board's listener is gone
    (session as unknown as { unsentCount: number }).unsentCount = 0;
  });

  it("beforeunload is prevented while typed text is not saved, in a card or in a form of the board", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const prevented = (): boolean => {
      const ev = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const cardId = Object.keys(session.state.cards)[0] ?? "";
    setDraft(session, cardId, "description", "half a sentence");
    expect(prevented()).toBe(true);
    clearDraft(session, cardId, "description");
    expect(prevented()).toBe(false);

    root.querySelector<HTMLButtonElement>(".add-card")?.click();
    expect(prevented()).toBe(false); // an open form alone holds nothing
    const input = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    input.value = "A new card";
    input.dispatchEvent(new Event("input"));
    expect(prevented()).toBe(true);
    root.querySelector<HTMLButtonElement>(".add-card-cancel")?.click();
    expect(prevented()).toBe(false);

    root.querySelector<HTMLElement>(".column-title")?.click(); // a rename with the name as it is
    expect(prevented()).toBe(false);
  });
});

describe("Escape in the new-card box (P3-FIX-11)", () => {
  afterEach(() => document.body.replaceChildren());

  it("closes it and keeps the title for the next time; Cancel forgets it", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "edit"));
    const box = (): HTMLTextAreaElement | null => root.querySelector(".add-card-input");
    const open = (): void => root.querySelector<HTMLElement>(".add-card")?.click();
    open();
    const input = box() as HTMLTextAreaElement;
    input.value = "Half a title";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(box()).toBeNull();
    open();
    expect(box()?.value).toBe("Half a title");
    root.querySelector<HTMLElement>(".add-card-cancel")?.click();
    open();
    expect(box()?.value).toBe("");
  });

  it("Cancel gives the focus back to the button that opened it", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, makeFakeSession(makeState(), "edit"));
    for (const [opener, leave] of [[".add-card", ".add-card-cancel"], [".add-column-button", ".add-column-cancel"]] as const) {
      root.querySelector<HTMLElement>(opener)!.click();
      const cancel = root.querySelector<HTMLElement>(leave)!;
      cancel.focus();
      cancel.click();
      expect(document.activeElement).toBe(root.querySelector(opener));
    }
  });

  it("a refused title that is put away keeps the reason of the refusal; Cancel ends both", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    renderBoard(root, session);
    session.notify({ kind: "rejected", message: "The room is full.", change: { type: "card.created", data: { cardId: "n", columnId: "colA", title: "Refused", after: null } } });
    const box = (): HTMLTextAreaElement | null => root.querySelector(".add-card-input");
    expect(box()?.value).toBe("Refused");
    box()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(box()).toBeNull();
    expect(root.querySelector(".msg-bar-text")?.textContent).toContain("The room is full.");
    root.querySelector<HTMLElement>(".add-card")?.click();
    expect(box()?.value).toBe("Refused");
    root.querySelector<HTMLElement>(".add-card-cancel")?.click();
    expect(root.querySelector(".msg-bar")).toBeNull();
  });

  it("a title that was put away stops nobody who leaves, and is among the texts to copy when the room closes", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    renderBoard(root, session);
    const asks = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    root.querySelector<HTMLElement>(".add-card")?.click();
    const input = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    input.value = "Half a title";
    input.dispatchEvent(new Event("input"));
    expect(asks()).toBe(true); // it is in sight
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(asks()).toBe(false);
    root.querySelector<HTMLElement>(".add-card")?.click();
    expect(asks()).toBe(true);
    root.querySelector(".add-card-input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    session.notify({ kind: "fatal", code: "room_not_found" });
    expect(root.querySelector<HTMLTextAreaElement>(".unsaved-text-value")?.value).toBe("Half a title");
  });

  it("a title that is refused after the box was closed opens it again", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    let refuse: (r: unknown) => void = () => undefined;
    session.send.mockImplementationOnce(() => new Promise((done) => (refuse = done)));
    renderBoard(root, session);
    root.querySelector<HTMLElement>(".add-card")?.click();
    const input = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    input.value = "Refused";
    input.dispatchEvent(new Event("input"));
    root.querySelector<HTMLElement>(".add-card-submit")?.click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(root.querySelector(".add-card-input")).toBeNull();
    refuse({ ok: false, code: "offline", message: "You are offline." });
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>(".add-card-input")?.value).toBe("Refused"));
  });
});

describe("a refused text whose editor was opened again meanwhile", () => {
  afterEach(() => document.body.replaceChildren());
  const q = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector) as T;

  // Each editor shows the waiting text, which the board has already; nothing is typed in it. Then
  // the change is refused: the board falls back to the old text first and the refusal follows.
  it.each<[string, Change, () => void, string]>([
    ["title", { type: "card.updated", data: { cardId: "card1", title: "typed" } }, () => q(".card-panel-edit-title").click(), ".card-panel-title-input"],
    ["description", { type: "card.updated", data: { cardId: "card1", description: "typed" } }, () => q(".card-panel-edit-desc").click(), ".card-panel-desc-input"],
    ["comment", { type: "comment.edited", data: { cardId: "card1", commentId: "k1", text: "typed" } }, () => q(".comment-edit").click(), ".comment-edit-input"],
    [
      "checklist item",
      { type: "checklist.updated", data: { cardId: "card1", itemId: "i1", text: "typed" } },
      () => {
        q(".checklist-item-menu").click();
        q(".checklist-menu-edit").click();
      },
      ".checklist-edit-input",
    ],
  ])("the open %s editor shows it, also when the redraw had to wait for the end of a press", async (_name, change, edit, field) => {
    for (const pressed of [false, true]) {
      const root = document.createElement("div");
      document.body.append(root);
      const session = makeFakeSession(makeState());
      const text = (value: string): void => {
        Object.assign(session.state.cards.card1 ?? {}, {
          title: change.data.title === undefined ? "First" : value,
          description: value,
          comments: [{ commentId: "k1", by: "AAAAAAAAAAA", at: 1, text: value, edited: false }],
          checklist: [{ itemId: "i1", text: value, done: false }],
        });
      };
      text("typed");
      const cleanup = renderBoard(root, session);
      q('.card-open[data-card-id="card1"]').click();
      edit();
      expect(q<HTMLInputElement>(field).value).toBe("typed");
      if (pressed) q(".card-panel").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      text("old");
      session.notify({ kind: "state", rollback: true });
      session.notify({ kind: "rejected", message: "This room is full (50 MB).", change });
      if (pressed) q(".card-panel").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      session.notify();
      expect(q<HTMLInputElement>(field).value).toBe("typed");
      expect(q(".card-panel .draft-note").textContent).toContain("Your unsaved text is back.");

      // Escape leaves the editor and keeps the text; the next editor has it again.
      q(field).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      session.notify();
      expect(document.querySelector(field)).toBeNull();
      edit();
      expect(q<HTMLInputElement>(field).value).toBe("typed");
      await flush();
      cleanup();
      document.body.replaceChildren();
    }
  });

  it("the text of an editor in which something was typed stays, and the refused one is shown on the board", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    q('.card-open[data-card-id="card1"]').click();
    q(".card-panel-add-desc").click();
    const field = q<HTMLTextAreaElement>(".card-panel-desc-input");
    field.value = "newer";
    field.dispatchEvent(new Event("input"));
    session.notify({ kind: "rejected", message: "No.", change: { type: "card.updated", data: { cardId: "card1", description: "refused" } } });
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("newer");
    expect(root.querySelector<HTMLTextAreaElement>(".unsaved-text-value")?.value).toBe("refused");
  });

  it("a column name goes back into its input although someone else renamed the column meanwhile, and Enter asks", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const name = (value: string): void => void Object.assign(session.state.columns[0] ?? {}, { title: value });
    name("Mine"); // on its way, and shown already
    session.notify();
    root.querySelector<HTMLElement>(".column-title")?.click(); // opened again, nothing typed
    name("Hers");
    session.notify({ kind: "state", rollback: true });
    session.notify({ kind: "rejected", message: "No.", change: { type: "column.renamed", data: { columnId: "colA", title: "Mine" }, seen: { title: ["To do"] } } });
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    expect(input.value).toBe("Mine");
    expect(root.querySelector(".changed-note-text")?.textContent).toBe("Hers");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(document.querySelector(".dialog")?.textContent).toContain("Replace the changed name?");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("Replace sends no name for a column that was deleted while the question was open (P4-FIX-01)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    root.querySelector<HTMLElement>(".column-title")?.click();
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    input.value = "Mine";
    input.dispatchEvent(new Event("input"));
    Object.assign(session.state.columns[0] ?? {}, { title: "Hers" });
    session.notify();
    root.querySelector(".column-rename")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    session.state.columns.shift();
    session.notify();
    const replace = document.querySelector<HTMLButtonElement>(".dialog-confirm");
    expect(replace?.closest(".dialog")?.textContent).toContain("Replace the changed name?");
    replace?.click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect([...root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")].map((t) => t.value)).toEqual(["Mine"]);
  });
});

describe("what was typed for a card or a column that changes meanwhile (P2-FIX-58)", () => {
  afterEach(() => document.body.replaceChildren());

  function mount() {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    let guard: LeaveGuard | null = null;
    renderBoard(root, session, { onGuard: (g) => (guard = g) });
    const texts = (): string[] => Array.from(root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")).map((t) => t.value);
    return { root, session, texts, guard: () => guard as unknown as LeaveGuard };
  }

  it("text for a card that someone else deletes is shown above the columns, once", () => {
    const { root, session, texts } = mount();
    setDraft(session, "card1", "description", "My long text");
    setDraft(session, "card2", "comment-add", "Stays in its card");
    // Like the session, which makes a new state for every change.
    const next = { ...session.state, cards: { ...session.state.cards } };
    delete next.cards.card1;
    next.columns[0]!.cards = ["card2"];
    Object.assign(session, { state: next, confirmedState: next });
    session.notify();
    expect(texts()).toEqual(["My long text"]);
    expect(root.querySelector(".unsaved-texts")?.textContent).toContain("Description: “First”");
    // One sentence says what happened and where the text is; the box does not contradict it.
    expect(root.querySelector(".msg-bar-text")?.textContent).toBe("“First” is no longer on the board. Your text is above the columns, ready to copy.");
    expect(root.querySelector(".unsaved-texts > p")).toBeNull();
    expect(getDraft(session, "card2", "comment-add")).toBe("Stays in its card");
    session.notify();
    expect(texts()).toEqual(["My long text"]);
  });

  it("a deleted card with typed text is told about once; one without text has its own line", () => {
    const { root, session } = mount();
    const open = (id: string): void => root.querySelector<HTMLElement>(`.card-open[data-card-id="${id}"]`)?.click();
    const remove = (id: string): void => {
      const next = { ...session.state, cards: { ...session.state.cards }, columns: session.state.columns.map((c) => ({ ...c, cards: c.cards.filter((x) => x !== id) })) };
      delete next.cards[id];
      Object.assign(session, { state: next, confirmedState: next });
      session.notify();
    };
    const line = (): string | undefined => root.querySelector(".save-status")?.textContent ?? undefined;
    open("card1");
    setDraft(session, "card1", "description", "My long text");
    remove("card1");
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.querySelector(".toast-text")?.textContent).toContain("“First” is no longer on the board.");
    expect(line()).toBe("");
    open("card2");
    remove("card2");
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(line()).toBe("This card was deleted.");
  });

  it("the text of a comment that someone else deletes while it is edited is given back over the open card", () => {
    const { root, session, texts } = mount();
    session.state.cards.card1!.comments = [{ commentId: "k1", by: "AAAAAAAAAAA", at: 1, text: "old", edited: false }];
    session.notify();
    root.querySelector<HTMLElement>('.card-open[data-card-id="card1"]')?.click();
    document.querySelector<HTMLElement>(".comment-edit")?.click();
    const field = document.querySelector(".comment-edit-input") as HTMLTextAreaElement;
    field.value = "old, and a long addition";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    session.state.cards.card1!.comments = [];
    session.notify();
    expect(texts()).toEqual(["old, and a long addition"]);
    const toast = document.querySelector(".toast-alert") as HTMLElement;
    expect(toast.querySelector(".toast-text")?.textContent).toBe("The comment is no longer on the board. Your text is above the columns, ready to copy.");
    // The card covers the text: the button goes there.
    toast.querySelector<HTMLElement>(".toast-action")?.click();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(".unsaved-text-value"));
  });

  it("the text that an own change replaced unseen is given back, and the step out of the room does not call it typed", async () => {
    const { root, session, texts, guard } = mount();
    session.notify({ kind: "replaced", change: { type: "card.updated", data: { cardId: "card1", description: "Hers" } } });
    expect(root.querySelector(".msg-bar-text")?.textContent).toBe(
      "Your change replaced a text that you had not seen. That text is above the columns, ready to copy.",
    );
    expect(root.querySelector(".unsaved-texts")?.textContent).toContain("Description of “First”");
    expect(texts()).toEqual(["Hers"]);
    guard().leave(() => {});
    await flush();
    expect(document.querySelector(".dialog p")?.textContent).toBe("The text that your change replaced is still above the columns. It is lost when you leave.");
    closeAllDialogs();
    await dismissBar(root);
    expect(guard().needed()).toBe(false);
  });

  it("text for a card that the person deletes goes with the card", () => {
    const { session, texts } = mount();
    setDraft(session, "card1", "description", "My long text");
    giveUpDrafts(session, "card1", true);
    delete session.state.cards.card1;
    session.state.columns[0]!.cards = ["card2"];
    session.notify();
    expect(texts()).toEqual([]);
    expect(draftCards(session)).toEqual([]);
  });

  it("a card for a full column that gets another name during the question is not added, and its title stays", async () => {
    const { root, session } = mount();
    session.state.columns[0]!.limit = 2;
    root.querySelector<HTMLElement>(".add-card")?.click();
    const field = (): HTMLTextAreaElement => root.querySelector(".add-card-input") as HTMLTextAreaElement;
    field().value = "My card";
    field().dispatchEvent(new Event("input"));
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector(".dialog")?.textContent).toContain("Column is full"));
    session.state.columns = session.state.columns.map((c, i) => (i === 0 ? { ...c, title: "Later" } : c));
    session.notify();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain("“To do” is now “Later”. The card was not added."));
    expect(session.send).not.toHaveBeenCalled();
    expect(field().value).toBe("My card");
  });
});

describe("the forms of a column that someone deletes", () => {
  afterEach(() => document.body.replaceChildren());

  function mount() {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    let guard: LeaveGuard | null = null;
    renderBoard(root, session, { onGuard: (g) => (guard = g) });
    const remove = (): void => {
      session.state.columns.shift();
      session.notify();
    };
    const texts = (): string[] => Array.from(root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")).map((t) => t.value);
    return { root, session, guard: guard as unknown as LeaveGuard, remove, texts };
  }

  it("a name in which nothing was typed leaves nothing behind, and no way out asks", () => {
    const { root, guard, remove } = mount();
    root.querySelector<HTMLElement>(".column-title")?.click();
    expect(guard.needed()).toBe(false);
    remove();
    expect(guard.needed()).toBe(false);
    expect(root.querySelector(".msg-bar")).toBeNull();
  });

  it("typed text is shown above the columns, and Dismiss ends the question", async () => {
    const { root, guard, remove, texts } = mount();
    root.querySelector<HTMLElement>(".column-title")?.click();
    const name = root.querySelector(".column-rename") as HTMLInputElement;
    name.value = "A better name";
    name.dispatchEvent(new Event("input"));
    root.querySelector<HTMLElement>(".add-card")?.click();
    const card = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    card.value = "My card";
    card.dispatchEvent(new Event("input"));
    remove();
    expect(texts().sort()).toEqual(["A better name", "My card"]);
    expect(root.querySelector(".msg-bar")?.textContent).toContain("The column was deleted. Your text is above the columns, ready to copy.");
    expect(guard.needed()).toBe(true);
    await dismissBar(root);
    expect(guard.needed()).toBe(false);
  });

  it("over an open card a toast says it", () => {
    const { root, remove, session } = mount();
    root.querySelector<HTMLElement>(".add-card")?.click();
    const card = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    card.value = "My card";
    card.dispatchEvent(new Event("input"));
    root.querySelector<HTMLElement>(".card-open")?.click();
    expect(session.state.cards.card1).toBeDefined();
    remove();
    expect(document.querySelector(".toast-alert")?.textContent).toContain("The column was deleted.");
  });

  it("a name that is refused after the column is gone does not come back as a hidden field", async () => {
    const { root, session, guard, texts } = mount();
    let answer: (r: unknown) => void = () => {};
    session.send.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    root.querySelector<HTMLElement>(".column-title")?.click();
    const name = root.querySelector(".column-rename") as HTMLInputElement;
    name.value = "A better name";
    name.dispatchEvent(new Event("input"));
    name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    session.state.columns.shift();
    session.notify();
    answer({ ok: false, code: "ignored", message: "This change is not possible right now." });
    await flush();
    expect(texts()).toEqual(["A better name"]);
    await dismissBar(root);
    expect(guard.needed()).toBe(false);
  });
});

describe("leaving a room with something unsaved", () => {
  afterEach(() => document.body.replaceChildren());

  function mount() {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    let guard: LeaveGuard | null = null;
    renderBoard(root, session, { onGuard: (g) => (guard = g) });
    const fake = session as unknown as { unsentCount: number; rateLimitMessage: string | null; flush: ReturnType<typeof vi.fn> };
    return { root, session, fake, guard: guard as unknown as LeaveGuard };
  }
  const dialog = (): HTMLElement | null => document.querySelector(".dialog");
  const answer = async (selector: string): Promise<void> => {
    document.querySelector<HTMLButtonElement>(`.dialog ${selector}`)?.click();
    await flush();
  };

  it("nothing unsaved: it goes at once and asks nothing", () => {
    const { guard } = mount();
    const go = vi.fn();
    expect(guard.needed()).toBe(false);
    guard.leave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("“Rooms” with a change that waits asks; Stay keeps the board, Leave leaves", async () => {
    const { root, fake } = mount();
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    fake.unsentCount = 1;
    fake.rateLimitMessage = "Saving again in 30 s."; // no use in waiting for it
    const rooms = root.querySelector(".all-rooms-button") as HTMLButtonElement;
    rooms.click();
    rooms.click(); // one question at a time
    await flush();
    expect(document.querySelectorAll(".dialog")).toHaveLength(1);
    expect(dialog()?.textContent).toContain("Some of your changes are not saved yet.");
    expect(document.activeElement?.textContent).toBe("Stay");
    await answer(".dialog-cancel");
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    rooms.click();
    await flush();
    await answer(".dialog-confirm");
    expect(location.pathname).toBe("/");
    expect(fake.flush).not.toHaveBeenCalled();
  });

  it("a change that is only on its way gets a moment to arrive, and nothing is asked", async () => {
    const { guard, fake } = mount();
    fake.unsentCount = 1;
    fake.flush.mockImplementation(async () => {
      fake.unsentCount = 0;
      return true;
    });
    const go = vi.fn();
    guard.leave(go);
    await flush();
    expect(dialog()).toBeNull();
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("a change that is refused during that moment asks: its text is back, and Stay keeps it", async () => {
    const { root, guard, fake, session } = mount();
    const refuse = (change: Change): void => {
      fake.unsentCount = 1;
      fake.flush.mockImplementation(async () => {
        fake.unsentCount = 0;
        session.notify({ kind: "rejected", code: "room_full", message: "This room is full.", change });
        return true; // a refusal is an answer: nothing is left to send
      });
    };
    const go = vi.fn();
    refuse({ type: "card.moved", data: { cardId: "card1", columnId: "colB", after: null } });
    guard.leave(go);
    await flush();
    expect(dialog()?.textContent).toContain("Some of your changes could not be saved.");
    await answer(".dialog-cancel");

    refuse({ type: "card.created", data: { cardId: "cardNew", columnId: "colA", title: "Refused card", after: null } });
    guard.leave(go);
    await flush();
    expect(dialog()?.textContent).toContain("You typed text that is not saved.");
    await answer(".dialog-cancel");
    expect(go).not.toHaveBeenCalled();
    expect((root.querySelector(".add-card-input") as HTMLTextAreaElement).value).toBe("Refused card");
  });

  it.each<[string, (root: HTMLElement) => HTMLInputElement]>([
    [
      "a card title",
      (root) => {
        root.querySelector<HTMLElement>(".card-open")?.click();
        document.querySelector<HTMLElement>(".card-panel-edit-title")?.click();
        return document.querySelector(".card-panel-title-input") as HTMLInputElement;
      },
    ],
    [
      "a column name",
      (root) => {
        root.querySelector<HTMLElement>(".column-title")?.click();
        return root.querySelector(".column-rename") as HTMLInputElement;
      },
    ],
  ])("the question does not save %s that is half typed; Stay gives the field back", async (_name, open) => {
    const { root, guard, session } = mount();
    const field = open(root);
    await flush();
    field.focus();
    field.value = "Half ty";
    field.dispatchEvent(new Event("input"));
    const go = vi.fn();
    guard.leave(go);
    await flush();
    expect(dialog()?.textContent).toContain("You typed text that is not saved.");
    expect(document.activeElement?.textContent).toBe("Stay"); // the focus left the field
    expect(session.send).not.toHaveBeenCalled();
    await answer(".dialog-cancel");
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Half ty");
    expect(session.send).not.toHaveBeenCalled();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send.mock.calls[0]?.[1]).toMatchObject({ title: "Half ty" });
    expect(go).not.toHaveBeenCalled();
  });

  it("a panel that closes with a half-typed title in the focus saves nothing and keeps the text", async () => {
    const { root, session } = mount();
    root.querySelector<HTMLElement>(".card-open")?.click();
    document.querySelector<HTMLElement>(".card-panel-edit-title")?.click();
    await flush();
    const field = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    field.value = "Half ty";
    field.dispatchEvent(new Event("input"));
    closeAllPanels();
    field.dispatchEvent(new FocusEvent("blur")); // Chromium sends it when the field is removed
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(getDraft(session, "card1", "title")).toBe("Half ty");
  });

  it("a date that is typed and not saved asks, and is shown when the room closes", async () => {
    const { root, guard, session } = mount();
    root.querySelector<HTMLElement>(".card-open")?.click();
    const due = document.querySelector("#card-due-date") as HTMLInputElement;
    due.focus();
    due.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true }));
    expect(guard.needed()).toBe(false); // nothing in the field yet
    due.value = "2026-12-25";
    expect(guard.needed()).toBe(true);
    const go = vi.fn();
    guard.leave(go);
    await flush();
    expect(dialog()?.textContent).toContain("You typed text that is not saved.");
    expect(session.send).not.toHaveBeenCalled(); // the question saves nothing
    await answer(".dialog-cancel");
    expect(document.activeElement).toBe(due);
    expect(due.value).toBe("2026-12-25");
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector<HTMLTextAreaElement>(".unsaved-text-value")?.value).toBe("2026-12-25");
    expect(root.querySelector(".unsaved-text")?.textContent).toContain("Due date: “First”");
  });

  it("typed text asks too", async () => {
    const { guard, session } = mount();
    setDraft(session, Object.keys(session.state.cards)[0] ?? "", "comment-add", "typed");
    const go = vi.fn();
    guard.leave(go);
    await flush();
    expect(dialog()?.textContent).toContain("You typed text that is not saved.");
    await answer(".dialog-cancel");
    expect(go).not.toHaveBeenCalled();
  });

  const unloadAsks = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

  it("a room that closes shows what was typed and what was not sent, and leaving asks (P3-FIX-13)", async () => {
    const { root, session, guard } = mount();
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    const cardId = Object.keys(session.state.cards)[0] ?? "";
    setDraft(session, cardId, "description", "Typed description");
    (session as unknown as { unsentChanges: unknown }).unsentChanges = [
      { type: "comment.added", data: { cardId, commentId: "n", text: "Waiting comment" } },
      { type: "card.moved", data: { cardId, columnId: "colB", after: null } },
    ];
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector(".board")).toBeNull();
    expect(Array.from(root.querySelectorAll<HTMLTextAreaElement>(".unsaved-text-value")).map((t) => t.value)).toEqual([
      "Typed description",
      "Waiting comment",
    ]);
    // Who is typing presses Space or Enter in the text, not on the button.
    await flush();
    expect(document.activeElement).toBe(root.querySelector(".unsaved-text-value"));
    expect([unloadAsks(), guard.needed()]).toEqual([true, true]);

    const back = root.querySelector<HTMLElement>(".problem-back");
    back?.click();
    await flush();
    expect(dialog()?.textContent).toContain("You typed text that is not saved. It is lost when you leave.");
    await answer(".dialog-cancel");
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(root.querySelectorAll(".unsaved-text-value")).toHaveLength(2);
    back?.click();
    await flush();
    await answer(".dialog-confirm");
    expect(location.pathname).toBe("/");
  });

  it("a room that closes with nothing unsaved shows its page alone", async () => {
    const { root, session } = mount();
    session.notify({ kind: "fatal", code: "unauthorized" });
    expect(root.querySelector(".unsaved-texts")).toBeNull();
    await flush();
    expect(document.activeElement).toBe(root.querySelector(".problem-back"));
    expect(unloadAsks()).toBe(false);
  });
});

// P2-FIX-04b: the board rebuilds its columns on every remote change. A field being edited keeps
// its text, focus and caret, a refused save gives the text back, and a render alone never moves
// the focus into an editor the user did not open.
describe("renderBoard edit-safe re-render (P2-FIX-04b)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  // openRename opens the column's menu and chooses Rename, then returns the rename input.
  function openRename(root: HTMLElement, columnId: string): HTMLInputElement {
    (root.querySelector(`.column-menu[data-focus-key="col-menu:${columnId}"]`) as HTMLElement).click();
    const item = Array.from(document.querySelectorAll(".menu [role='menuitem']")).find(
      (i) => i.textContent === "Rename",
    ) as HTMLElement;
    item.click();
    return root.querySelector(".column-rename") as HTMLInputElement;
  }

  it("a rename input keeps its text, focus and caret when someone else changes the board", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const input = openRename(root, "colA");
    await flush();
    expect(document.activeElement).toBe(input);

    input.value = "Backlog";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(3, 3);
    session.notify(); // a change by someone else

    const again = root.querySelector(".column-rename") as HTMLInputElement;
    expect(again).not.toBeNull();
    expect(again.value).toBe("Backlog");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(3);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("an open column menu closes and says why when its column gets another name or is deleted (P2-FIX-50)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const open = (): void => root.querySelector<HTMLElement>('[data-column-id="colB"] .column-menu')?.click();

    open();
    session.notify({ kind: "state" });
    expect(document.querySelector(".menu")).not.toBeNull(); // nothing changed about this column
    session.state.columns = session.state.columns.map((c) => (c.columnId === "colB" ? { ...c, title: "Green" } : c));
    session.notify({ kind: "state" });
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelector(".toast")?.textContent).toContain("“Done” is now “Green”.");
    expect((document.activeElement as HTMLElement).dataset.focusKey).toBe("col-menu:colB");

    // A new column at the far end changes nothing the menu of "To do" offers.
    root.querySelector<HTMLElement>('[data-column-id="colA"] .column-menu')?.click();
    session.state.columns = [...session.state.columns, { ...session.state.columns[1]!, columnId: "colC", title: "Far", cards: [] }];
    session.notify({ kind: "state" });
    expect(document.querySelector(".menu")).not.toBeNull();

    // It does for its neighbour, which can move right now.
    open();
    session.state.columns = session.state.columns.slice(0, 2);
    session.notify({ kind: "state" });
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelector(".toast")?.textContent).toContain("The columns changed. Open the menu again.");

    open();
    session.state.columns = session.state.columns.filter((c) => c.columnId !== "colB");
    session.notify({ kind: "state" });
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelector(".toast")?.textContent).toContain("“Green” was deleted.");
    expect(document.activeElement).not.toBe(document.body);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a blur caused by a rebuild sends nothing; a real blur commits", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const input = openRename(root, "colA");
    await flush();
    input.value = "Backlog";
    input.dispatchEvent(new Event("input"));

    rebuilding(() => input.dispatchEvent(new FocusEvent("blur")));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".column-rename")).not.toBeNull();

    input.dispatchEvent(new FocusEvent("blur")); // the user leaves the field
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send.mock.calls[0]![0]).toBe("column.renamed");
    expect(session.send.mock.calls[0]![1]).toEqual({ columnId: "colA", title: "Backlog" });
  });

  it("a rename the server refused later is back in its input, without the note of a change by someone else", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    session.notify({ kind: "rejected", message: "No.", change: { type: "column.renamed", data: { columnId: "colA", title: "Backlog" } } });
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    expect(input.value).toBe("Backlog");
    expect(root.querySelector(".changed-note")).toBeNull();

    // Saved again it is sent at once: nobody else changed the name.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ columnId: "colA", title: "Backlog" }]);
  });

  it("a refused rename reopens the input with the typed name", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    renderBoard(root, session);
    const input = openRename(root, "colA");
    await flush();
    input.value = "Backlog";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();

    const again = root.querySelector(".column-rename") as HTMLInputElement;
    expect(again).not.toBeNull();
    expect(again.value).toBe("Backlog");
    expect(document.activeElement).toBe(again);
    expect(root.querySelector(".save-status")?.textContent).toContain("You are offline.");
    // Nothing was applied: the column still shows its input, not the old or the new title.
    expect(root.querySelector('[data-column-id="colA"] .column-title')).toBeNull();
  });

  it("a refused new column gives the typed title back to the box", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    session.send.mockResolvedValueOnce({ ok: false, code: "forbidden", message: "You cannot change this board." });
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    const input = root.querySelector(".add-column-input") as HTMLInputElement;
    input.value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();

    const again = root.querySelector(".add-column-input") as HTMLInputElement;
    expect(again).not.toBeNull();
    expect(again.value).toBe("Doing");
  });

  it("a caret in the add-card box survives a remote change", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    const colA = root.querySelector('[data-column-id="colA"]') as HTMLElement;
    (colA.querySelector(".add-card") as HTMLElement).click();
    await flush();
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(ta);
    ta.value = "Write the summary";
    ta.dispatchEvent(new Event("input"));
    ta.setSelectionRange(4, 4);

    session.notify(); // a change by someone else

    const again = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    expect(again.value).toBe("Write the summary");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(4);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a caret in the add-column box survives a remote change", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    await flush();
    const input = root.querySelector(".add-column-input") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    input.value = "Backlog";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(3, 3);

    session.notify(); // a change by someone else

    const again = root.querySelector(".add-column-input") as HTMLInputElement;
    expect(again.value).toBe("Backlog");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(3);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a remote change never moves the focus into an open editor the user left", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    // The add-card form of the other column is open (it took the focus once, on opening).
    (root.querySelector('[data-column-id="colB"] .add-card') as HTMLElement).click();
    await flush();
    const box = root.querySelector('[data-column-id="colB"] .add-card-input') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);

    // The user is back on a card tile in the first column.
    (root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLElement).focus();
    session.notify(); // a change by someone else

    const again = root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLElement;
    expect(document.activeElement).toBe(again);
    expect(root.querySelector('[data-column-id="colB"] .add-card-input')).not.toBeNull(); // still open
  });
});

// P2-FIX-05: everything the board opens over itself lives on document.body and must go when the
// board does; a side panel button pressed again brings its panel back to the front. P2-FIX-29: a
// second side panel closes the first.
describe("renderBoard teardown and panels (P2-FIX-05)", () => {
  afterEach(() => {
    closeAllDialogs();
    closeMenu();
    closeAllPanels();
    document.body.replaceChildren();
  });

  it("the cleanup closes an open card panel, side panel, menu and dialog", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);

    (root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLElement).click();
    expect(document.querySelector(".card-panel")).not.toBeNull();
    roomMenu(root, "menu-people");
    expect(document.querySelector(".members-panel")).not.toBeNull();
    (root.querySelector('.card-actions[data-focus-key="card-actions:card2"]') as HTMLElement).click();
    expect(document.querySelector(".menu")).not.toBeNull();
    void confirmDialog({ title: "Delete?", message: "Really?", confirmLabel: "Delete" });
    expect(document.querySelectorAll(".dialog-backdrop").length).toBe(1);
    (root.querySelector(".filter-menu-button") as HTMLElement).click(); // the filter bar's own popup
    expect(document.querySelectorAll(".filter-menu").length).toBe(1);

    cleanup();

    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.querySelector(".members-panel")).toBeNull();
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelectorAll(".filter-menu").length).toBe(0);
    expect(document.querySelectorAll(".dialog-backdrop").length).toBe(0);
  });

  it("pressing People again keeps one panel, last in the body, with the focus on its close button", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);

    const people = root.querySelector(".people-stack-button") as HTMLElement;
    people.click();
    // The panels live on document.body, not inside the board's root.
    expect(root.querySelector(".members-panel")).toBeNull();
    expect(document.querySelectorAll(".members-panel").length).toBe(1);

    // A card opened afterwards is on top of the panel.
    (root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLElement).click();
    expect(document.body.lastElementChild?.classList.contains("card-panel")).toBe(true);

    people.click(); // again: the panel comes back to the front
    await Promise.resolve(); // the frame focuses in a microtask
    expect(document.querySelectorAll(".members-panel").length).toBe(1);
    const aside = document.querySelector(".members-panel") as HTMLElement;
    expect(document.body.lastElementChild).toBe(aside);
    expect(document.activeElement).toBe(aside.querySelector(".members-close"));
    cleanup();
  });

  it("every panel of the Room menu closes the side panel that is open and opens its own (P2-FIX-29)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "owner"); // the owner has all four panels
    const cleanup = renderBoard(root, session);
    const room = root.querySelector(".room-menu-button") as HTMLElement;

    // What each item opens and where the focus goes: the Labels panel starts in its name field,
    // the others on their close button.
    const panels = [
      { item: "menu-people", panel: "side-panel members-panel", focus: ".members-close" },
      { item: "menu-labels", panel: "side-panel labels-panel", focus: ".label-name-input" },
      { item: "menu-archived", panel: "side-panel archived-panel", focus: ".archived-close" },
      { item: "menu-activity", panel: "side-panel activity-panel", focus: ".activity-close" },
    ];
    const open = (): string[] => Array.from(document.querySelectorAll(".side-panel")).map((p) => p.className);

    let pairs = 0;
    for (const first of panels) {
      for (const second of panels) {
        if (first === second) continue;
        const what = `${first.item} then ${second.item}`;
        roomMenu(root, first.item);
        expect(open(), what).toEqual([first.panel]);

        roomMenu(root, second.item);
        expect(open(), what).toEqual([second.panel]);
        // The menu itself is closed again, and its button says so.
        expect(document.querySelector(".menu"), what).toBeNull();
        expect(room.getAttribute("aria-expanded"), what).toBe("false");
        await Promise.resolve(); // the frame focuses in a microtask
        expect(document.activeElement, what).toBe(document.querySelector(`.side-panel ${second.focus}`));

        // Its close button gives the focus to the Room button, which opened it, and nothing stays open.
        (document.querySelector(".side-panel .icon-button") as HTMLElement).click();
        expect(open(), what).toEqual([]);
        expect(document.activeElement, what).toBe(room);
        pairs++;
      }
    }
    expect(pairs).toBe(12); // four panels, every ordered pair
    cleanup();
  });

  it("an open drawer makes the board and its header inert; closing it gives them back (P2-FIX-30)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "owner");
    const cleanup = renderBoard(root, session);
    expect(root.hasAttribute("inert")).toBe(false);

    // A press in a browser puts the focus on the control; a menu item gives it to the Room button.
    const press = (selector: string) => (): void => {
      const control = root.querySelector(selector) as HTMLElement;
      control.focus();
      control.click();
    };
    for (const [openIt, panel, opener] of [
      [() => roomMenu(root, "menu-people"), ".members-panel", ".room-menu-button"],
      [() => roomMenu(root, "menu-labels"), ".labels-panel", ".room-menu-button"],
      [() => roomMenu(root, "menu-archived"), ".archived-panel", ".room-menu-button"],
      [() => roomMenu(root, "menu-activity"), ".activity-panel", ".room-menu-button"],
      [press(".people-stack-button"), ".members-panel", ".people-stack-button"],
      [press('.card-open[data-focus-key="card:card1"]'), ".card-panel", '.card-open[data-focus-key="card:card1"]'],
    ] as const) {
      openIt();
      const drawer = document.querySelector(panel) as HTMLElement;
      expect(drawer, panel).not.toBeNull();
      // The whole board view, header included, is under the backdrop and inert.
      expect(root.hasAttribute("inert"), panel).toBe(true);
      const backdrop = drawer.previousElementSibling as HTMLElement;
      expect(backdrop.className, panel).toBe("drawer-backdrop");

      backdrop.click(); // a click outside the drawer closes it
      expect(document.querySelector(panel), panel).toBeNull();
      expect(document.querySelector(".drawer-backdrop"), panel).toBeNull();
      expect(root.hasAttribute("inert"), panel).toBe(false);
      // The focus is back on what opened the drawer.
      expect(document.activeElement, `${panel} from ${opener}`).toBe(root.querySelector(opener));
    }
    cleanup();
  });

  it("the backdrop of a card opened from Archived closes only the card, and the focus stays in Archived (P2-FIX-30)", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const state = makeState();
    (state.cards.card2 as { archived: boolean }).archived = true;
    const session = makeFakeSession(state);
    const cleanup = renderBoard(root, session);

    roomMenu(root, "menu-archived");
    const archived = document.querySelector(".archived-panel") as HTMLElement;
    await Promise.resolve(); // the panel has taken the focus (its close button)
    const row = archived.querySelector(".archived-card") as HTMLElement;
    row.focus(); // a click in a browser puts the focus on the row
    row.click();
    const card = document.querySelector(".card-panel") as HTMLElement;
    // Archived is under the card's own backdrop and inert; the card is not.
    // Only the top drawer's backdrop dims (P2-FIX-35): the one under it is marked as covered.
    expect(Array.from(document.querySelectorAll(".drawer-backdrop, .side-panel, .card-panel")).map((p) => p.className)).toEqual([
      "drawer-backdrop is-covered",
      "side-panel archived-panel",
      "drawer-backdrop",
      "card-panel",
    ]);
    expect(archived.hasAttribute("inert")).toBe(true);
    expect(card.hasAttribute("inert")).toBe(false);

    (card.previousElementSibling as HTMLElement).click();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(archived.isConnected).toBe(true);
    expect(archived.hasAttribute("inert")).toBe(false);
    expect(root.hasAttribute("inert")).toBe(true); // Archived is still a modal drawer
    expect(document.querySelectorAll(".drawer-backdrop")).toHaveLength(1);
    // The focus goes back to the row that opened the card, one microtask after the close.
    await Promise.resolve();
    expect(document.activeElement).toBe(archived.querySelector(".archived-card"));

    (archived.previousElementSibling as HTMLElement).click();
    expect(document.querySelector(".archived-panel")).toBeNull();
    expect(root.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(root.querySelector(".room-menu-button"));
    cleanup();
  });

  it("Manage labels in a card opened from Archived closes Archived and keeps the card (P2-FIX-29)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const state = makeState();
    (state.cards.card2 as { archived: boolean }).archived = true;
    const session = makeFakeSession(state);
    const cleanup = renderBoard(root, session);

    roomMenu(root, "menu-archived");
    (document.querySelector(".archived-panel .archived-card") as HTMLElement).click();
    // The P2-FIX-05 stacking stays: the card sits on top of the Archived panel.
    expect(Array.from(document.querySelectorAll(".side-panel, .card-panel")).map((p) => p.className)).toEqual([
      "side-panel archived-panel",
      "card-panel",
    ]);

    (document.querySelector(".card-panel .label-edit") as HTMLElement).click(); // opens the picker
    (document.querySelector(".card-panel .label-manage") as HTMLElement).click();
    expect(Array.from(document.querySelectorAll(".side-panel, .card-panel")).map((p) => p.className)).toEqual([
      "card-panel",
      "side-panel labels-panel",
    ]);
    cleanup();
  });

  it("the avatar stack announces that it opens a dialog, and the People panel closes back to it (P2-REVIEW, P2-FIX-39)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);

    const people = root.querySelector(".people-stack-button") as HTMLElement;
    expect(people.getAttribute("aria-haspopup")).toBe("dialog");
    people.focus(); // a press in a browser puts the focus on the button
    people.click();
    expect(document.querySelector(".members-panel")).not.toBeNull();
    // The panel is a modal dialog (P2-FIX-30): the header under it is inert, so nobody can reach
    // the button while the panel is open, and it has no open state to say.
    expect(root.hasAttribute("inert")).toBe(true);

    (document.querySelector(".members-close") as HTMLElement).click(); // the panel's close button
    expect(document.querySelector(".members-panel")).toBeNull();
    expect(document.activeElement).toBe(people);
    cleanup();
  });

  it("a failing join in the no_member path shows an error with Try again", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    session.send.mockResolvedValueOnce({ ok: false, code: "no_member", message: "Set your name on this board first." });
    session.join.mockRejectedValueOnce(new Error("network down"));
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();

    const input = document.querySelector(".dialog-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = "Ana";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();

    const alert = root.querySelector(".save-status .state-error-inline");
    expect(alert?.textContent).toBe("Something went wrong.");
    expect(root.querySelector(".retry-button")).not.toBeNull();
    expect(root.querySelector(".save-status")?.textContent).not.toContain("Saving…");
  });
});

// P2-FIX-06: a card opened from Archived reports a delete by someone else, and the keyboard pick-up
// is refused while a filter hides cards (OQ-28 proposed default).
describe("renderBoard small fixes (P2-FIX-06)", () => {
  afterEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("a card opened from Archived reports a remote delete", async () => {
    const state = makeState();
    state.cards["card1"]!.archived = true;
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(state, "edit");
    const cleanup = renderBoard(root, session);

    roomMenu(root, "menu-archived");
    await flush();
    (document.querySelector(".archived-card") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".card-panel")).not.toBeNull();

    // Someone else deletes the card: the panel closes and the board says so.
    delete session.state.cards["card1"];
    session.notify();
    await flush();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(root.querySelector(".save-status")?.textContent).toBe("This card was deleted.");
    cleanup();
  });

  it("with a filter active Space announces the filter message and picks nothing up", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    const cleanup = renderBoard(root, session);

    vi.useFakeTimers();
    try {
      const search = root.querySelector(".filter-search") as HTMLInputElement;
      search.value = "First";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }

    const tile = root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLButtonElement;
    expect(tile).not.toBeNull(); // the filter keeps this card visible
    tile.focus();
    tile.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));

    expect(root.querySelector(".is-picked")).toBeNull();
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
      "Cards are filtered. Use “Move to…” or clear the filters.",
    );
    cleanup();
  });
});

describe("the add-column form's error message (P2-FIX-21)", () => {
  const shown = (root: HTMLElement): string => {
    const el = root.querySelector<HTMLElement>(".add-column-form .field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };

  it("stays after a change by another person, leaves on typing and after Cancel", async () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    renderBoard(root, session);
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    expect(shown(root)).toBe("Enter a column title.");
    const before = root.querySelector(".add-column-form .field-error");
    session.notify();
    session.notify();
    await flush();
    expect(root.querySelector(".add-column-form .field-error")).not.toBe(before); // rebuilt
    expect(shown(root)).toBe("Enter a column title.");

    const input = root.querySelector(".add-column-input") as HTMLInputElement;
    input.value = "D";
    input.dispatchEvent(new Event("input"));
    expect(shown(root)).toBe("");
    session.notify();
    expect(shown(root)).toBe("");

    (root.querySelector(".add-column-input") as HTMLInputElement).value = "";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    expect(shown(root)).toBe("Enter a column title.");
    (root.querySelector(".add-column-cancel") as HTMLElement).click();
    (root.querySelector(".add-column-button") as HTMLElement).click();
    expect(root.querySelector(".add-column-input")).not.toBeNull();
    expect(shown(root)).toBe("");
    expect(session.send).not.toHaveBeenCalled();
  });
});

// Every message of the board is spoken once, when it is new (P2-FIX-28). The board builds its
// status slot, its banner and its notes again on later events; none of those parts is a live
// region, and a redraw that shows the same words again says nothing. The tests empty the regions
// after each message: that stands in for the screen reader having read it.
describe("the board speaks each message once (P2-FIX-28)", () => {
  beforeEach(() => {
    // The regions take their text in the next animation frame; run the frame at once.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    sessionStorage.clear();
  });

  const alertText = (): string => document.querySelector(".alert-region")?.textContent ?? "";
  const politeText = (): string => document.querySelector('[aria-live="polite"]')?.textContent ?? "";
  const heard = (): void => {
    for (const el of document.querySelectorAll('.alert-region, [aria-live="polite"]')) el.textContent = "";
  };

  function mount(role: "owner" | "edit" | "view" = "edit") {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), role);
    renderBoard(root, session);
    return { root, session };
  }

  function addColumn(root: HTMLElement): void {
    (root.querySelector(".add-column-button") as HTMLElement).click();
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Doing";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
  }

  it("a refused change: the message bar is plain text and the message is spoken once", () => {
    const { root, session } = mount();
    session.notify({ kind: "rejected", message: "The server did not accept this request." });
    const bar = root.querySelector(".msg-bar") as HTMLElement;
    expect(bar.getAttribute("role")).toBeNull();
    expect(bar.getAttribute("aria-live")).toBeNull();
    expect(alertText()).toBe("The server did not accept this request.");

    // A second refusal is news, also with the same words.
    heard();
    session.notify({ kind: "rejected", message: "The server did not accept this request." });
    expect(alertText()).toBe("The server did not accept this request.");
  });

  it("a save error is spoken once; later board changes keep it on screen and say nothing", async () => {
    const { root, session } = mount();
    session.send.mockRejectedValueOnce(new Error("secret xyz"));
    addColumn(root);
    await flush();
    const shown = (): HTMLElement => root.querySelector(".save-status .state-error-inline") as HTMLElement;
    expect(shown().textContent).toBe("Something went wrong.");
    expect(shown().getAttribute("role")).toBeNull();
    expect(alertText()).toBe("Something went wrong.");

    heard();
    const before = shown();
    session.notify();
    session.notify();
    expect(shown()).not.toBe(before); // the slot was built again
    expect(shown().textContent).toBe("Something went wrong."); // still on screen, with its retry
    expect(root.querySelector(".save-status .retry-button")?.textContent).toBe("Try again");
    expect(alertText()).toBe(""); // and not spoken again
  });

  it("“could not be applied” is spoken once, not again by a board change", async () => {
    const { root, session } = mount();
    session.send.mockResolvedValueOnce({ ok: false, code: "ignored", message: "This change is not possible right now." });
    addColumn(root);
    await flush();
    expect(alertText()).toBe("This change could not be applied.");
    heard();
    session.notify();
    expect(root.querySelector(".save-status .state-error-inline")?.textContent).toBe("This change could not be applied.");
    expect(alertText()).toBe("");
  });

  it("the save status has one live line, which only a new status writes", async () => {
    const { root, session } = mount();
    const status = root.querySelector(".save-status") as HTMLElement;
    const line = root.querySelector(".save-status .save-line") as HTMLElement;
    expect(status.getAttribute("role")).toBeNull();
    expect(line.getAttribute("role")).toBe("status");
    expect(status.firstElementChild).toBe(line);

    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    addColumn(root);
    await flush();
    expect(line.textContent).toBe("You are offline.");
    const written = line.firstChild;

    // Two board changes: the line is the same element with the same text node, so nothing was
    // written and a screen reader has nothing to read again.
    session.notify();
    session.notify();
    expect(root.querySelector(".save-status .save-line")).toBe(line);
    expect(line.firstChild).toBe(written);
    expect(status.textContent).toBe("You are offline.");
    // No other live region sits in the slot, whatever it shows.
    expect(status.querySelectorAll("[role], [aria-live]")).toHaveLength(1);
  });

  it("the save status sits in the header's own slot; only a long text marks the slot wide (P2-FIX-34)", async () => {
    const { root, session } = mount();
    const slot = root.querySelector(".board-header-right > .header-save") as HTMLElement;
    expect(slot.querySelector(".save-status")).not.toBeNull();
    expect(root.querySelectorAll(".save-status")).toHaveLength(1);
    // It left the status group, so "N online" and the badges never move when it shows.
    expect(root.querySelector(".header-status .save-status")).toBeNull();
    expect(slot.classList.contains("is-wide")).toBe(false);

    addColumn(root);
    expect(slot.textContent).toBe("Saving…");
    expect(slot.classList.contains("is-wide")).toBe(false);
    await flush();
    expect(slot.textContent).toBe("Saved");
    expect(slot.classList.contains("is-wide")).toBe(false);

    // A refusal is a sentence: it gets room. (The add-column box stays open after a save.)
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    (root.querySelector(".add-column-input") as HTMLInputElement).value = "Review";
    (root.querySelector(".add-column-submit") as HTMLElement).click();
    await flush();
    expect(slot.textContent).toBe("You are offline.");
    expect(slot.classList.contains("is-wide")).toBe(true);
  });

  it("a note in the save slot marks it wide, with or without a save status (P2-FIX-34)", () => {
    const { root, session } = mount();
    const slot = root.querySelector(".header-save") as HTMLElement;
    expect(slot.classList.contains("is-wide")).toBe(false);
    (session as { historyGapFrom: number | null }).historyGapFrom = 1501;
    session.notify();
    expect(slot.querySelector(".history-gap-note")).not.toBeNull();
    expect(slot.classList.contains("is-wide")).toBe(true);
    (session as { historyGapFrom: number | null }).historyGapFrom = null;
    session.notify();
    expect(slot.classList.contains("is-wide")).toBe(false);
  });

  it("leaving the board takes its toast along (P2-FIX-34)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const cleanup = renderBoard(root, makeFakeSession(makeState(), "edit"));
    showToast({ text: "Card archived", action: { label: "Undo", onSelect: () => {} } });
    expect(document.querySelector(".toast")).not.toBeNull();
    cleanup();
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("the notes of the status slot are plain text, each spoken once when it first shows", () => {
    const { root, session } = mount();
    expect(politeText()).toBe(""); // a board without notes says nothing

    (session as { outdated: boolean }).outdated = true;
    session.notify({ kind: "outdated" });
    expect(root.querySelector(".outdated-note")?.getAttribute("role")).toBeNull();
    expect(politeText()).toBe("A new version of Kanished is available. Reload the page to see every change.");

    heard();
    session.notify();
    session.notify();
    expect(root.querySelector(".outdated-note")).not.toBeNull(); // still on screen
    expect(politeText()).toBe("");

    // A second note appears: only the new one is spoken.
    (session as { historyGapFrom: number | null }).historyGapFrom = 1501;
    session.notify();
    expect(root.querySelector(".history-gap-note")?.getAttribute("role")).toBeNull();
    expect(politeText()).toBe("History before #1501 is not available.");
    heard();
    session.notify();
    expect(politeText()).toBe("");
  });

  it("notes that are there when the board opens are spoken together, once", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), "edit");
    (session as { unreadable: number }).unreadable = 3;
    (session as { historyGapFrom: number | null }).historyGapFrom = 20;
    renderBoard(root, session);
    expect(root.querySelector(".unreadable-note")?.getAttribute("role")).toBeNull();
    expect(politeText()).toBe("Some data could not be read (3 changes). History before #20 is not available.");
    heard();
    session.notify();
    expect(politeText()).toBe("");
  });

  it("the offline banner is spoken when the connection goes, not when the banner is built again", () => {
    const { root, session } = mount();
    (session as unknown as { pendingCount: number }).pendingCount = 2;
    session.notify({ kind: "status", status: "offline" });
    expect(root.querySelector(".banner-offline")?.getAttribute("role")).toBeNull();
    expect(politeText()).toBe("Offline — reconnecting… 2 changes waiting to be sent.");

    // A sync event builds the banner again while the board is still offline.
    heard();
    const before = root.querySelector(".banner-offline");
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-offline")).not.toBe(before);
    expect(root.querySelector(".banner-offline")?.textContent).toContain("Offline — reconnecting…");
    expect(politeText()).toBe("");

    // Back online and offline again is a new state: it is spoken again.
    (session as unknown as { pendingCount: number }).pendingCount = 0;
    session.notify({ kind: "status", status: "online" });
    expect(politeText()).toBe("Back online.");
    heard();
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("");
    session.notify({ kind: "status", status: "offline" });
    expect(politeText()).toBe("Offline — reconnecting…");
  });

  it("“You are offline” goes everywhere when the connection is back; another message stays (P3-FIX-13)", async () => {
    const { root, session } = mount("owner");
    onTestFinished(closeAllPanels);
    onTestFinished(closeAllDialogs);
    const said = () => ["panel-error", "dialog-error"].map((c) => document.querySelector(`.${c}`)?.textContent);
    // The Labels panel, whose line is filled by hand here, and the Rename dialog over it.
    roomMenu(root, "menu-labels");
    const answers = async (code: "offline" | "ignored") => {
      session.send.mockResolvedValueOnce({ ok: false, code, message: messageFor(code) });
      document.querySelector<HTMLElement>(".dialog-confirm")?.click();
      await flush();
      const line = document.querySelector<HTMLElement>(".panel-error");
      if (line !== null) line.textContent = messageFor(code);
      expect(said()).toEqual([messageFor(code), messageFor(code)]);
      session.notify({ kind: "status", status: "offline" });
      session.notify({ kind: "status", status: "online" });
    };
    roomMenu(root, "menu-rename");
    const field = document.querySelector<HTMLInputElement>("#rename-input")!;
    field.value = "Another name";
    await answers("offline");
    expect(said()).toEqual(["", ""]);
    expect(alertText()).toBe("");
    expect([field.value, field.getAttribute("aria-invalid")]).toEqual(["Another name", null]);
    await answers("ignored");
    expect(said()).toEqual([messageFor("ignored"), messageFor("ignored")]);
  });

  it("“You are offline” goes from the header and the toast too; another message stays (P3-FIX-13)", async () => {
    const { root, session } = mount("owner");
    onTestFinished(() => closeToast());
    const said = () => [root.querySelector(".save-line")?.textContent, document.querySelector(".toast-text")?.textContent];
    for (const [code, after] of [["offline", ["", undefined]], ["forbidden", [messageFor("forbidden"), messageFor("forbidden")]]] as const) {
      root.querySelector<HTMLElement>(".card-actions")?.click();
      session.notify({ kind: "status", status: "offline" }); // the open menu still works
      session.send.mockResolvedValueOnce({ ok: false, code, message: messageFor(code) });
      Array.from(document.querySelectorAll<HTMLElement>(".menu-item")).find((b) => b.textContent === "Archive")?.click();
      await flush();
      showToast({ text: messageFor(code), alert: true });
      expect(said()).toEqual([messageFor(code), messageFor(code)]);
      session.notify({ kind: "status", status: "online" });
      expect(said()).toEqual(after);
    }
  });

  it("the connection that is back is spoken also when another banner follows", () => {
    const { session } = mount();
    const fake = session as unknown as { syncError: string | null; rateLimitMessage: string | null };
    session.notify({ kind: "status", status: "offline" });
    fake.syncError = "network";
    session.notify({ kind: "status", status: "online" });
    expect(politeText()).toBe("Back online. Some changes could not be loaded. Retrying…");
    // The changes that are still missing are not called loaded.
    fake.rateLimitMessage = "Saving again in 30 s.";
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("Saving again in 30 s.");
    session.notify({ kind: "status", status: "offline" });
    session.notify({ kind: "status", status: "online" });
    expect(politeText()).toBe("Back online. Saving again in 30 s.");
  });

  it("no line of a banner stays in the live region after the banner has gone", () => {
    const { session } = mount();
    const fake = session as unknown as { syncError: string | null; rateLimitMessage: string | null };
    fake.syncError = "network";
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("Some changes could not be loaded. Retrying…");
    fake.syncError = null;
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("All changes are loaded.");
    fake.rateLimitMessage = "Saving again in 30 s.";
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("Saving again in 30 s.");
    fake.rateLimitMessage = null;
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("");
  });

  it("the sync banner is spoken once while the sync keeps failing", () => {
    const { root, session } = mount();
    (session as unknown as { syncError: string | null }).syncError = "network";
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")?.getAttribute("role")).toBeNull();
    expect(politeText()).toBe("Some changes could not be loaded. Retrying…");

    heard();
    session.notify({ kind: "sync" }); // the next retry failed too: the banner is built again
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")).not.toBeNull();
    expect(politeText()).toBe("");

    // Cleared and failing again later: spoken again.
    (session as unknown as { syncError: string | null }).syncError = null;
    session.notify({ kind: "sync" });
    expect(root.querySelector(".banner-sync")).toBeNull();
    (session as unknown as { syncError: string | null }).syncError = "network";
    session.notify({ kind: "sync" });
    expect(politeText()).toBe("Some changes could not be loaded. Retrying…");
  });

  it("“No cards match” is spoken by the filter bar when it appears, not with every board change", async () => {
    const { root, session } = mount();
    // Only the debounce of the search field is faked: the animation frame stays the one above.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const search = root.querySelector(".filter-search") as HTMLInputElement;
      search.value = "zzz";
      search.dispatchEvent(new Event("input"));
      vi.advanceTimersByTime(150);
    } finally {
      vi.useRealTimers();
    }
    // The status line is a live region of its own, so the board says nothing beside it.
    const line = root.querySelector(".filter-status") as HTMLElement;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toBe("No cards match");
    expect(politeText()).toBe("");

    const written: MutationRecord[] = [];
    const seen = new MutationObserver((records) => written.push(...records));
    seen.observe(line, { childList: true, characterData: true, subtree: true });
    session.notify();
    session.notify();
    await Promise.resolve();
    seen.disconnect();
    expect(root.querySelector(".filter-status")).toBe(line);
    expect(written).toHaveLength(0);
  });
});

describe("renderBoard: the API tokens page (P3-02)", () => {
  afterEach(() => {
    closeAllDialogs();
    closeMenu();
    closeAllPanels();
    document.body.replaceChildren();
  });

  function fakeTokensApi() {
    return {
      listTokens: vi.fn(async () => []),
      createToken: vi.fn(async () => ({ tokenId: "tokenid0001" })),
      revokeToken: vi.fn(async () => {}),
    };
  }

  function mountBoard(role: "owner" | "edit" | "view" = "edit") {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), role);
    (session as unknown as { link: unknown }).link = {
      host: "http://localhost:8080",
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    const api = fakeTokensApi();
    const cleanup = renderBoard(root, session, { tokensApi: api as unknown as ApiClient });
    // "AI connections" in the Room menu opens the page (P2-FIX-39).
    const openTokens = (): void => roomMenu(root, "menu-tokens");
    return { root, session, api, cleanup, openTokens };
  }

  it("the Room menu has “AI connections” after the board's own panels; Share stays in the bar (P2-FIX-39)", () => {
    const { root } = mountBoard("edit");
    expect(roomMenuLabels(root)).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]);
    expect(root.querySelector(".board-header-right .share-button")?.textContent).toBe("Share");
  });

  it("the page asks with the client of the open room, which hears that the room is gone (P4-04)", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: "room_not_found", message: "" } }), { status: 404 }));
    onTestFinished(() => void vi.unstubAllGlobals());
    const session = makeFakeSession(makeState(), "edit");
    const link = { host: "http://localhost:8080", roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) };
    const api = new ApiClient({ secret: link.secret });
    const gone = (api.onGone = vi.fn());
    Object.assign(session, { link, api });
    const root = document.createElement("div");
    document.body.append(root);
    renderBoard(root, session);
    roomMenu(root, "menu-tokens");
    await waitUntil(() => gone.mock.calls.length > 0, "the word that the room is gone");
  });

  it("a view link has no “AI connections” item", () => {
    const { root } = mountBoard("view");
    expect(roomMenuLabels(root)).toEqual(["People", "Labels", "Archived", "Export…"]);
    expect(root.querySelector(".tokens-page")).toBeNull();
  });

  it("“AI connections” shows the page in place of the board; the header stays", () => {
    const { root, openTokens, api } = mountBoard("owner");
    const slot = root.querySelector(".tokens-slot") as HTMLElement;
    expect(slot.hidden).toBe(true);
    // An open card and a side panel belong to the board: they close.
    (root.querySelector('.card-open[data-focus-key="card:card1"]') as HTMLElement).click();
    expect(document.querySelector(".card-panel")).not.toBeNull();
    openTokens();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(slot.hidden).toBe(false);
    expect(slot.querySelector(".tokens-page .tokens-title")?.textContent).toBe("Connect an AI app");
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(true);
    expect((root.querySelector(".board-header") as HTMLElement).hidden).toBe(false);
    expect(tokensItemCurrent(root)).toBe("page");
    expect(api.listTokens).toHaveBeenCalledWith(TEST_ROOM);
    // A second press keeps the same page (a typed name is not lost).
    const page = slot.querySelector(".tokens-page");
    openTokens();
    expect(slot.querySelector(".tokens-page")).toBe(page);
    expect(api.listTokens).toHaveBeenCalledTimes(1);
  });

  it("Back to board empties the page, shows the board again and gives the focus back to the Room button", () => {
    const { root, openTokens } = mountBoard("edit");
    openTokens();
    (root.querySelector(".tokens-back") as HTMLElement).click();
    const slot = root.querySelector(".tokens-slot") as HTMLElement;
    expect(slot.hidden).toBe(true);
    expect(slot.childElementCount).toBe(0);
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(false);
    expect(document.activeElement).toBe(root.querySelector(".room-menu-button"));
    expect(tokensItemCurrent(root)).toBeNull();
    // It opens again afterwards.
    openTokens();
    expect(slot.querySelector(".tokens-page")).not.toBeNull();
  });

  it("“Skip to board” goes with the board, which it leads to, and comes back with it (P3-REVIEW)", () => {
    const { root, openTokens } = mountBoard("edit");
    const skip = root.querySelector(".skip-link") as HTMLElement;
    openTokens();
    expect(skip.hidden).toBe(true);
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(skip.hidden).toBe(false);
  });

  it("the board keeps following the room while the page is open, and the page is not rebuilt", () => {
    const { root, openTokens, session } = mountBoard("edit");
    openTokens();
    const input = tokenNameInput(root);
    input.value = "Agent A";
    (session.state.cards.card1 as { title: string }).title = "Renamed meanwhile";
    session.notify({ kind: "state" });
    expect(root.querySelector(".token-name-input")).toBe(input);
    expect(input.value).toBe("Agent A");
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(true);
    (root.querySelector(".tokens-back") as HTMLElement).click();
    const titles = Array.from(root.querySelectorAll(".card-open")).map((c) => c.textContent);
    expect(titles).toContain("Renamed meanwhile");
  });

  it("on the page too, a second side panel closes the first (P2-FIX-29)", async () => {
    const { root, openTokens } = mountBoard("owner");
    openTokens();
    expect((root.querySelector(".tokens-slot") as HTMLElement).hidden).toBe(false);

    roomMenu(root, "menu-labels");
    roomMenu(root, "menu-people");
    expect(Array.from(document.querySelectorAll(".side-panel")).map((p) => p.className)).toEqual(["side-panel members-panel"]);
    await Promise.resolve();
    expect(document.activeElement).toBe(document.querySelector(".members-panel .members-close"));
    // The page stays as it was under the panel.
    expect(root.querySelector(".tokens-page")).not.toBeNull();
  });

  it("a fatal error closes the page with the board", () => {
    const { root, openTokens, session } = mountBoard("edit");
    openTokens();
    session.notify({ kind: "fatal", code: "room_not_found" });
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect(root.querySelector(".problem-page")).not.toBeNull();
  });

  it("the board's cleanup closes the page too", () => {
    const { root, openTokens, cleanup } = mountBoard("edit");
    openTokens();
    const input = tokenNameInput(root);
    cleanup();
    expect(input.isConnected).toBe(false);
  });
});

// P3-FIX-03: the board has a button for the step after creating a room, the tokens page follows
// an address inside the room, and a new token is not lost by leaving the page.
describe("renderBoard: connecting an agent (P3-FIX-03)", () => {
  afterEach(() => {
    closeAllDialogs();
    closeMenu();
    closeAllPanels();
    document.body.replaceChildren();
    history.replaceState(null, "", "/");
  });

  function mountBoard(role: "owner" | "edit" | "view" = "edit", address: PageAddress = memoryAddress(), state = makeState()) {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(state, role);
    (session as unknown as { link: unknown }).link = {
      host: "http://localhost:8080",
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    const api = {
      listTokens: vi.fn(async () => []),
      createToken: vi.fn(async () => ({ tokenId: "tokenid0001" })),
      revokeToken: vi.fn(async () => {}),
    };
    const cleanup = renderBoard(root, session, { tokensApi: api as unknown as ApiClient, address });
    // The way to the page is "AI connections" in the Room menu; the board had a button of its own
    // for it in the filter row before the menu (P2-FIX-39).
    const connect = (): void => roomMenu(root, "menu-tokens");
    return { root, session, api, cleanup, connect, address };
  }

  // createToken makes a token on the open page and waits until it is on screen.
  async function createToken(root: HTMLElement): Promise<string> {
    tokenNameInput(root).value = "Agent A";
    (root.querySelector(".token-create") as HTMLElement).click();
    await waitUntil(() => root.querySelector(".token-once") !== null, "the shown-once panel");
    return (root.querySelector(".token-value") as HTMLInputElement).value;
  }

  const pageOpen = (root: HTMLElement): boolean => root.querySelector(".tokens-page") !== null;
  const dialogTitle = (): string | undefined => document.querySelector(".dialog h2")?.textContent ?? undefined;

  it("an owner and a member reach the page through “AI connections” in the Room menu; the filter row has no button of its own (P2-FIX-39)", () => {
    for (const role of ["owner", "edit"] as const) {
      const { root, connect, address } = mountBoard(role);
      expect(roomMenuLabels(root)).toContain("AI connections");
      // The filter row holds the filter bar alone.
      const slot = root.querySelector(".filter-slot") as HTMLElement;
      expect(Array.from(slot.children).map((c) => c.className.split(" ")[0])).toEqual(["filter-bar"]);
      expect(root.querySelector(".connect-agent")).toBeNull();
      connect();
      expect(address.current()).toBe("tokens");
      expect(pageOpen(root)).toBe(true);
      closeAllPanels();
      document.body.replaceChildren();
    }
  });

  it.each([["menu-move", "Move to a fresh room?"], ["menu-burn", "Burn this room?"]])("%s warns about a new token on the page: it is shown only once (P4-04)", async (item, title) => {
    const { root, connect } = mountBoard("owner");
    connect();
    roomMenu(root, item);
    expect(dialogTitle()).toBe(title);
    expect(document.querySelector(".dialog .dialog-warning")).toBeNull();
    closeAllDialogs();
    await createToken(root);
    roomMenu(root, item);
    expect(dialogTitle()).toBe(title);
    expect(document.querySelector(".dialog .dialog-warning")?.textContent).toBe(
      "This page shows a new token, and only this once. If you need it for another room, cancel and copy it first.",
    );
  });

  it("a view link has no such item", () => {
    const { root } = mountBoard("view");
    expect(roomMenuLabels(root)).not.toContain("AI connections");
    expect(root.querySelector(".connect-agent")).toBeNull();
  });

  it("an empty board has the item too", () => {
    const state = makeState();
    state.columns = [];
    state.cards = {};
    const { root, connect } = mountBoard("owner", memoryAddress(), state);
    expect(root.querySelectorAll(".column").length).toBe(0);
    expect(roomMenuLabels(root)).toContain("AI connections");
    connect();
    expect(pageOpen(root)).toBe(true);
  });

  it("“AI connections” opens the API tokens page through the address, and Back to board returns the focus to the Room button", () => {
    const { root, connect, address, api } = mountBoard("owner");
    const room = root.querySelector(".room-menu-button") as HTMLButtonElement;
    // jsdom has no layout: say that the button is on screen, as it is in a browser.
    room.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    connect();
    expect(address.current()).toBe("tokens");
    expect(root.querySelector(".tokens-page .tokens-title")?.textContent).toBe("Connect an AI app");
    expect((root.querySelector(".filter-slot") as HTMLElement).hidden).toBe(true); // the filter row belongs to the board
    expect(tokensItemCurrent(root)).toBe("page");
    expect(api.listTokens).toHaveBeenCalledTimes(1);
    (root.querySelector(".board-header .share-button") as HTMLElement).focus(); // the focus is somewhere else
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(address.current()).toBe("board");
    expect(pageOpen(root)).toBe(false);
    expect((root.querySelector(".filter-slot") as HTMLElement).hidden).toBe(false);
    expect(document.activeElement).toBe(room);
    expect(tokensItemCurrent(root)).toBeNull();
  });

  it("opened on a phone, the focus returns to the three-line button", () => {
    stubMediaQuery(true);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { root, address } = mountBoard("edit");
    const menu = root.querySelector(".header-menu-button") as HTMLButtonElement;
    expect(menu.hidden).toBe(false);
    menu.getClientRects = () => [new DOMRect(0, 0, 44, 44)] as unknown as DOMRectList;
    menu.focus();
    menu.click();
    (document.querySelector(".menu .menu-tokens") as HTMLElement).click();
    expect(address.current()).toBe("tokens");
    (root.querySelector(".board-header .share-button") as HTMLElement).focus();
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(document.activeElement).toBe(menu);
  });

  it("a page that was opened by its address gives the focus to the board when it closes", () => {
    const { root, address } = mountBoard("edit", memoryAddress("tokens"));
    expect(pageOpen(root)).toBe(true);
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(address.current()).toBe("board");
    expect(document.activeElement).toBe(root.querySelector("main.board"));
  });

  it("the page follows the address: the browser's steps open and close it", () => {
    const { root, address } = mountBoard("edit");
    address.show("tokens"); // Forward
    expect(pageOpen(root)).toBe(true);
    const page = root.querySelector(".tokens-page");
    address.show("tokens"); // the same address again keeps the page
    expect(root.querySelector(".tokens-page")).toBe(page);
    address.show("board"); // Back
    expect(pageOpen(root)).toBe(false);
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(false);
    address.show("board"); // nothing to close
    expect(pageOpen(root)).toBe(false);
  });

  it("an address that names the tokens page opens it with the board (a reload on the page)", () => {
    const { root, api } = mountBoard("owner", memoryAddress("tokens"));
    expect(pageOpen(root)).toBe(true);
    expect((root.querySelector(".board") as HTMLElement).hidden).toBe(true);
    expect(api.listTokens).toHaveBeenCalledTimes(1);
  });

  it("a view link never shows the page: its address goes back to the board", () => {
    const first = mountBoard("view", memoryAddress("tokens"));
    expect(pageOpen(first.root)).toBe(false);
    expect(first.address.current()).toBe("board");
    expect(first.api.listTokens).not.toHaveBeenCalled();
    first.address.show("tokens");
    expect(pageOpen(first.root)).toBe(false);
    expect(first.address.current()).toBe("board");
  });

  it("Escape on the page is Back to board", () => {
    const { root, connect, address } = mountBoard("edit");
    connect();
    tokenNameInput(root).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(address.current()).toBe("board");
    expect(pageOpen(root)).toBe(false);
  });

  it("the browser's Back with a new token on screen keeps the page, puts its address back and asks", async () => {
    const { root, connect, address } = mountBoard("owner");
    connect();
    const token = await createToken(root);
    address.show("board"); // the browser went back
    expect(address.current()).toBe("tokens");
    expect(pageOpen(root)).toBe(true);
    expect((root.querySelector(".token-value") as HTMLInputElement).value).toBe(token);
    await waitUntil(() => dialogTitle() !== undefined, "the question");
    expect(dialogTitle()).toBe("Did you copy the token?");
    expect(document.querySelector(".dialog-body p")?.textContent).toBe("It is not shown again.");

    (document.querySelector(".dialog-cancel") as HTMLElement).click(); // Go back to the token
    await waitUntil(() => document.querySelector(".dialog") === null, "the question closed");
    expect(pageOpen(root)).toBe(true);
    expect(address.current()).toBe("tokens");
    expect((root.querySelector(".token-value") as HTMLInputElement).value).toBe(token);

    address.show("board"); // Back once more
    await waitUntil(() => dialogTitle() !== undefined, "the second question");
    expect(document.querySelectorAll(".dialog").length).toBe(1);
    (document.querySelector(".dialog-confirm") as HTMLElement).click(); // Leave
    await waitUntil(() => !pageOpen(root), "the page closed");
    expect(address.current()).toBe("board");
    expect(document.body.textContent).not.toContain(token);
  });

  it("Back to board with a new token asks too, and Leave shows the board", async () => {
    const { root, connect, address } = mountBoard("edit");
    connect();
    await createToken(root);
    (root.querySelector(".tokens-back") as HTMLElement).click();
    await waitUntil(() => dialogTitle() !== undefined, "the question");
    expect(address.current()).toBe("tokens"); // nothing moved yet
    expect(Array.from(document.querySelectorAll(".dialog-actions button")).map((b) => b.textContent)).toEqual([
      "Go back to the token",
      "Leave",
    ]);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => !pageOpen(root), "the page closed");
    expect(address.current()).toBe("board");
  });

  it("Rooms with a new token asks first; without one it leaves at once", async () => {
    // A room that this browser keeps: nothing else to ask about.
    void saveRoom({
      roomId: TEST_ROOM, host: "http://localhost:8080", role: "owner", name: "Uni project", memberId: "BBBBBBBBBBB", memberName: "Ana", joined: true,
      link: formatLink({ host: "http://localhost:8080", roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) }),
      ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
    });
    onTestFinished(() => localStorage.clear());
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    const { root, connect } = mountBoard("owner");
    connect();
    await createToken(root);
    (root.querySelector(".all-rooms-button") as HTMLElement).click();
    await waitUntil(() => dialogTitle() !== undefined, "the question");
    expect(dialogTitle()).toBe("Did you copy the token?");
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await waitUntil(() => document.querySelector(".dialog") === null, "the question closed");
    expect(location.pathname).toBe(`/r/${TEST_ROOM}`);
    expect(pageOpen(root)).toBe(true);

    (root.querySelector(".all-rooms-button") as HTMLElement).click();
    await waitUntil(() => dialogTitle() !== undefined, "the second question");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => location.pathname === "/", "the start page's address");

    // A page without a new token: one press leaves.
    document.body.replaceChildren();
    history.replaceState(null, "", `/r/${TEST_ROOM}`);
    const plain = mountBoard("owner");
    plain.connect();
    (plain.root.querySelector(".all-rooms-button") as HTMLElement).click();
    expect(location.pathname).toBe("/");
    expect(document.querySelector(".dialog")).toBeNull();
  });

  it("closing or reloading the tab is held back while a new token is on screen, and only then", async () => {
    const { root, connect, cleanup } = mountBoard("edit");
    const prevented = (): boolean => {
      const ev = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    connect();
    expect(prevented()).toBe(false); // the page alone holds nothing
    await createToken(root);
    expect(prevented()).toBe(true);
    (root.querySelector(".token-done") as HTMLElement).click();
    expect(prevented()).toBe(false);
    await createToken(root);
    expect(prevented()).toBe(true);
    cleanup();
    expect(prevented()).toBe(false); // the board's listener is gone
  });

  it("after the cleanup the board no longer follows the address", () => {
    const { root, cleanup, address } = mountBoard("edit");
    cleanup();
    address.show("tokens");
    expect(pageOpen(root)).toBe(false);
  });
});

// P2-FIX-39: the phone's bar — the column tabs are its second row and carry the menu of the column
// in view; Filters and Sort are in the menu sheet.
describe("renderBoard: the phone bar (P2-FIX-39)", () => {
  afterEach(() => {
    closeAllDialogs();
    closeMenu();
    closeAllPanels();
    document.body.replaceChildren();
    sessionStorage.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  function mountPhone(role: "owner" | "edit" | "view" = "edit", state = makeState(), phone = true) {
    stubMediaQuery(phone);
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(state, role);
    (session as unknown as { link: unknown }).link = {
      host: "http://localhost:8080",
      roomId: TEST_ROOM,
      key: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
    };
    const api = { listTokens: vi.fn(async () => []), createToken: vi.fn(), revokeToken: vi.fn() };
    const address = memoryAddress();
    const cleanup = renderBoard(root, session, { tokensApi: api as unknown as ApiClient, address });
    const slot = root.querySelector(".board-header > .header-tabs") as HTMLElement;
    const menu = root.querySelector(".header-menu-button") as HTMLButtonElement;
    return { root, session, cleanup, slot, menu, address };
  }

  const menuLabels = (): string[] =>
    Array.from(document.querySelectorAll(".menu .menu-item .menu-label")).map((el) => el.textContent ?? "");
  const meta = (item: string): string | null => document.querySelector(`.menu .${item} .menu-meta`)?.textContent ?? null;

  it("the column tabs are the second row of the header's bar; the first column is the one in view", () => {
    const { root, slot } = mountPhone();
    expect(slot.querySelector("nav.column-tabs")).not.toBeNull();
    expect(Array.from(slot.querySelectorAll(".column-tab")).map((b) => b.textContent)).toEqual(["To do (2)", "Done (0)"]);
    // One switcher on the page, and it is in the bar: the board has no row of its own for it.
    expect(root.querySelectorAll(".column-tabs")).toHaveLength(1);
    expect(root.querySelector(".column-tabs-slot")).toBeNull();
    expect(slot.querySelector('[aria-current="true"]')?.textContent).toBe("To do (2)");
  });

  it("on the desktop layout the row stays empty", () => {
    const { slot, root } = mountPhone("edit", makeState(), false);
    expect(slot.childElementCount).toBe(0);
    expect(root.querySelector(".column-tabs-menu")).toBeNull();
  });

  it("the button at the end of the tab row opens the menu of the column in view", () => {
    const { root, slot } = mountPhone();
    const button = slot.querySelector(".column-tabs-menu") as HTMLButtonElement;
    expect(slot.lastElementChild).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Column actions for To do");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.type).toBe("button");

    // It holds what the column header's own menu holds, which a phone does not show.
    (root.querySelector('[data-column-id="colA"] .column-menu') as HTMLElement).click();
    const own = menuLabels();
    closeMenu();
    expect(own[0]).toBe("Rename");
    expect(own).toContain("Delete");
    button.click();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(menuLabels()).toEqual(own);

    // Rename: the column shows its name field (the stylesheet brings the header back for it).
    (document.querySelector(".menu .menu-item") as HTMLElement).click();
    const field = root.querySelector('[data-column-id="colA"] .column-rename') as HTMLInputElement;
    expect(field.value).toBe("To do");
    // The board was drawn again: the button is a new node with the same name.
    const again = root.querySelector(".column-tabs-menu") as HTMLButtonElement;
    expect(again.getAttribute("aria-label")).toBe("Column actions for To do");
  });

  it("a view link has the tabs and no column menu; a board without columns has no menu either", () => {
    const view = mountPhone("view");
    expect(view.slot.querySelectorAll(".column-tab")).toHaveLength(2);
    expect(view.slot.querySelector(".column-tabs-menu")).toBeNull();
    view.cleanup();
    document.body.replaceChildren();

    const state = makeState();
    state.columns = [];
    state.cards = {};
    const empty = mountPhone("edit", state);
    expect(empty.slot.querySelectorAll(".column-tab")).toHaveLength(0);
    expect(empty.slot.querySelector(".column-tabs-menu")).toBeNull();
  });

  it("offline disables the column menu like every edit control, also across a redraw", () => {
    const { root, session } = mountPhone();
    const button = (): HTMLButtonElement => root.querySelector(".column-tabs-menu") as HTMLButtonElement;
    expect(button().disabled).toBe(false);
    (session as unknown as { status: string }).status = "offline";
    session.notify({ kind: "status", status: "offline" });
    expect(button().disabled).toBe(true);
    session.notify({ kind: "state" }); // the tab row is built again
    expect(button().disabled).toBe(true);
    (session as unknown as { status: string }).status = "online";
    session.notify({ kind: "status", status: "online" });
    expect(button().disabled).toBe(false);
  });

  it("Filters in the menu sheet opens the filter sheet; its last button gives the focus back to the three-line button", () => {
    const { root, menu } = mountPhone();
    // The bar has no Filters button of its own any more.
    expect(root.querySelector(".filter-toggle")).toBeNull();
    menu.click();
    expect(document.querySelector(".menu")?.classList.contains("menu-sheet")).toBe(true);
    expect(meta("menu-filters")).toBe("None");
    (document.querySelector(".menu .menu-filters") as HTMLElement).click();
    const sheet = document.querySelector(".filter-sheet") as HTMLElement;
    expect(document.activeElement).toBe(sheet.querySelector(".filter-sheet-close"));

    // One filter on: Blocked.
    (Array.from(sheet.querySelectorAll<HTMLButtonElement>(".filter-chip")).find((b) => b.textContent === "Blocked") as HTMLButtonElement).click();
    const done = sheet.querySelector(".filter-sheet-done") as HTMLElement;
    expect(done.textContent).toBe("Show 0 cards");
    done.click();
    expect(document.querySelector(".filter-sheet")).toBeNull();
    expect(document.activeElement).toBe(menu);

    // The menu says that a filter is on.
    menu.click();
    expect(meta("menu-filters")).toBe("1 on");
  });

  it("Sort in the menu sheet sets the order the select of the desktop layout sets", () => {
    const { root, menu } = mountPhone();
    const select = root.querySelector(".filter-sort-select") as HTMLSelectElement;
    expect(select.value).toBe("manual");
    menu.click();
    expect(meta("menu-sort")).toBe("Manual order");
    (document.querySelector(".menu .menu-sort") as HTMLElement).click();
    expect(document.querySelector(".menu")?.getAttribute("aria-label")).toBe("Sort cards");
    (Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item")).find((b) => b.textContent === "Priority") as HTMLElement).click();
    expect(select.value).toBe("priority");
    // The order is kept for this room like a change of the select is.
    expect(sessionStorage.length).toBeGreaterThan(0);
    menu.click();
    expect(meta("menu-sort")).toBe("Priority");
  });

  it("the browser's Forward to the API tokens page closes the filter sheet for good (P2-FIX-53)", () => {
    const { root, menu, address } = mountPhone("owner");
    menu.click();
    (document.querySelector(".menu .menu-filters") as HTMLElement).click();
    expect(document.querySelector(".filter-sheet")).not.toBeNull();
    address.show("tokens");
    expect(document.querySelector(".filter-sheet")).toBeNull();
    expect(root.hasAttribute("inert")).toBe(false);
    address.show("board");
    expect(document.querySelector(".filter-sheet")).toBeNull();
  });

  it("while the API tokens page is open the arrow in the bar leads to the board, not out of the room (P2-FIX-53)", () => {
    const { root, address } = mountPhone("owner");
    const arrow = root.querySelector(".all-rooms-button") as HTMLButtonElement;
    expect(arrow.textContent).toBe("Rooms");
    address.show("tokens");
    expect(arrow.textContent).toBe("Back to board");
    const before = location.pathname;
    arrow.click();
    expect(address.current()).toBe("board");
    expect(root.querySelector(".tokens-page")).toBeNull();
    expect(arrow.textContent).toBe("Rooms");
    expect(location.pathname).toBe(before);
  });

  it("after a layout change the focus goes to the menu button in view: a side panel, the Room menu, the filter sheet, a column's menu (P2-FIX-53)", () => {
    // This layout tells its listeners when it changes, as a browser does.
    let phone = true;
    const listeners = new Set<(ev: { matches: boolean }) => void>();
    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return phone;
      },
      addEventListener: (_: string, cb: (ev: { matches: boolean }) => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: (ev: { matches: boolean }) => void) => listeners.delete(cb),
    }));
    const session = makeFakeSession(makeState(), "edit");
    const page = document.createElement("div");
    document.body.append(page);
    const cleanup = renderBoard(page, session);
    const phoneButton = page.querySelector(".header-menu-button") as HTMLElement;
    const roomButton = page.querySelector(".room-menu-button") as HTMLElement;
    const flip = (to: boolean): void => {
      phone = to;
      for (const cb of Array.from(listeners)) cb({ matches: to });
    };

    phoneButton.click();
    (document.querySelector(".menu .menu-labels") as HTMLElement).click();
    flip(false);
    (document.querySelector(".labels-close") as HTMLElement).click();
    expect(document.activeElement).toBe(roomButton);

    roomButton.click();
    expect(document.querySelector(".room-menu")).not.toBeNull();
    flip(true);
    expect(document.querySelector(".room-menu")).toBeNull();
    expect(document.activeElement).toBe(phoneButton);

    phoneButton.click();
    (document.querySelector(".menu .menu-filters") as HTMLElement).click();
    expect(document.querySelector(".filter-sheet")).not.toBeNull();
    flip(false);
    expect(document.querySelector(".filter-sheet")).toBeNull();
    expect(document.activeElement).toBe(roomButton);

    // The menu of a column: its button is another one in the other layout.
    flip(true);
    (page.querySelector(".column-tabs-menu") as HTMLElement).click();
    expect(document.querySelector(".menu")).not.toBeNull();
    flip(false);
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.activeElement).toBe(roomButton);
    cleanup();
    expect(listeners.size).toBe(0);
  });

  it("the API tokens page hides the tab row with the board, and Back to board shows it again", () => {
    const { root, menu, slot } = mountPhone("owner");
    expect(slot.hidden).toBe(false);
    menu.click();
    (document.querySelector(".menu .menu-tokens") as HTMLElement).click();
    expect(root.querySelector(".tokens-page")).not.toBeNull();
    expect(slot.hidden).toBe(true);
    // The bar itself stays, with the way back to the menu.
    expect((root.querySelector(".board-header") as HTMLElement).hidden).toBe(false);
    (root.querySelector(".tokens-back") as HTMLElement).click();
    expect(slot.hidden).toBe(false);
    expect(slot.querySelectorAll(".column-tab")).toHaveLength(2);
  });

  it("“Not now” in the menu sheet ends the reminder: the dot leaves the button, the item stays (OQ-34)", () => {
    const { menu } = mountPhone("owner");
    const dot = menu.querySelector(".header-menu-dot") as HTMLElement;
    expect(dot.hidden).toBe(false);
    expect(menu.getAttribute("aria-label")).toBe("Menu. Owner key not saved.");
    menu.click();
    (document.querySelector(".menu .menu-owner-key-dismiss") as HTMLElement).click();
    expect(dot.hidden).toBe(true);
    expect(menu.getAttribute("aria-label")).toBe("Menu");
    menu.click();
    expect(menuLabels()).toContain("Save owner key");
    expect(meta("menu-owner-key")).toBe("Not saved");
    expect(document.querySelector(".menu .menu-owner-key-dismiss")).toBeNull();
  });
});

describe("the board waits for an input method", () => {
  it("a remote change during a conversion leaves the field of the new card alone and is drawn after it", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    try {
      (root.querySelector(".add-card") as HTMLElement).click();
      const field = root.querySelector(".add-card-input") as HTMLTextAreaElement;
      field.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      session.state.cards.card1!.title = "Renamed by Bo";
      session.notify();
      expect(root.querySelector(".add-card-input")).toBe(field);
      field.dispatchEvent(new Event("compositionend", { bubbles: true }));
      vi.advanceTimersByTime(1);
      expect(root.querySelector(".card-title")?.textContent).toBe("Renamed by Bo");
    } finally {
      cleanup();
      root.remove();
      vi.useRealTimers();
    }
  });
});

describe("the message of a refused change", () => {
  it("stays through changes by others and through older changes of this tab; the next saved change takes it away", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    const bar = (): string | null | undefined => root.querySelector(".msg-bar")?.firstChild?.textContent;
    const pending = (n: number, rollback?: boolean): void => {
      session.setPending(n);
      session.notify({ kind: "state", rollback });
    };
    pending(1);
    pending(2);
    pending(1, true); // the first of two changes is refused
    session.notify({ kind: "rejected", message: "This room is full (50 MB)." });
    session.notify({ kind: "state" }); // someone else's change
    expect(bar()).toBe("This room is full (50 MB).");
    pending(0); // the second change was made before the refusal
    session.notify({ kind: "state" });
    expect(bar()).toBe("This room is full (50 MB).");

    pending(1);
    expect(bar()).toBe("This room is full (50 MB).");
    pending(0); // a later change is saved
    expect(bar()).toBeUndefined();
    cleanup();
  });

  // "Discard" in a card and "Cancel" in a form of the board change nothing in the room.
  it("goes when the text that came back was discarded and the card closes, however it was opened", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    for (const opener of [".msg-open-card", '.card-open[data-card-id="card1"]']) {
      session.notify({ kind: "rejected", message: "Full.", change: { type: "card.updated", data: { cardId: "card1", description: "typed" } } });
      root.querySelector<HTMLElement>(opener)?.click();
      document.querySelector<HTMLElement>(".card-panel-close")?.click();
      expect(root.querySelector(".msg-bar")?.textContent).toContain("Your text is back in its field."); // it still is
      root.querySelector<HTMLElement>(opener)?.click();
      document.querySelector<HTMLElement>(".card-panel .draft-discard")?.click();
      document.querySelector<HTMLElement>(".card-panel-close")?.click();
      expect(root.querySelector(".msg-bar")).toBeNull();
    }
    cleanup();
    root.remove();
  });

  it.each([
    ["the new card", { type: "card.created", data: { cardId: "n", columnId: "colA", title: "typed", after: null } }, ".add-card-cancel"],
    ["the new column", { type: "column.created", data: { columnId: "n", title: "typed", after: null } }, ".add-column-cancel"],
  ])("goes when %s is cancelled", (_name, change, cancel) => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    session.notify({ kind: "rejected", message: "Full.", change });
    session.notify();
    expect(root.querySelector(".msg-bar")?.textContent).toContain("Your text is back in its field.");
    root.querySelector<HTMLElement>(cancel)?.click();
    expect(root.querySelector(".msg-bar")).toBeNull();
    cleanup();
  });

  // The person typed a card into a column that waits; the server refuses the column.
  it.each([
    ["is cancelled", (root: HTMLElement) => root.querySelector<HTMLElement>(".add-column-cancel")?.click()],
    ["is emptied by hand", (root: HTMLElement, redraw: () => void) => {
      const input = root.querySelector<HTMLInputElement>(".add-column-input")!;
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      redraw();
    }],
  ])("no longer says that the text is in its field when that %s and another text is listed", (_how, discard) => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    const waiting = { columnId: "colN", title: "Later", done: false, limit: null, cards: [] };
    session.state.columns.push(waiting);
    session.notify();
    root.querySelector<HTMLElement>('[data-column-id="colN"] .add-card')?.click();
    const field = root.querySelector<HTMLTextAreaElement>(".add-card-input")!;
    field.value = "typed card";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    session.state.columns.pop();
    session.notify({ kind: "state", rollback: true });
    session.notify({ kind: "rejected", message: "Full.", change: { type: "column.created", data: { columnId: "colN", title: "Later", after: null } } });
    const text = (): string | null | undefined => root.querySelector(".msg-bar-text")?.textContent;
    expect(text()).toBe("Full. Your text is back in its field.");
    expect(root.querySelector<HTMLInputElement>(".add-column-input")?.value).toBe("Later");
    discard(root, () => session.notify());
    expect(text()).toBe("Full. Your text is above the columns, ready to copy.");
    expect(root.querySelector<HTMLTextAreaElement>(".unsaved-text-value")?.value).toBe("typed card");
    cleanup();
    root.remove();
  });

  it("a refused next change leaves the newer message", () => {
    const root = document.createElement("div");
    const session = makeFakeSession(makeState());
    const cleanup = renderBoard(root, session);
    session.notify({ kind: "rejected", message: "First." });
    session.setPending(1);
    session.notify({ kind: "state" });
    session.setPending(0);
    session.notify({ kind: "state", rollback: true });
    expect(root.querySelector(".msg-bar")?.textContent).toContain("First.");
    session.notify({ kind: "rejected", message: "Second." });
    session.notify({ kind: "state" });
    expect(root.querySelector(".msg-bar")?.textContent).toContain("Second.");
    cleanup();
  });
});
