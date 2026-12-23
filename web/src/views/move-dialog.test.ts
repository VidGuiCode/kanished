// The "Move to…" dialog (P2-16): options, rebuild on column change, after values, the unchanged
// case, the full-column confirm and the focus return.
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMoveDialog } from "./move-dialog";
import { closeToast } from "../ui/toast";
import { makeCard, makeFakeSession, makeState, stubMediaQuery } from "../testutil/fakes";
import type { RoomSession } from "../room/session";
import type { BoardState } from "../model/types";

type FakeSession = RoomSession & { send: ReturnType<typeof vi.fn> };

// colA has First (card1) and Second (card2); colB is empty (or has Bo with limit 1).
function sessionWith(state: BoardState = movedState()): FakeSession {
  return makeFakeSession(state, "edit") as FakeSession;
}

function movedState(): BoardState {
  const s = makeState();
  s.cards = {
    card1: makeCard({ title: "First", columnId: "colA" }),
    card2: makeCard({ title: "Second", columnId: "colA" }),
  };
  s.columns[0]!.cards = ["card1", "card2"];
  s.columns[1]!.cards = [];
  return s;
}

function open(session: FakeSession, cardId: string): { opener: HTMLButtonElement; p: Promise<void> } {
  const opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.append(opener);
  opener.focus();
  const p = openMoveDialog(session, cardId);
  return { opener, p };
}

const selects = (): { col: HTMLSelectElement; pos: HTMLSelectElement } => {
  const all = Array.from(document.querySelectorAll(".dialog select")) as HTMLSelectElement[];
  return { col: all[0]!, pos: all[1]! };
};

const optionTexts = (sel: HTMLSelectElement): string[] =>
  Array.from(sel.querySelectorAll("option")).map((o) => o.textContent ?? "");

afterEach(() => {
  closeToast();
  // Close a dialog a failing test left open: openDialog keeps a module-level open count.
  const backdrop = document.querySelector(".dialog-backdrop");
  backdrop?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openMoveDialog", () => {
  it("lists the columns, and the positions of the current column exclude the moving card", () => {
    const session = sessionWith();
    open(session, "card2");
    const { col, pos } = selects();
    expect(Array.from(col.querySelectorAll("option")).map((o) => o.textContent)).toEqual(["To do", "Done"]);
    expect(col.value).toBe("colA");
    // The place after the last card has one name, "Bottom" (P2-FIX-52).
    expect(optionTexts(pos)).toEqual(["Top", "Bottom"]);
    expect(optionTexts(pos).some((t) => t.includes("Second"))).toBe(false); // the moving card is excluded
    expect(pos.value).toBe("bottom"); // preselected: its current place, after First
  });

  it("lists every position once and preselects the current one", () => {
    const session = sessionWith();
    session.state.cards["card3"] = makeCard({ title: "Third", columnId: "colA" });
    session.state.columns[0]!.cards = ["card1", "card2", "card3"];
    open(session, "card2");
    const { pos } = selects();
    expect(optionTexts(pos)).toEqual(["Top", "After “First”", "Bottom"]);
    expect(pos.value).toBe("card1");
  });

  it("changing the column rebuilds the positions for that column", () => {
    const session = sessionWith();
    open(session, "card2");
    const { col, pos } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    expect(optionTexts(pos)).toEqual(["Top"]); // empty column: Top is Bottom
    expect(pos.value).toBe("top");
  });

  it("Move sends card.moved with the right after for Top, After X and Bottom", async () => {
    const session = sessionWith();
    session.state.columns[1]!.cards = ["card3"];
    session.state.cards["card3"] = makeCard({ title: "Third", columnId: "colB" });

    // Top into colB → after null.
    open(session, "card2");
    const { col, pos } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    pos.value = "top";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
    expect(session.send.mock.calls[0]![0]).toBe("card.moved");
    expect(session.send.mock.calls[0]![1]).toEqual({ cardId: "card2", columnId: "colB", after: null });
  });

  it("After X and Bottom name the card before the position", async () => {
    const session = sessionWith();
    session.state.columns[1]!.cards = ["card3", "card4"];
    session.state.cards["card3"] = makeCard({ title: "Third", columnId: "colB" });
    session.state.cards["card4"] = makeCard({ title: "Fourth", columnId: "colB" });

    open(session, "card2");
    let { col, pos } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    pos.value = "bottom";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    expect(session.send.mock.calls[0]![1]).toEqual({ cardId: "card2", columnId: "colB", after: "card4" });

    open(session, "card2");
    ({ col, pos } = selects());
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    pos.value = "card3"; // After “Third”
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(2));
    expect(session.send.mock.calls[1]![1]).toEqual({ cardId: "card2", columnId: "colB", after: "card3" });
  });

  it("a long card title is cut in its position option (P2-FIX-33)", () => {
    const session = sessionWith();
    const long = "A".repeat(61);
    session.state.cards["card1"]!.title = long;
    session.state.cards["card3"] = makeCard({ title: "B".repeat(60), columnId: "colA" });
    session.state.cards["card4"] = makeCard({ title: "Last", columnId: "colA" });
    session.state.columns[0]!.cards = ["card1", "card2", "card3", "card4"];
    open(session, "card2");
    const { pos } = selects();
    // 60 characters are shown whole; a longer title is cut at 60 with an ellipsis.
    expect(optionTexts(pos)).toEqual(["Top", `After “${"A".repeat(60)}…”`, `After “${"B".repeat(60)}”`, "Bottom"]);
  });

  it("the same position sends nothing; the dialog closes and the focus returns to the opener", async () => {
    const session = sessionWith();
    const { opener, p } = open(session, "card2"); // unchanged: colA after First
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await p;
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("a full target column asks first; a refused confirm sends nothing", async () => {
    const session = sessionWith();
    session.state.columns[1]!.limit = 1;
    session.state.columns[1]!.cards = ["card3"];
    session.state.cards["card3"] = makeCard({ title: "Third", columnId: "colB" });

    open(session, "card2");
    const { col } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    (document.querySelector(".dialog-confirm") as HTMLElement).click(); // closes the move dialog
    await vi.waitFor(() => expect(document.querySelector(".dialog")).not.toBeNull()); // the confirm
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Column is full");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await vi.waitFor(() => expect(document.querySelector(".dialog")).toBeNull());
    expect(session.send).not.toHaveBeenCalled();
  });
});

// While the dialog is open the board belongs to everyone (P2-FIX-52).
describe("openMoveDialog while someone else changes the board", () => {
  const confirm = (): void => (document.querySelector(".dialog-confirm") as HTMLElement).click();
  const choose = (columnId: string, position: string): void => {
    const { col, pos } = selects();
    col.value = columnId;
    col.dispatchEvent(new Event("change"));
    pos.value = position;
  };

  // Mover in colA; First, Second and Third in colB.
  function sessionWithThree(): FakeSession {
    const s = makeState();
    s.cards = {
      mover: makeCard({ title: "Mover", columnId: "colA" }),
      first: makeCard({ title: "First", columnId: "colB" }),
      second: makeCard({ title: "Second", columnId: "colB" }),
      third: makeCard({ title: "Third", columnId: "colB" }),
    };
    s.columns[0]!.cards = ["mover"];
    s.columns[1]!.cards = ["first", "second", "third"];
    return sessionWith(s);
  }

  it("a column with another name now is not the one that was chosen: the dialog says so first (P2-FIX-50)", async () => {
    const session = sessionWithThree();
    const { p } = open(session, "mover");
    choose("colB", "second");
    session.state.columns[1]!.title = "Blue";
    confirm();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")?.textContent).toContain("“Done” is now “Blue”. Press Move to use it.");
    expect(selects().col.selectedOptions[0]?.textContent).toBe("Blue");
    expect(selects().pos.value).toBe("second"); // the position stays
    confirm();
    await p;
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "mover", columnId: "colB", after: "second" });
  });

  it("a rename or a deletion while the full-column question is open moves nothing (P2-FIX-50)", async () => {
    for (const gone of [false, true]) {
      const session = sessionWithThree();
      session.state.columns[1]!.limit = 1;
      const { p } = open(session, "mover");
      choose("colB", "bottom");
      confirm();
      await vi.waitFor(() => expect(document.querySelector(".dialog h2")?.textContent).toBe("Column is full"));
      if (gone) session.state.columns = session.state.columns.slice(0, 1);
      else session.state.columns[1]!.title = "Blue";
      confirm();
      await p;
      expect(session.send).not.toHaveBeenCalled();
      expect(document.querySelector(".toast")?.textContent).toContain(gone ? "That column was deleted." : "“Done” is now “Blue”. The card was not moved.");
    }
  });

  it("the card goes after the chosen card, wherever that card is now", async () => {
    const session = sessionWithThree();
    const { p } = open(session, "mover");
    choose("colB", "second");
    session.state.cards["first"]!.archived = true;
    session.state.columns[1]!.cards = ["second", "third"];
    confirm();
    await p;
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "mover", columnId: "colB", after: "second" });
  });

  it("says so when the chosen card has left the column, and asks for the position again", async () => {
    const session = sessionWithThree();
    const { p } = open(session, "mover");
    choose("colB", "second");
    session.state.columns[1]!.cards = ["first", "third"];
    confirm();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog .field-error")?.textContent).toBe(
      "“Second” is no longer in that column. Choose the position again.",
    );
    const { pos } = selects();
    expect(optionTexts(pos)).toEqual(["Top", "After “First”", "Bottom"]);
    expect(document.activeElement).toBe(pos);
    pos.value = "bottom";
    confirm();
    await p;
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "mover", columnId: "colB", after: "third" });
  });

  it("says so when the chosen column is gone", () => {
    const session = sessionWithThree();
    open(session, "mover");
    choose("colB", "top");
    session.state.columns.pop();
    confirm();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog .field-error")?.textContent).toBe("That column was deleted. Choose another one.");
    expect(optionTexts(selects().col)).toEqual(["To do"]);
  });

  it("a card that left the board meanwhile is not moved, and a toast says so", async () => {
    const session = sessionWithThree();
    const { p } = open(session, "mover");
    choose("colB", "top");
    session.state.columns[0]!.cards = [];
    confirm();
    await p;
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".toast-alert")?.textContent).toBe("This card is no longer on the board.");
  });

  it("a card that someone else moved out asks before it goes back into the full column", async () => {
    const session = sessionWithThree();
    session.state.columns[1]!.limit = 3;
    const { p } = open(session, "third");
    choose("colB", "bottom");
    // Third moves to colA and another card takes its place: colB is full again.
    session.state.cards["third"] = { ...session.state.cards["third"]!, columnId: "colA" };
    session.state.columns[0]!.cards = ["third"];
    session.state.cards["mover"]!.columnId = "colB";
    session.state.columns[1]!.cards = ["first", "second", "mover"];
    confirm();
    await vi.waitFor(() => expect(document.querySelector(".dialog h2")?.textContent).toBe("Column is full"));
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await p;
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe("the toast after a move (P2-FIX-52)", () => {
  const moveToDone = async (session: FakeSession): Promise<void> => {
    const { p } = open(session, "card2");
    const { col } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await p;
  };

  it("says “Moved to <column>”, without a button on the desktop layout", async () => {
    await moveToDone(sessionWith());
    expect(document.querySelector(".toast-text")?.textContent).toBe("Moved to Done");
    expect(document.querySelector(".toast-action")).toBeNull();
  });

  it("on a phone “Show” goes to the column through its tab; not while a card is open over the board", async () => {
    stubMediaQuery(true);
    const tab = document.createElement("button");
    tab.className = "column-tab";
    tab.dataset.columnId = "colB";
    const clicked = vi.fn();
    tab.addEventListener("click", clicked);
    document.body.append(tab);
    await moveToDone(sessionWith());
    const show = document.querySelector<HTMLElement>(".toast-action");
    expect(show?.textContent).toBe("Show");
    show?.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(tab);

    const panel = document.createElement("aside");
    panel.className = "card-panel";
    document.body.append(panel);
    await moveToDone(sessionWith());
    expect(document.querySelector(".toast-text")?.textContent).toBe("Moved to Done");
    expect(document.querySelector(".toast-action")).toBeNull();
  });

  it("a refused move says why", async () => {
    const session = sessionWith();
    session.send.mockResolvedValue({ ok: false, code: "offline", message: "You are offline." });
    await moveToDone(session);
    expect(document.querySelector(".toast-alert")?.textContent).toBe("You are offline.");
  });
});
