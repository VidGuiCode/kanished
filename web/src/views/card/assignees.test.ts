import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAssigneesSection } from "./assignees";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { renderColumn } from "../column";
import type { ColumnCtx } from "../column";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
import type { TokenInfo } from "../../api/client";
import type { Envelope, Payload } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { h } from "../../ui/dom";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

// CARD_ID is a valid 11-character base64url id: the optimistic harness routes sends through the
// real reducer, whose validatePayload rejects ids like "card1".
const CARD_ID = "card0000001";
const ME = "AAAAAAAAAAA";
const BO = "BBBBBBBBBBB";
const ZOE = "CCCCCCCCCCC";
const TOK = "tok_abcdefghijk";

function sessionWith(
  assignees: string[],
  role: "owner" | "edit" | "view" = "edit",
): FakeSession {
  const state = makeState();
  state.members = {
    [ME]: { name: "Ana", kind: "human" },
    [ZOE]: { name: "Zoe", kind: "human" },
    [BO]: { name: "Bo", kind: "human" },
    [TOK]: { name: "Claude", kind: "agent" },
  };
  state.cards = {
    [CARD_ID]: makeCard({ title: "First", columnId: "colA", assignees: [...assignees] }),
  };
  return makeFakeSession(state, role) as FakeSession;
}

// wireOptimistic makes the fake session behave like the real one (P2-02): a successful send applies
// the event to the displayed state through the real reducer and emits a state event.
function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? ME, at: 1000, data };
      const env: Envelope = {
        seq: (session.state.lastSeq ?? 0) + 1,
        id: res.id,
        actor: `link:${session.role}`,
        ts: Date.now(),
        blob: "",
      };
      session.state = apply(session.state, env, payload).state;
      session.notify({ kind: "state" });
    }
    return res;
  });
}

function mount(session: FakeSession): HTMLElement {
  wireOptimistic(session);
  const ctx = buildSectionContext(session, CARD_ID);
  if (ctx === null) throw new Error("no card");
  // The real section lives inside the card panel; the section's helpers look it up there.
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderAssigneesSection(next));
  };
  setPanelHost({ rerender, openLabelManager: null });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderAssigneesSection(ctx));
  return root;
}

const unsubs: Array<() => void> = [];

afterEach(() => {
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

describe("renderAssigneesSection", () => {
  it("lists the assignees with their labels; ai shows Any agent", () => {
    const root = mount(sessionWith([BO, "ai"]));
    expect(root.querySelector("h3")?.textContent).toBe("Assignees");
    const rows = Array.from(root.querySelectorAll(".assignee-row .assignee-name")).map((el) => el.textContent);
    expect(rows).toEqual(["Bo", "Any agent"]);
    expect(root.querySelectorAll(".avatar").length).toBe(2);
    expect(root.textContent).not.toContain("Nobody assigned.");
  });

  it("empty → Nobody assigned.", () => {
    const root = mount(sessionWith([]));
    expect(root.textContent).toContain("Nobody assigned.");
  });

  it("Any agent (@ai) is first in the picker; members follow in People order", () => {
    const root = mount(sessionWith([]));
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const options = Array.from(root.querySelectorAll(".assignee-option span")).map((el) => el.textContent);
    expect(options).toEqual(["Any agent (@ai)", "Ana", "Bo", "Zoe", "Claude"]);
    expect(root.querySelector(".assignee-assign")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("the open picker is above the list that grows with every tick, and comes into view as a whole", () => {
    const intoView = vi.fn();
    const before = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Element.prototype.scrollIntoView = intoView;
    const root = mount(sessionWith([BO]));
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const parts = Array.from(root.querySelectorAll(".assignee-picker, .assignee-list"), (el) => el.className);
    expect(parts).toEqual(["assignee-picker", "assignee-list"]);
    expect(intoView.mock.contexts).toEqual([root.querySelector(".assignee-picker")]);
    expect(intoView).toHaveBeenCalledWith({ block: "nearest" });
    if (before === undefined) delete (Element.prototype as Partial<Element>).scrollIntoView;
    else Object.defineProperty(Element.prototype, "scrollIntoView", before);
  });

  it("checking a box sends card.assigned at once and the state follows; unchecking sends card.unassigned", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const boxes = Array.from(root.querySelectorAll<HTMLInputElement>(".assignee-check"));
    boxes[0]!.checked = true; // Any agent
    boxes[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.assigned", { cardId: CARD_ID, memberId: "ai" });
    expect(session.state.cards[CARD_ID]?.assignees).toEqual(["ai"]);

    const again = root.querySelectorAll<HTMLInputElement>(".assignee-check");
    again[0]!.checked = false;
    again[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.unassigned", { cardId: CARD_ID, memberId: "ai" });
    expect(session.state.cards[CARD_ID]?.assignees).toEqual([]);
  });

  it("checked boxes match the assigned members; Remove sends card.unassigned with the name in aria-label", async () => {
    const session = sessionWith([BO]);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const boxes = Array.from(root.querySelectorAll<HTMLInputElement>(".assignee-check"));
    expect(boxes.map((b) => b.checked)).toEqual([false, false, true, false, false]);

    (root.querySelector('[aria-label="Unassign Bo"]') as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.unassigned", { cardId: CARD_ID, memberId: BO });
    expect(root.textContent).toContain("Nobody assigned.");
  });

  it("Escape closes the picker, keeps the panel and returns the focus to Assign", () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const box = root.querySelector<HTMLInputElement>(".assignee-check");
    expect(box).not.toBeNull();
    box!.focus();
    box!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(root.querySelector(".assignee-picker")).toBeNull();
    expect(root.querySelector(".assignee-assign")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement?.classList.contains("assignee-assign")).toBe(true);
  });

  it("a click outside the section closes the picker", () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(root.querySelector(".assignee-picker")).not.toBeNull();
    const outside = h("button", {}, "elsewhere");
    document.body.append(outside);
    outside.click();
    expect(root.querySelector(".assignee-picker")).toBeNull();
    expect(document.activeElement?.classList.contains("assignee-assign")).toBe(true);
  });

  it("a click on another control of the card closes the picker, keeps the control and leaves the focus there (P2-FIX-53)", () => {
    const root = mount(sessionWith([]));
    const panel = root.closest(".card-panel") as HTMLElement;
    const tick = h("input", { type: "checkbox" });
    const changed = vi.fn();
    tick.addEventListener("change", changed);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    root.append(tick); // a rebuild of the card would take it away
    tick.focus();
    tick.click();
    expect(root.querySelector(".assignee-picker")).toBeNull();
    expect(root.querySelector(".assignee-assign")?.getAttribute("aria-expanded")).toBe("false");
    expect(tick.isConnected).toBe(true); // the card was not built again under the click
    expect(changed).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(tick);

    // It closes also when the clicked control goes with its own click.
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    const gone = h("button", {}, "Edit");
    gone.addEventListener("click", () => gone.remove());
    panel.append(gone);
    gone.click();
    expect(root.querySelector(".assignee-picker")).toBeNull();
  });

  it("not editable (view role): assignees listed, no buttons", () => {
    const root = mount(sessionWith([BO], "view"));
    expect(root.querySelectorAll(".assignee-row").length).toBe(1);
    expect(root.querySelectorAll("button").length).toBe(0);
  });

  it("the tile shows 3 avatars and +2 for 5 assignees with all names in the aria-label", () => {
    const session = sessionWith([ME, BO, ZOE, "ai", TOK]);
    const colCtx: ColumnCtx = {
      session,
      role: "edit",
      state: session.state,
      save: () => Promise.resolve(true),
      setDraft: () => {},
      draft: () => "",
      formOpen: () => false,
      setFormOpen: () => {},
      requestFocus: () => {},
      consumeFocusRequest: () => false,
      rerender: () => {},
      clearFilters: () => {},
      onCardGone: () => {},
      today: "2026-12-01",
    };
    const col = session.state.columns[0];
    if (col === undefined) throw new Error("no column");
    col.cards = [CARD_ID]; // the tile of the one card under test
    const section = renderColumn(colCtx, col);
    const group = section.querySelector(".card-assignees");
    expect(group?.getAttribute("aria-label")).toBe("Assigned to Ana, Bo, Zoe, Any agent, Claude");
    expect(group?.querySelectorAll(".avatar").length).toBe(3);
    expect(group?.querySelector(".avatar-more")?.textContent).toBe("+2");
    // A revoked agent is named as such on the tile too (P2-FIX-36).
    (session as unknown as { revokedIds: Set<string> }).revokedIds.add(TOK);
    const again = renderColumn(colCtx, col).querySelector(".card-assignees");
    expect(again?.getAttribute("aria-label")).toBe("Assigned to Ana, Bo, Zoe, Any agent, Claude (revoked)");
  });
});

describe("an agent whose API token was revoked (P2-FIX-36)", () => {
  const revoke = (s: FakeSession): void => {
    (s as unknown as { revokedIds: Set<string> }).revokedIds.add(TOK);
  };
  const offered = (root: HTMLElement): string[] => Array.from(root.querySelectorAll(".assignee-option span")).map((el) => el.textContent ?? "");

  it("is not offered in Assign; every other member still is", () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(offered(root)).toEqual(["Any agent (@ai)", "Ana", "Bo", "Zoe", "Claude"]);
    (root.querySelector(".assignee-assign") as HTMLElement).click(); // close
    revoke(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(offered(root)).toEqual(["Any agent (@ai)", "Ana", "Bo", "Zoe"]);
  });

  it("opening Assign asks the session which tokens are still active; closing it does not", () => {
    const session = sessionWith([]);
    const check = (session as unknown as { checkTokens: ReturnType<typeof vi.fn> }).checkTokens;
    const root = mount(session);
    expect(check).not.toHaveBeenCalled();
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(check).toHaveBeenCalledTimes(1);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("stays on a card it was assigned to, marked, and can be removed there", async () => {
    const session = sessionWith([TOK]);
    revoke(session);
    const root = mount(session);
    expect(root.querySelector(".assignee-name")?.textContent).toBe("Claude (revoked)");
    expect(root.querySelector(".assignee-row .avatar")?.getAttribute("title")).toBe("Claude");
    const remove = root.querySelector(".assignee-remove") as HTMLElement;
    expect(remove.getAttribute("aria-label")).toBe("Unassign Claude (revoked)");
    remove.click();
    await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.unassigned", { cardId: CARD_ID, memberId: TOK });
  });
});

describe("two agents of the same name (P3-FIX-10)", () => {
  const OTHER = "tok_zzzzzzzzzzz";
  // 25 December 2026, 14:05 and one minute later, in the time of this computer.
  const at = new Date(2026, 11, 25, 14, 5).getTime();

  const token = (kind: "local" | "web", createdAt: number): TokenInfo => ({ tokenId: "", kind, rights: "edit", nameBlob: "", createdAt, lastUsedAt: null });

  function two(assignees: string[]): FakeSession & { revokedIds: Set<string> } {
    const session = sessionWith(assignees) as FakeSession & { revokedIds: Set<string> };
    session.state.members[OTHER] = { name: "Claude", kind: "agent" };
    session.tokenOf.set(TOK, token("local", at)).set(OTHER, token("web", at + 60_000));
    return session;
  }
  const offered = (root: HTMLElement): string[] => Array.from(root.querySelectorAll(".assignee-option span")).map((el) => el.textContent ?? "").slice(-2);

  it("say in Assign and on the card what each is and since when", () => {
    const root = mount(two([OTHER]));
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(offered(root).sort()).toEqual(["Claude (Local, since 25 Dec 2026, 14:05)", "Claude (Web app, since 25 Dec 2026, 14:06)"]);
    expect(root.querySelector(".assignee-name")?.textContent).toBe("Claude (Web app, since 25 Dec 2026, 14:06)");
    expect(root.querySelector(".assignee-remove")?.getAttribute("aria-label")).toBe("Unassign Claude (Web app, since 25 Dec 2026, 14:06)");
  });

  it("are never the same in the list: the kind tells two of one minute apart, and their id two of one kind", () => {
    const session = two([]);
    session.tokenOf.set(OTHER, token("web", at + 30_000));
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(offered(root).sort()).toEqual(["Claude (Local, since 25 Dec 2026, 14:05)", "Claude (Web app, since 25 Dec 2026, 14:05)"]);
    session.tokenOf.set(OTHER, token("local", at + 30_000));
    session.notify();
    const now = offered(root);
    expect(new Set(now).size).toBe(2);
    expect(now).toContain("Claude (Local, since 25 Dec 2026, 14:05, id zzzz)");
  });

  it("an agent whose name is its own, or whose namesake was revoked, has only its name", () => {
    const session = two([]);
    session.revokedIds.add(OTHER);
    const root = mount(session);
    (root.querySelector(".assignee-assign") as HTMLElement).click();
    expect(offered(root)).toEqual(["Zoe", "Claude"]);
    session.revokedIds.clear();
    session.state.members[OTHER] = { name: "Codex", kind: "agent" };
    session.notify({ kind: "state" });
    expect(offered(root)).toEqual(["Claude", "Codex"]);
  });
});
