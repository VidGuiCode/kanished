import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCard, makeFakeSession, makeState } from "../testutil/fakes";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { columnChoices, moveToColumn } from "./quick-move";

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup() {
  const state = makeState();
  const [from, to] = state.columns as [(typeof state.columns)[0], (typeof state.columns)[0]];
  state.cards.card1 = makeCard({ title: "Moving", columnId: from.columnId });
  state.cards.card2 = makeCard({ title: "Resident", columnId: to.columnId });
  from.cards = ["card1"];
  to.cards = ["card2"];
  return { state, session: makeFakeSession(state, "edit"), from, to };
}

const toast = (): string => document.querySelector(".toast")?.textContent ?? "";

describe("moving a card in one step (P2-FIX-50)", () => {
  afterEach(() => {
    closeAllDialogs();
    closeToast();
    document.body.replaceChildren();
  });

  it("lists the columns with the card's own one ticked", () => {
    const { session, state } = setup();
    expect(columnChoices(session, "card1").map((c) => [c.label, c.checked, c.radio])).toEqual(
      state.columns.map((c, i) => [c.title, i === 0, true]),
    );
  });

  it("puts the card at the end and says so; its own column sends nothing", async () => {
    const { session, from, to } = setup();
    await moveToColumn(session, "card1", from.columnId);
    expect(session.send).not.toHaveBeenCalled();
    await moveToColumn(session, "card1", to.columnId);
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "card1", columnId: to.columnId, after: "card2" });
    expect(toast()).toContain(`Moved to ${to.title}`);
  });

  it("an empty column takes the card at its top", async () => {
    const { session, to } = setup();
    to.cards = [];
    await moveToColumn(session, "card1", to.columnId);
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "card1", columnId: to.columnId, after: null });
  });

  it("a full column asks first; Cancel moves nothing", async () => {
    const { session, to } = setup();
    to.limit = 1;
    const done = moveToColumn(session, "card1", to.columnId);
    await flush();
    expect(document.querySelector(".dialog")?.textContent).toContain("Column is full");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await done;
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a column that is deleted while the question is open is named in a message", async () => {
    const { session, state, to } = setup();
    to.limit = 1;
    const done = moveToColumn(session, "card1", to.columnId);
    await flush();
    state.columns = state.columns.filter((c) => c !== to);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await done;
    expect(session.send).not.toHaveBeenCalled();
    expect(toast()).toContain("That column was deleted.");
  });

  it("a choice whose column got another name meanwhile moves nothing and says so", () => {
    const { session, to } = setup();
    const old = to.title;
    const choice = columnChoices(session, "card1").find((c) => c.label === old);
    session.state.columns = session.state.columns.map((c) => (c === to ? { ...c, title: "Quarantine" } : c));
    choice?.onSelect();
    expect(session.send).not.toHaveBeenCalled();
    expect(toast()).toContain(`“${old}” is now “Quarantine”. The card was not moved.`);
  });

  it("a column that gets another name while the question is open takes no card", async () => {
    const { session, to } = setup();
    const old = to.title;
    to.limit = 1;
    const done = moveToColumn(session, "card1", to.columnId);
    await flush();
    session.state.columns = session.state.columns.map((c) => (c === to ? { ...c, title: "Quarantine" } : c));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await done;
    expect(session.send).not.toHaveBeenCalled();
    expect(toast()).toContain(`“${old}” is now “Quarantine”. The card was not moved.`);
  });

  it("a refused move says why", async () => {
    const { session, to } = setup();
    session.send = vi.fn(async () => ({ ok: false, code: "offline", message: "You are offline." })) as unknown as typeof session.send;
    await moveToColumn(session, "card1", to.columnId);
    expect(toast()).toContain("You are offline.");
  });
});
