import { afterEach, describe, expect, it, vi } from "vitest";
import { renderDependenciesSection } from "./dependencies";
import { openCardPanel } from "../card-panel";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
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
const B = "card0000002";
const C = "card0000003";
const D = "card0000004";

function sessionWith(role: "owner" | "edit" | "view" = "edit", blockedBy: string[] = []): FakeSession {
  const state = makeState();
  state.columns[0]!.cards = [CARD_ID, B, C];
  state.columns[1]!.cards = [D];
  state.cards = {
    [CARD_ID]: makeCard({ title: "Alpha", columnId: "colA", blockedBy: [...blockedBy] }),
    [B]: makeCard({ title: "Beta", columnId: "colA" }),
    [C]: makeCard({ title: "Gamma", columnId: "colA" }),
    [D]: makeCard({ title: "Delta", columnId: "colB" }), // colB is the Done column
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
      const payload: Payload = { v: 1, type, by: session.memberId ?? "AAAAAAAAAAA", at: 1000, data };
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
  // The real section lives inside the card panel; the section's focus helpers look it up there.
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderDependenciesSection(next));
  };
  setPanelHost({ cardId: CARD_ID, rerender, openLabelManager: null });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderDependenciesSection(ctx));
  return root;
}

const unsubs: Array<() => void> = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

describe("renderDependenciesSection", () => {
  it("lists the blockers with their column and the inactive notes", () => {
    const session = sessionWith("edit", [B, D]);
    // C becomes archived; B stays open; D is in the Done column.
    session.state.cards[C]!.archived = true;
    session.state.cards[CARD_ID]!.blockedBy = [B, D, C];
    const root = mount(session);
    expect(root.querySelector("h3")?.textContent).toBe("Blocked by");
    const items = Array.from(root.querySelectorAll(".dep-item"));
    expect(items[0]?.textContent).toContain("Beta");
    expect(items[0]?.querySelector(".dep-column")?.textContent).toBe("To do");
    expect(items[1]?.textContent).toContain("(done — no longer blocks)");
    expect(items[2]?.textContent).toContain("(archived — no longer blocks)");
    expect(root.textContent).not.toContain("Not blocked by any card.");
  });

  it("empty → Not blocked by any card.", () => {
    const root = mount(sessionWith());
    expect(root.textContent).toContain("Not blocked by any card.");
  });

  it("Remove sends dependency.removed and the state follows", async () => {
    const session = sessionWith("edit", [B]);
    const root = mount(session);
    (root.querySelector('button[aria-label="Remove blocker Beta"]') as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("dependency.removed", { cardId: CARD_ID, blockedBy: B });
    expect(session.state.cards[CARD_ID]?.blockedBy).toEqual([]);
    expect(root.textContent).toContain("Not blocked by any card.");
  });

  it("the picker filters by title and hides self, existing blockers and archived cards", async () => {
    const session = sessionWith();
    session.state.cards[C]!.archived = true; // Gamma hidden
    session.state.cards[CARD_ID]!.blockedBy = [B]; // Beta hidden (already a blocker), Alpha is the card itself
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const titles = () =>
      Array.from(root.querySelectorAll(".dep-option .dep-title")).map((el) => el.textContent);
    expect(titles()).toEqual(["Delta"]);

    const filter = root.querySelector(".dep-filter") as HTMLInputElement;
    filter.value = "del";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(titles()).toEqual(["Delta"]);

    const filter2 = root.querySelector(".dep-filter") as HTMLInputElement;
    filter2.value = "zzz";
    filter2.dispatchEvent(new Event("input", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(root.querySelector(".dep-no-match")?.textContent).toBe("No matching card.");
  });

  it("a cycle candidate is listed, marked aria-disabled and skipped (P2-FIX-05)", async () => {
    const session = sessionWith();
    // B is blocked by the card itself, so adding B as a blocker would be a cycle.
    session.state.cards[B]!.blockedBy = [CARD_ID];
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();
    const opt = Array.from(root.querySelectorAll<HTMLElement>(".dep-option")).find((el) =>
      el.textContent?.includes("Beta"),
    );
    expect(opt?.textContent).toContain("would create a cycle");
    expect(opt?.getAttribute("aria-disabled")).toBe("true");
    expect(opt?.classList.contains("is-cycle")).toBe(true);

    // A click on the cycle candidate sends nothing.
    opt?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("the picker is a combobox whose arrow keys move the active option (P2-FIX-05)", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();
    const filter = root.querySelector(".dep-filter") as HTMLInputElement;
    expect(filter.getAttribute("role")).toBe("combobox");
    expect(filter.getAttribute("aria-expanded")).toBe("true");
    expect(filter.getAttribute("aria-controls")).toBe("dep-options");
    expect(filter.getAttribute("aria-autocomplete")).toBe("list");
    const options = () => Array.from(root.querySelectorAll<HTMLElement>("#dep-options .dep-option"));
    expect(options().map((o) => o.getAttribute("role"))).toEqual(["option", "option", "option"]);
    expect(options().map((o) => o.id)).toEqual(["dep-option-0", "dep-option-1", "dep-option-2"]);

    // ArrowDown marks the first option without moving the focus.
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flush();
    const first = root.querySelector<HTMLElement>(".dep-filter") as HTMLInputElement;
    expect(first.getAttribute("aria-activedescendant")).toBe("dep-option-0");
    expect(root.querySelector<HTMLElement>("#dep-option-0")?.getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector<HTMLElement>("#dep-option-1")?.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(first);

    // ArrowUp cycles to the last option.
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    await flush();
    expect((root.querySelector(".dep-filter") as HTMLElement).getAttribute("aria-activedescendant")).toBe(
      "dep-option-2",
    );

    // Another filter drops the active option again.
    const typed = root.querySelector(".dep-filter") as HTMLInputElement;
    typed.value = "";
    typed.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect((root.querySelector(".dep-filter") as HTMLElement).hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("ArrowDown skips a cycle candidate (P2-FIX-05)", async () => {
    const session = sessionWith();
    // Beta (option 0) would create a cycle, so the arrows jump over it to Gamma.
    session.state.cards[B]!.blockedBy = [CARD_ID];
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();
    const filter = root.querySelector(".dep-filter") as HTMLInputElement;
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flush();
    expect((root.querySelector(".dep-filter") as HTMLElement).getAttribute("aria-activedescendant")).toBe(
      "dep-option-1",
    );
    expect(root.querySelector<HTMLElement>("#dep-option-1 .dep-title")?.textContent).toBe("Gamma");
  });

  it("Enter adds the active option and closes the picker; without one it sends nothing (P2-FIX-05)", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();

    // No active option: Enter does nothing.
    const filter = root.querySelector(".dep-filter") as HTMLInputElement;
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".dep-picker")).not.toBeNull();

    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flush();
    const again = root.querySelector(".dep-filter") as HTMLInputElement;
    again.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("dependency.added", { cardId: CARD_ID, blockedBy: B });
    expect(session.state.cards[CARD_ID]?.blockedBy).toEqual([B]);
    expect(root.querySelector(".dep-picker")).toBeNull();
  });

  it("a click on an option adds it (P2-FIX-05)", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();
    (root.querySelector("#dep-option-0") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("dependency.added", { cardId: CARD_ID, blockedBy: B });
  });

  it("the Blocks list names the cards this card blocks", () => {
    const session = sessionWith();
    session.state.cards[B]!.blockedBy = [CARD_ID];
    const root = mount(session);
    expect(root.textContent).toContain("Blocks");
    expect(root.querySelector(".dep-blocks-heading")?.textContent).toBe("Blocks");
    expect(root.querySelector(".dep-blocked-by")?.textContent).toBe("Beta");
  });

  it("view role: the blocker list without picker and Remove", () => {
    const session = sessionWith("view", [B]);
    const root = mount(session);
    expect(root.querySelector(".dep-card")?.textContent).toBe("Beta");
    expect(root.querySelector(".dep-column")?.textContent).toBe("To do");
    expect(root.querySelector(".dep-add")).toBeNull();
    expect(root.querySelector(".dep-remove")).toBeNull();
    expect(root.querySelector(".dep-picker")).toBeNull();
  });

  it("a refused remove shows its message in the section (P2-FIX-06)", async () => {
    const session = sessionWith("edit", [B]);
    const root = mount(session);
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    (root.querySelector('button[aria-label="Remove blocker Beta"]') as HTMLElement).click();
    await flush();
    const line = root.querySelector(".field-error");
    expect(line?.textContent).toBe("You are offline.");
    expect(session.state.cards[CARD_ID]?.blockedBy).toEqual([B]); // nothing was removed
  });

  it("a refused add shows its message and the picker closes (P2-FIX-06)", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    await flush();
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    (root.querySelector("#dep-option-0") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("You are offline.");
    expect(session.state.cards[CARD_ID]?.blockedBy).toEqual([]);
  });

  it("a refused send is spoken once; a redraw keeps the line on screen and says nothing (P2-FIX-27)", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const session = sessionWith("edit", [B]);
      const root = mount(session);
      session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
      (root.querySelector('button[aria-label="Remove blocker Beta"]') as HTMLElement).click();
      await flush();
      const region = document.querySelector(".alert-region") as HTMLElement;
      expect(region.textContent).toBe("You are offline.");
      const before = root.querySelector("section > .field-error");
      expect(before?.textContent).toBe("You are offline.");

      // The screen reader has read it; another person now changes the board and the section is
      // rebuilt.
      region.textContent = "";
      session.notify({ kind: "state" });
      const line = root.querySelector("section > .field-error");
      expect(line).not.toBe(before); // rebuilt
      expect(line?.textContent).toBe("You are offline."); // still on screen
      expect(line?.getAttribute("role")).toBeNull();
      expect(line?.getAttribute("aria-live")).toBeNull();
      expect(region.textContent).toBe(""); // and not spoken again
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the error line clears for another card (P2-FIX-06)", async () => {
    const session = sessionWith("edit", [B]);
    const root = mount(session);
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    (root.querySelector('button[aria-label="Remove blocker Beta"]') as HTMLElement).click();
    await flush();
    expect(root.querySelector(".field-error")).not.toBeNull();

    // Another card opens in a panel of its own, which starts without the message.
    setPanelHost(null);
    const other = buildSectionContext(session, B);
    if (other === null) throw new Error("no card");
    root.replaceChildren(renderDependenciesSection(other));
    expect(root.querySelector(".field-error")).toBeNull();
  });

  it("a blocker row opens the related card with the panel's callbacks (P2-FIX-06)", async () => {
    const session = sessionWith("edit", [B]);
    const onCardGone = vi.fn();
    openCardPanel(session, CARD_ID, { returnFocus: document.body, onCardGone });
    const root = mount(session);

    (root.querySelector(".dep-card.dep-blocker") as HTMLElement).click(); // opens Beta
    await flush();
    expect(document.querySelector(".card-panel-title")?.textContent).toBe("Beta");

    // The related panel kept the caller's callback: a delete by someone else reports it.
    delete session.state.cards[B];
    session.notify();
    await flush();
    expect(onCardGone).toHaveBeenCalledTimes(1);
  });
});
describe("Find a card keeps its field while the list follows the text", () => {
  it("typing and the arrow keys never replace the field (an input method would lose its conversion)", async () => {
    const session = sessionWith("edit", []);
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    const field = root.querySelector(".dep-filter") as HTMLInputElement;
    field.value = "et";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector(".dep-filter")).toBe(field);
    const titles = (): Array<string | null | undefined> => Array.from(root.querySelectorAll(".dep-option .dep-title")).map((e) => e.textContent);
    expect(titles()).toEqual(["Beta"]);
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(root.querySelector(".dep-filter")).toBe(field);
    expect(field.getAttribute("aria-activedescendant")).toBe("dep-option-0");
    expect(root.querySelector("#dep-option-0")?.getAttribute("aria-selected")).toBe("true");
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(session.state.cards[CARD_ID]?.blockedBy).toEqual([B]);
  });
});

describe("the chosen card of Find a card (P2-FIX-52)", () => {
  const press = (root: HTMLElement, key: string): void =>
    void root.querySelector(".dep-filter")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const chosen = (root: HTMLElement): string | null =>
    root.querySelector('.dep-option[aria-selected="true"] .dep-title')?.textContent ?? null;

  it("stays on its card when the list changes, and is dropped with it", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    press(root, "ArrowDown");
    press(root, "ArrowDown");
    expect(chosen(root)).toBe("Gamma");
    // Someone else archives Beta: Gamma is now the first option and stays the chosen one.
    session.state.cards[B]!.archived = true;
    session.notify({ kind: "state" });
    expect(chosen(root)).toBe("Gamma");
    expect(root.querySelector(".dep-filter")?.getAttribute("aria-activedescendant")).toBe("dep-option-0");
    // Then Gamma: Delta takes its place in the list and is not chosen for the person.
    session.state.cards[C]!.archived = true;
    session.notify({ kind: "state" });
    expect(chosen(root)).toBeNull();
    press(root, "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".dep-picker")).not.toBeNull();
  });

  it("is dropped when it would create a cycle by now", async () => {
    const session = sessionWith();
    const root = mount(session);
    (root.querySelector(".dep-add") as HTMLElement).click();
    press(root, "ArrowDown");
    expect(chosen(root)).toBe("Beta");
    session.state.cards[B]!.blockedBy = [CARD_ID];
    session.notify({ kind: "state" });
    expect(chosen(root)).toBeNull();
  });
});
