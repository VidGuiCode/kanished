// The card history section (P2-15): paging with Show all, the time title and the muted note. Its
// relative times are refreshed by the panel's own 60 s re-render (P2-FIX-04a, card-panel.test.ts).
import { afterEach, describe, expect, it } from "vitest";
import { renderHistorySection } from "./history";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import type { BoardState, HistoryEntry } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { formatDateTime } from "../../ui/time";

// Each test uses its own card id: the "Show all" depth is kept per open card (module state).
function sessionWithHistory(id: string, n: number): RoomSession {
  const state: BoardState = makeState();
  state.members = { memberAna001: { name: "Ana", kind: "human" } };
  state.cards[id] = makeCard({ title: "Fix login", columnId: "colA" });
  const base = Date.now();
  state.cards[id]!.history = Array.from({ length: n }, (_, i): HistoryEntry => {
    return {
      seq: i + 1,
      type: i === 0 ? "card.created" : i % 2 === 0 ? "comment.added" : "card.moved",
      by: "memberAna001",
      at: base - (n - i) * 1000, // the newest entry is a second old
      cardId: id,
      ...(i % 2 === 0 ? {} : { columnId: "colA" }),
    };
  });
  return makeFakeSession(state, "edit");
}

function mount(session: RoomSession, cardId: string, now: () => number): HTMLElement {
  const ctx = buildSectionContext(session, cardId);
  if (ctx === null) throw new Error("no context");
  const root = document.createElement("div");
  root.append(renderHistorySection(ctx, now));
  document.body.append(root);
  // The section starts closed (P2-FIX-50) and stays open for its card: open it when it is not.
  const toggle = root.querySelector(".history-toggle") as HTMLElement;
  if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("renderHistorySection", () => {
  it("starts closed, opens and closes with its heading, and a redraw keeps it open (P2-FIX-50)", () => {
    const session = sessionWithHistory("card0000050", 3);
    const ctx = buildSectionContext(session, "card0000050")!;
    const section = renderHistorySection(ctx, () => Date.now());
    const toggle = section.querySelector("h3 > .history-toggle") as HTMLElement;
    const box = section.querySelector("#card-history") as HTMLElement;
    expect([toggle.getAttribute("aria-expanded"), box.hidden, box.childElementCount]).toEqual(["false", true, 0]);
    toggle.click();
    expect([toggle.getAttribute("aria-expanded"), box.hidden]).toEqual(["true", false]);
    expect(box.querySelectorAll(".history-line")).toHaveLength(3);
    const redrawn = renderHistorySection(ctx, () => Date.now());
    expect(redrawn.querySelectorAll(".history-line")).toHaveLength(3);
    (redrawn.querySelector(".history-toggle") as HTMLElement).click();
    expect((redrawn.querySelector("#card-history") as HTMLElement).hidden).toBe(true);
  });

  it("a time no Date can hold does not stop the section (reducer-7)", () => {
    const session = sessionWithHistory("card0000001", 3);
    session.state.cards["card0000001"]!.history[1]!.at = 9e15;
    expect(mount(session, "card0000001", () => Date.now()).querySelectorAll(".history-line")).toHaveLength(3);
  });

  it("25 entries show 20 with Show all (25); clicking shows all 25 and drops the button", () => {
    const session = sessionWithHistory("card0000001", 25);
    const root = mount(session, "card0000001", () => Date.now());
    expect(root.querySelector("h3")?.textContent).toBe("History");
    expect(root.querySelectorAll(".history-line")).toHaveLength(20);
    const more = root.querySelector(".history-more") as HTMLButtonElement;
    expect(more.textContent).toBe("Show all (25)");
    more.click();
    expect(root.querySelectorAll(".history-line")).toHaveLength(25);
    expect(root.querySelector(".history-more")).toBeNull();
    // Newest first, the known member's name, the muted note under the list.
    expect(root.querySelector(".history-line strong")?.textContent).toBe("Ana");
    expect(root.querySelector(".history-line")?.textContent).toContain("commented on this card"); // the newest
    expect(root.querySelector(".history-note")?.textContent).toBe("Only the last 100 changes of a card are kept.");
  });

  it("clicking Show all moves the focus to the history list (P2-REVIEW)", () => {
    const session = sessionWithHistory("card0000004", 25);
    const root = mount(session, "card0000004", () => Date.now());
    const more = root.querySelector(".history-more") as HTMLButtonElement;
    more.focus();
    expect(document.activeElement).toBe(more);
    more.click();
    const list = root.querySelector(".history-list") as HTMLElement;
    expect(root.querySelector(".history-more")).toBeNull(); // the button is gone
    expect(list).not.toBeNull();
    expect(list.getAttribute("tabindex")).toBe("-1"); // focusable without joining the tab order
    expect(document.activeElement).toBe(list);
  });

  it("each time has the absolute date as its title and a relative text; no via in card history", () => {
    const session = sessionWithHistory("card0000002", 3);
    const base = session.state.cards["card0000002"]!.history[2]!.at + 1000; // the newest entry's time + 1 s
    const at = session.state.cards["card0000002"]!.history[2]!.at;
    const root = mount(session, "card0000002", () => base + 30_000);
    const time = root.querySelector("time") as HTMLElement;
    expect(time.textContent).toBe("just now");
    expect(time.getAttribute("title")).toBe(formatDateTime(at));
    expect(time.getAttribute("datetime")).toBe(new Date(at).toISOString());
    expect(root.querySelector(".history-via")).toBeNull();
  });

  it("an empty history shows the empty text", () => {
    const session = sessionWithHistory("card0000003", 0);
    const root = mount(session, "card0000003", () => Date.now());
    expect(root.textContent).toContain("No history yet.");
    expect(root.querySelectorAll(".history-line")).toHaveLength(0);
  });
});

describe("History lines say what changed (P2-FIX-25)", () => {
  it("uses the session's event detail: the assignee and the changed fields", () => {
    const state: BoardState = makeState();
    state.members = { memberAna001: { name: "Ana", kind: "human" }, memberBo0001: { name: "Bo", kind: "human" } };
    state.cards["card0000025"] = makeCard({ title: "Fix login", columnId: "colA" });
    state.cards["card0000025"]!.history = [
      { seq: 5, type: "card.assigned", by: "memberAna001", at: Date.now() - 2000, cardId: "card0000025" },
      { seq: 6, type: "card.updated", by: "memberBo0001", at: Date.now() - 1000, cardId: "card0000025" },
    ];
    const session = makeFakeSession(state, "edit");
    (session as { entryDetail: RoomSession["entryDetail"] }).entryDetail = (seq) =>
      seq === 5 ? { memberId: "memberBo0001" } : seq === 6 ? { fields: ["description"] } : undefined;
    const root = mount(session, "card0000025", () => Date.now());
    const lines = Array.from(root.querySelectorAll(".history-line")).map((l) => l.textContent ?? "");
    expect(lines[0]).toMatch(/^Bo changed the description · /);
    expect(lines[1]).toMatch(/^Ana assigned Bo · /);
  });
});

describe("the shape of a History line (P2-FIX-36)", () => {
  it("the time is one piece after the sentence and a revoked agent is marked", () => {
    const session = sessionWithHistory("card0000036", 2);
    session.state.members.tok_AAAAAAAAAAA = { name: "Claude local", kind: "agent" };
    session.state.cards.card0000036!.history[1]!.by = "tok_AAAAAAAAAAA";
    (session as unknown as { revokedIds: Set<string> }).revokedIds.add("tok_AAAAAAAAAAA");
    const root = mount(session, "card0000036", () => Date.now());
    const line = root.querySelector(".history-line") as HTMLElement;
    expect(Array.from(line.children).map((el) => el.className)).toEqual(["", "line-sep", "history-when line-when"]);
    expect(line.querySelector("strong")?.textContent).toBe("Claude local (revoked)");
    expect(line.querySelector(".history-when time")).not.toBeNull();
    expect(line.textContent).toMatch(/^Claude local \(revoked\) moved this card to “To do” · /);
  });
});
