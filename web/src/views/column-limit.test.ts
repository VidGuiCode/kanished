import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmColumnLimit, promptColumnLimit } from "./column-limit";
import { makeFakeSession, makeState } from "../testutil/fakes";
import type { RoomSession } from "../room/session";

const COLUMN = "colA";

function stateWithLimit(limit: number | null, cards: number) {
  const state = makeState();
  state.columns[0]!.limit = limit;
  state.columns[0]!.cards = [];
  for (let i = 0; i < cards; i++) {
    const id = `card000000${i}`;
    state.columns[0]!.cards.push(id);
    state.cards[id] = { ...state.cards["card1"]!, title: `C${i}` };
  }
  return state;
}

function clickDialog(selector: ".dialog-confirm" | ".dialog-cancel"): void {
  const el = document.querySelector(selector);
  if (el === null) throw new Error(`no ${selector} dialog button`);
  (el as HTMLElement).click();
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("confirmColumnLimit", () => {
  it("no limit → true without a dialog", async () => {
    const spy = vi.spyOn(document, "querySelector");
    expect(await confirmColumnLimit(stateWithLimit(null, 5), COLUMN)).toBe(true);
    expect(spy).not.toHaveBeenCalledWith(".dialog-backdrop");
    spy.mockRestore();
  });

  it("below the limit → true without a dialog", async () => {
    expect(await confirmColumnLimit(stateWithLimit(5, 4), COLUMN)).toBe(true);
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
  });

  it("at the limit the dialog shows the numbers; confirm → true, cancel → false", async () => {
    const p = confirmColumnLimit(stateWithLimit(5, 5), COLUMN);
    const dialog = document.querySelector(".dialog-backdrop");
    expect(dialog?.textContent).toContain("“To do” already has 5 of 5 cards. Add this card anyway?");
    expect(document.querySelector(".dialog-confirm")?.textContent).toBe("Add anyway");
    clickDialog(".dialog-cancel");
    expect(await p).toBe(false);

    const p2 = confirmColumnLimit(stateWithLimit(3, 5), COLUMN); // over the limit too
    clickDialog(".dialog-confirm");
    expect(await p2).toBe(true);
  });

  it("a card already in the column does not count: a reorder at the limit never asks", async () => {
    const state = stateWithLimit(5, 5);
    const movingCardId = state.columns[0]!.cards[0]!;
    expect(await confirmColumnLimit(state, COLUMN, movingCardId)).toBe(true);
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
    // Also over the limit (it was lowered under the cards that are there), P2-FIX-52.
    expect(await confirmColumnLimit(stateWithLimit(1, 2), COLUMN, "card0000000")).toBe(true);
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
    // A different card moving in still asks.
    const p = confirmColumnLimit(state, COLUMN, "cardZZZZZZZZZ");
    // A move says "Move", not "Add" (P2-FIX-22).
    expect(document.querySelector(".dialog-backdrop")?.textContent).toContain(
      "“To do” already has 5 of 5 cards. Move this card anyway?",
    );
    expect(document.querySelector(".dialog-confirm")?.textContent).toBe("Move anyway");
    clickDialog(".dialog-cancel");
    expect(await p).toBe(false);
  });
});

describe("promptColumnLimit", () => {
  function sessionWithLimit(limit: number | null): RoomSession & { send: ReturnType<typeof vi.fn> } {
    const state = stateWithLimit(limit, 1);
    const session = makeFakeSession(state, "edit") as RoomSession & { send: ReturnType<typeof vi.fn> };
    return session;
  }

  // fillPrompt fills the open dialog's input and clicks confirm or cancel, then flushes.
  async function fillPrompt(value: string, confirm: boolean): Promise<void> {
    const input = document.querySelector(".dialog-input") as HTMLInputElement;
    input.value = value;
    clickDialog(confirm ? ".dialog-confirm" : ".dialog-cancel");
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it("sends the limit; empty sends null; cancel sends nothing", async () => {
    let session = sessionWithLimit(null);
    let p = promptColumnLimit(session, COLUMN);
    await fillPrompt("5", true);
    await p;
    expect(session.send).toHaveBeenCalledWith("column.updated", { columnId: COLUMN, limit: 5 });

    session = sessionWithLimit(5);
    p = promptColumnLimit(session, COLUMN);
    await fillPrompt("", true);
    await p;
    expect(session.send).toHaveBeenCalledWith("column.updated", { columnId: COLUMN, limit: null });

    session = sessionWithLimit(5);
    p = promptColumnLimit(session, COLUMN);
    await fillPrompt("7", false);
    await p;
    expect(session.send).not.toHaveBeenCalled();
  });

  it("invalid values show the message and keep the dialog open", async () => {
    for (const v of ["0", "1000", "2.5", "abc"]) {
      const session = sessionWithLimit(null);
      const p = promptColumnLimit(session, COLUMN);
      await fillPrompt(v, true);
      expect(session.send).not.toHaveBeenCalled();
      expect(document.querySelector(".dialog-error")?.textContent).toBe(
        "Enter a whole number from 1 to 999, or leave it empty.",
      );
      await fillPrompt("", false); // close the still-open dialog
      await p;
    }
  });

  // While the question is open, someone else changes the column (P2-FIX-58).
  it.each<[string, Partial<{ title: string; limit: number | null }> | null, string]>([
    ["renames it", { title: "Later" }, "“To do” is now “Later”. The limit was not changed."],
    ["deletes it", null, "That column was deleted."],
    ["gives it another limit", { limit: 3 }, "Someone else gave “To do” a limit of 3 meanwhile. Your limit was not saved."],
    ["takes its limit away", { limit: null }, "Someone else gave “To do” no limit meanwhile. Your limit was not saved."],
  ])("nothing is sent when someone else %s during the question", async (_what, change, says) => {
    const session = sessionWithLimit(5);
    const p = promptColumnLimit(session, COLUMN);
    session.state.columns = session.state.columns.flatMap((c) => (c.columnId !== COLUMN ? [c] : change === null ? [] : [{ ...c, ...change }]));
    await fillPrompt("7", true);
    await p;
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".toast-alert")?.textContent).toContain(says);
  });

  it("a limit that is refused says why (P2-FIX-58)", async () => {
    const session = sessionWithLimit(5);
    session.send.mockResolvedValueOnce({ ok: false, message: "The room is full." });
    const p = promptColumnLimit(session, COLUMN);
    await fillPrompt("7", true);
    await p;
    expect(document.querySelector(".toast-alert")?.textContent).toContain("The room is full.");
  });

  it("an unchanged limit sends nothing", async () => {
    const session = sessionWithLimit(5);
    const p = promptColumnLimit(session, COLUMN);
    await fillPrompt("5", true);
    await p;
    expect(session.send).not.toHaveBeenCalled();
  });
});
