// The room activity panel (P2-15, FR-SYNC-05): owner-only header button, paging with Show more,
// card-opening buttons, the live top insertion without losing the opened depth, empty state.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderActivityPanel } from "./activity";
import { renderBoard } from "./board";
import { makeCard, makeFakeSession, makeState, memoryAddress } from "../testutil/fakes";
import type { BoardState, AuditEntry } from "../model/types";

function stateWithAudit(n: number): BoardState {
  const state: BoardState = makeState();
  state.members = { memberAna001: { name: "Ana", kind: "human" } };
  state.cards["card0000001"] = makeCard({ title: "Fix login", columnId: "colA" });
  state.audit = Array.from({ length: n }, (_, i): AuditEntry => {
    return {
      seq: i + 1,
      type: i === 0 ? "room.created" : "card.updated",
      by: "memberAna001",
      actor: "link:edit",
      at: 1795770000000 + (i + 1) * 1000,
      cardId: i === 0 ? undefined : "card0000001",
    };
  });
  return state;
}

function mountPanel(state: BoardState) {
  const session = makeFakeSession(state, "owner");
  const openCard = vi.fn();
  const onClose = vi.fn();
  const panel = renderActivityPanel(session, { openCard, onClose, now: () => 1795790000000 });
  document.body.append(panel);
  return { session, openCard, onClose, panel };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Activity in the Room menu is owner-only", () => {
  it("owner sees it; edit and view do not", () => {
    for (const role of ["owner", "edit", "view"] as const) {
      const root = document.createElement("div");
      document.body.append(root);
      const cleanup = renderBoard(root, makeFakeSession(makeState(), role), { address: memoryAddress() });
      // The header's own Activity button became an item of the Room menu (P2-FIX-39).
      (root.querySelector(".room-menu-button") as HTMLElement).click();
      expect(document.querySelector(".menu .menu-people"), role).not.toBeNull(); // the menu is open
      const item = document.querySelector<HTMLElement>(".menu .menu-activity");
      if (role === "owner") {
        expect(item?.textContent, role).toBe("Activity");
        item?.click();
        expect(document.querySelector(".activity-panel"), role).not.toBeNull();
      } else {
        expect(item, role).toBeNull();
      }
      cleanup();
      root.remove();
    }
  });
});

describe("renderActivityPanel", () => {
  it("a time no Date can hold does not stop the panel (reducer-7)", () => {
    const state = stateWithAudit(3);
    state.audit[1]!.at = 9e15;
    expect(mountPanel(state).panel.querySelectorAll(".activity-line")).toHaveLength(3);
  });

  it("shows 50 lines, Show more pages by 50 until the end", () => {
    const { panel } = mountPanel(stateWithAudit(120));
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(50);
    const first = panel.querySelector(".activity-line") as HTMLElement;
    expect(first.textContent).toContain("Ana");
    expect(first.textContent).toContain("edited “Fix login”");
    expect(first.querySelector(".activity-card")?.textContent).toBe("“Fix login”");
    expect(first.querySelector(".activity-via")?.textContent).toContain("via edit link");

    const more = panel.querySelector(".activity-more") as HTMLButtonElement;
    more.click();
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(100);
    (panel.querySelector(".activity-more") as HTMLButtonElement).click();
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(120);
    expect(panel.querySelector(".activity-more")).toBeNull(); // everything is shown
    expect(panel.querySelector(".activity-note")?.textContent).toBe(
      "Only the last 2,000 changes of the room are kept.",
    );
  });

  it("uses the session's event detail: the assignee is named and the card title stays a button (P2-FIX-25)", () => {
    const state = stateWithAudit(2);
    state.members.memberBo0001 = { name: "Bo", kind: "human" };
    state.audit[1]!.type = "card.assigned";
    const { session, panel, openCard } = mountPanel(state);
    expect(panel.querySelector(".activity-line")?.textContent).toContain("assigned someone to “Fix login”");
    (session as { entryDetail: (seq: number) => unknown }).entryDetail = (seq) =>
      seq === 2 ? { memberId: "memberBo0001" } : undefined;
    session.notify();
    const first = panel.querySelector(".activity-line") as HTMLElement;
    expect(first.textContent).toContain("Ana assigned Bo to “Fix login”");
    (first.querySelector(".activity-card") as HTMLButtonElement).click();
    expect(openCard).toHaveBeenCalledWith("card0000001");
  });

  it("the card title button calls openCard; a deleted card has none", () => {
    const state = stateWithAudit(3);
    state.audit[2]!.cardId = "cardGone00001"; // the newest entry concerns a deleted card
    const { panel, openCard } = mountPanel(state);
    const lines = Array.from(panel.querySelectorAll(".activity-line"));
    expect(lines[0]!.querySelector(".activity-card")).toBeNull(); // deleted card: plain text
    expect(lines[0]!.textContent).toContain("edited a card");
    (lines[1]!.querySelector(".activity-card") as HTMLButtonElement).click(); // seq 2 concerns the live card
    expect(openCard).toHaveBeenCalledWith("card0000001");
  });

  it("a new entry appears at the top live, keeping the opened depth; empty audit shows the empty text", () => {
    const state = stateWithAudit(120);
    const { session, panel } = mountPanel(state);
    (panel.querySelector(".activity-more") as HTMLButtonElement).click();
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(100);

    // A remote change: one more audit entry, newest first at the top, the depth stays at 100.
    session.state.audit.push({
      seq: 121,
      type: "card.created",
      by: "memberAna001",
      actor: "link:owner",
      at: 1795790000000,
      cardId: "card0000001",
      columnId: "colA",
    });
    session.notify();
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(100);
    expect(panel.querySelector(".activity-line")?.textContent).toContain("created “Fix login”");
    expect(panel.querySelector(".activity-line")?.textContent).toContain("via owner link");
    expect(panel.querySelector(".activity-more")).not.toBeNull();
    (panel.querySelector(".activity-more") as HTMLButtonElement).click();
    expect(panel.querySelectorAll(".activity-line")).toHaveLength(121);

    // Escape closes and returns the focus to the opener (only the panel on top answers it).
    panel.remove();
    const onClose = vi.fn();
    const p2 = renderActivityPanel(session, { openCard: () => {}, onClose, now: () => 0 });
    document.body.append(p2);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalled();
    expect(document.querySelector(".activity-panel")).toBeNull();

    const empty = mountPanel(stateWithAudit(0));
    expect(empty.panel.textContent).toContain("No activity yet.");
    expect(empty.panel.querySelectorAll(".activity-line")).toHaveLength(0);
    expect(empty.panel.querySelector(".activity-more")).toBeNull();
  });
});

describe("the Activity panel's button hierarchy (P2-FIX-28)", () => {
  it("has no filled button: Show more and the card titles are quiet", () => {
    const { panel } = mountPanel(stateWithAudit(60)); // more than one page, so Show more is there
    expect(panel.querySelector(".activity-more")?.textContent).toBe("Show more");
    const quiet = ["secondary-button", "danger-button", "muted-button", "icon-button", "activity-card"];
    const filled = Array.from(panel.querySelectorAll("button")).filter((b) => !quiet.some((c) => b.classList.contains(c)));
    expect(filled.map((b) => b.textContent)).toEqual([]);
  });
});

describe("the shape of an Activity line (P2-FIX-36)", () => {
  it("the time and the via note are one piece after the sentence; the dot is its own element", () => {
    const { panel } = mountPanel(stateWithAudit(2));
    const line = panel.querySelector(".activity-line") as HTMLElement;
    expect(Array.from(line.children).map((el) => el.className)).toEqual(["", "activity-card", "line-sep", "activity-when line-when"]);
    const when = line.querySelector(".activity-when") as HTMLElement;
    expect(Array.from(when.children).map((el) => el.className)).toEqual(["activity-time", "activity-via"]);
    expect(when.textContent).toBe("5 h ago via edit link");
    // The whole line still reads as one sentence.
    expect(line.textContent).toBe("Ana edited “Fix login” · 5 h ago via edit link");
  });

  it("the card button is the card, also when a checklist item before it has the same text", () => {
    const state = stateWithAudit(2);
    state.audit[1]!.type = "checklist.added";
    const { session, panel, openCard } = mountPanel(state);
    (session as { entryDetail: (seq: number) => unknown }).entryDetail = (seq) => (seq === 2 ? { name: "Fix login" } : undefined);
    session.notify();
    const line = panel.querySelector(".activity-line") as HTMLElement;
    expect(line.textContent).toContain("Ana added the checklist item “Fix login” to “Fix login”");
    const buttons = line.querySelectorAll(".activity-card");
    expect(buttons).toHaveLength(1);
    // The text before the button ends with "to ": the button is the second “Fix login”.
    expect(buttons[0]!.previousSibling?.textContent).toBe("added the checklist item “Fix login” to ");
    (buttons[0] as HTMLButtonElement).click();
    expect(openCard).toHaveBeenCalledWith("card0000001");
  });

  it("names a revoked agent as the actor, and opening the panel asks which tokens are active", () => {
    const state = stateWithAudit(2);
    state.members.tok_AAAAAAAAAAA = { name: "Claude local", kind: "agent" };
    state.audit[1]!.by = "tok_AAAAAAAAAAA";
    const { session, panel } = mountPanel(state);
    expect(session.checkTokens).toHaveBeenCalledTimes(1);
    expect(panel.querySelector(".activity-line strong")?.textContent).toBe("Claude local");
    session.revokedIds.add("tok_AAAAAAAAAAA");
    session.notify();
    expect(panel.querySelector(".activity-line strong")?.textContent).toBe("Claude local (revoked)");
  });
});
