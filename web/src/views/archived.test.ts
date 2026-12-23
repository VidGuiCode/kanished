import { afterEach, describe, expect, it, vi } from "vitest";
import { renderArchivedPanel } from "./archived";
import { makeCard, makeFakeSession, makeState } from "../testutil/fakes";
import { showToast } from "../ui/toast";
import type { Card } from "../model/types";
import type { RoomSession } from "../room/session";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

// archivedAt builds a card whose last history entry is the archive at the given time.
function archivedCard(title: string, at: number): Card {
  return makeCard({ title, archived: true, history: [{ seq: 5, type: "card.archived", by: "AAAAAAAAAAA", at }] });
}

function sessionWith(archived: Card[], role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.columns[0]!.cards = [];
  state.cards = {};
  archived.forEach((c, i) => {
    state.cards[`card000000${i}`] = { ...c, columnId: "colA" };
  });
  return makeFakeSession(state, role) as FakeSession;
}

function mount(session: FakeSession): HTMLElement {
  const panel = renderArchivedPanel(session, { openCard: vi.fn(), onClose: vi.fn() });
  document.body.append(panel);
  return panel;
}

function titles(root: HTMLElement): Array<string | null> {
  return Array.from(root.querySelectorAll(".archived-card")).map((el) => el.textContent);
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("renderArchivedPanel", () => {
  it("lists the archived cards, newest archive first", () => {
    const root = mount(
      sessionWith([archivedCard("Older", 1000), archivedCard("Newest", 3000), archivedCard("Middle", 2000)]),
    );
    expect(root.querySelector("h2")?.textContent).toBe("Archived cards");
    expect(titles(root)).toEqual(["Newest", "Middle", "Older"]);
    expect(root.textContent).not.toContain("No archived cards.");
  });

  it("empty → No archived cards.", () => {
    const root = mount(sessionWith([]));
    expect(root.textContent).toContain("No archived cards.");
  });

  it("the search field filters by title; a non-matching filter says so", () => {
    const root = mount(sessionWith([archivedCard("Alpha", 1000), archivedCard("Beta", 2000)]));
    const search = root.querySelector(".archived-search") as HTMLInputElement;
    search.value = "alp";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(titles(root)).toEqual(["Alpha"]);
    const search2 = root.querySelector(".archived-search") as HTMLInputElement;
    search2.value = "zzz";
    search2.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.textContent).toContain("No archived cards match.");
  });

  it("says which column a card was in, and when the column is gone", () => {
    const session = sessionWith([archivedCard("Alpha", 1000)]);
    session.state.cards["card0000000"]!.columnId = "colB"; // exists → “Done”
    const root = mount(session);
    expect(root.querySelector(".archived-column")?.textContent).toBe("was in “Done”");

    const session2 = sessionWith([archivedCard("Beta", 1000)]);
    session2.state.cards["card0000000"]!.columnId = "colMissing1";
    const root2 = mount(session2);
    expect(root2.querySelector(".archived-column")?.textContent).toBe("was in a deleted column");
  });

  it("Restore sends card.restored; with a full column it asks first", async () => {
    const session = sessionWith([archivedCard("Alpha", 1000)]);
    // The target column already holds one card and its limit is 1, so restoring asks first.
    session.state.columns[0]!.limit = 1;
    session.state.columns[0]!.cards = ["card0000001"];
    session.state.cards["card0000001"] = makeCard({ title: "Occupant", columnId: "colA" });
    const root = mount(session);
    (root.querySelector(".archived-restore") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    // The full-column dialog shows; cancel → nothing sent.
    expect(document.querySelector(".dialog-backdrop")).not.toBeNull();
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).not.toHaveBeenCalled();

    (root.querySelector(".archived-restore") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.restored", { cardId: "card0000000" });
  });

  it("asks again when the card would go to another column by now (P2-FIX-58)", async () => {
    const session = sessionWith([archivedCard("Alpha", 1000)]);
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const [first, second] = session.state.columns;
    for (const [i, col] of [first!, second!].entries()) {
      col.limit = 1;
      col.cards = [`card000000${i + 1}`];
      session.state.cards[`card000000${i + 1}`] = makeCard({ title: "Occupant", columnId: col.columnId });
    }
    const root = mount(session);
    (root.querySelector(".archived-restore") as HTMLElement).click();
    await settle();
    expect(document.querySelector(".dialog")?.textContent).toContain(`“${first!.title}” already has`);
    session.state.columns = [second!]; // the card's column is deleted: it would go to the first one left
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")?.textContent).toContain(`“${second!.title}” already has`);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await settle();
    expect(session.send).toHaveBeenCalledWith("card.restored", { cardId: "card0000000" });
  });

  it("Delete asks first and sends card.deleted on confirm", async () => {
    const session = sessionWith([archivedCard("Alpha", 1000)]);
    const root = mount(session);
    (root.querySelector(".archived-delete") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(document.querySelector(".dialog-backdrop")?.textContent).toContain(
      "Delete “Alpha” for good? This cannot be undone.",
    );
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).not.toHaveBeenCalled();

    (root.querySelector(".archived-delete") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.deleted", { cardId: "card0000000" });
  });

  it("view role: the list and the open buttons only", () => {
    const session = sessionWith([archivedCard("Alpha", 1000)], "view");
    const root = mount(session);
    expect(root.querySelector(".archived-card")?.textContent).toBe("Alpha");
    expect(root.querySelectorAll("button").length).toBe(2); // the title button and Close
    expect(root.querySelector(".archived-restore")).toBeNull();
    expect(root.querySelector(".archived-delete")).toBeNull();
  });

  it("a refused Restore shows the panel's error line, never drops it (P2-REVIEW)", async () => {
    const session = sessionWith([archivedCard("Alpha", 1000)]);
    const root = mount(session);
    const message = "Cannot reach the server. Check your connection.";
    session.send.mockResolvedValueOnce({ ok: false, code: "network", message });
    (root.querySelector(".archived-restore") as HTMLElement).click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(root.querySelector(".panel-error")?.textContent).toBe(message);
  });
});

describe("the Archived panel's button hierarchy (P2-FIX-28)", () => {
  it("has no filled button: Restore is secondary and Delete has the danger style", () => {
    const root = mount(sessionWith([archivedCard("Alpha", 1000), archivedCard("Beta", 2000)]));
    const quiet = ["secondary-button", "danger-button", "muted-button", "icon-button", "archived-card"];
    const filled = Array.from(root.querySelectorAll("button")).filter((b) => !quiet.some((c) => b.classList.contains(c)));
    expect(filled.map((b) => b.textContent)).toEqual([]);
    expect(Array.from(root.querySelectorAll(".archived-restore")).map((b) => b.className)).toEqual([
      "archived-restore secondary-button compact-button",
      "archived-restore secondary-button compact-button",
    ]);
    expect(Array.from(root.querySelectorAll(".archived-delete")).map((b) => b.className)).toEqual([
      "archived-delete danger-button compact-button",
      "archived-delete danger-button compact-button",
    ]);
  });

  it("keeps Restore and Delete in one group, so a narrow row wraps them together", () => {
    const root = mount(sessionWith([archivedCard("Alpha", 1000)]));
    const row = root.querySelector(".archived-row") as HTMLElement;
    expect(Array.from(row.children).map((c) => c.className)).toEqual(["archived-card", "archived-column", "archived-actions"]);
    const group = row.querySelector(".archived-actions") as HTMLElement;
    expect(Array.from(group.children).map((c) => c.textContent)).toEqual(["Restore", "Delete"]);
  });

  it("a viewer's row has no actions group", () => {
    const root = mount(sessionWith([archivedCard("Alpha", 1000)], "view"));
    expect(root.querySelector(".archived-actions")).toBeNull();
    expect(root.querySelectorAll(".archived-row button")).toHaveLength(1); // the title only
  });
});

describe("opening the Archived panel (P2-FIX-54)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("takes the “Card archived” toast away: the card is in the list", () => {
    showToast({ text: "Card archived", action: { label: "Undo", onSelect: vi.fn() } });
    expect(document.querySelector(".toast")).not.toBeNull();
    mount(sessionWith([archivedCard("Alpha", 1000)]));
    expect(document.querySelector(".toast")).toBeNull();
  });

  it.each([
    { phone: false, cards: 1, target: ".archived-search" },
    { phone: false, cards: 0, target: ".archived-close" },
    { phone: true, cards: 1, target: ".archived-close" },
  ])("phone $phone, $cards archived: the focus is on $target", async ({ phone, cards, target }) => {
    vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const root = mount(sessionWith(cards === 1 ? [archivedCard("Alpha", 1000)] : []));
    await Promise.resolve();
    expect(document.activeElement).toBe(root.querySelector(target));
  });
});
