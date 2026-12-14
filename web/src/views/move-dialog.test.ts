// The "Move to…" dialog (P2-16): options, rebuild on column change, after values, the unchanged
// case, the full-column confirm and the focus return.
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMoveDialog } from "./move-dialog";
import { makeCard, makeFakeSession, makeState } from "../testutil/fakes";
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
    expect(optionTexts(pos)).toEqual(["Top", "After “First”", "Bottom"]);
    expect(optionTexts(pos).some((t) => t.includes("Second"))).toBe(false); // the moving card is excluded
    expect(pos.value).toBe("1"); // preselected: its current place, after First
  });

  it("changing the column rebuilds the positions for that column", () => {
    const session = sessionWith();
    open(session, "card2");
    const { col, pos } = selects();
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    expect(optionTexts(pos)).toEqual(["Top", "Bottom"]); // empty column: Top is Bottom
    expect(pos.value).toBe("0");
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
    pos.value = "0"; // Top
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
    pos.value = "2"; // Bottom
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    expect(session.send.mock.calls[0]![1]).toEqual({ cardId: "card2", columnId: "colB", after: "card4" });

    open(session, "card2");
    ({ col, pos } = selects());
    col.value = "colB";
    col.dispatchEvent(new Event("change"));
    pos.value = "1"; // After “Third”
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(2));
    expect(session.send.mock.calls[1]![1]).toEqual({ cardId: "card2", columnId: "colB", after: "card3" });
  });

  it("a long card title is cut in its position option (P2-FIX-33)", () => {
    const session = sessionWith();
    const long = "A".repeat(61);
    session.state.cards["card1"]!.title = long;
    session.state.cards["card3"] = makeCard({ title: "B".repeat(60), columnId: "colA" });
    session.state.columns[0]!.cards = ["card1", "card2", "card3"];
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
