import { afterEach, describe, expect, it, vi } from "vitest";
import { renderLabelsSection } from "./labels";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
import type { Envelope, Payload } from "../../model/types";
import type { Label } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { h } from "../../ui/dom";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

const CARD_ID = "card0000001";
const L1 = "label000001";
const L2 = "label000002";
const L3 = "label000003";

function sessionWith(labels: string[], roomLabels: Record<string, Label>, role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.labels = { ...roomLabels };
  state.cards = { [CARD_ID]: makeCard({ title: "First", columnId: "colA", labels: [...labels] }) };
  return makeFakeSession(state, role) as FakeSession;
}

function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? "AAAAAAAAAAA", at: 1000, data };
      const env: Envelope = { seq: (session.state.lastSeq ?? 0) + 1, id: res.id, actor: `link:${session.role}`, ts: Date.now(), blob: "" };
      session.state = apply(session.state, env, payload).state;
      session.notify({ kind: "state" });
    }
    return res;
  });
}

function mount(session: FakeSession, manage = vi.fn()): HTMLElement {
  wireOptimistic(session);
  const ctx = buildSectionContext(session, CARD_ID);
  if (ctx === null) throw new Error("no card");
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderLabelsSection(next));
  };
  setPanelHost({ rerender, openLabelManager: manage });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderLabelsSection(ctx));
  return root;
}

const unsubs: Array<() => void> = [];

afterEach(() => {
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

const ROOM: Record<string, Label> = { [L1]: { name: "Bug", color: "red" }, [L2]: { name: "ui", color: "blue" }, [L3]: { name: "a-Long_name", color: "teal" } };

describe("renderLabelsSection", () => {
  it("shows the card's label chips in card order", () => {
    const root = mount(sessionWith([L2, L1], ROOM));
    expect(root.querySelector("h3")?.textContent).toBe("Labels");
    expect(Array.from(root.querySelectorAll(".label-chip")).map((el) => el.textContent)).toEqual(["ui", "Bug"]);
    expect(root.textContent).not.toContain("No labels.");
  });

  it("empty → No labels.", () => {
    const root = mount(sessionWith([], ROOM));
    expect(root.textContent).toContain("No labels.");
  });

  it("the picker lists sortedLabels and Manage labels opens the manager", () => {
    const manage = vi.fn();
    const root = mount(sessionWith([], ROOM), manage);
    (root.querySelector(".label-edit") as HTMLElement).click();
    const names = Array.from(root.querySelectorAll(".label-option .label-chip")).map((el) => el.textContent);
    expect(names).toEqual(["a-Long_name", "Bug", "ui"]); // sortedLabels order
    (root.querySelector(".label-manage") as HTMLElement).click();
    expect(manage).toHaveBeenCalled();
  });

  it("a room without labels: the picker says so and offers “Create a label” (P2-FIX-35)", () => {
    const manage = vi.fn();
    const root = mount(sessionWith([], {}), manage);
    (root.querySelector(".label-edit") as HTMLElement).click();
    // No empty box: nothing can be ticked.
    expect(root.querySelector(".label-picker")).toBeNull();
    expect(root.querySelector(".label-picker-empty")?.textContent).toBe("No labels yet.");
    const create = root.querySelector(".label-manage") as HTMLButtonElement;
    expect(create.textContent).toBe("Create a label");
    expect(document.activeElement).toBe(create); // the picker opened: its one control has the focus
    create.click();
    expect(manage).toHaveBeenCalledTimes(1);
  });

  it("a room with labels keeps “Manage labels” and shows no empty note", () => {
    const root = mount(sessionWith([], ROOM));
    (root.querySelector(".label-edit") as HTMLElement).click();
    expect(root.querySelector(".label-manage")?.textContent).toBe("Manage labels");
    expect(root.querySelector(".label-picker-empty")).toBeNull();
    expect(root.querySelectorAll(".label-picker .label-option")).toHaveLength(3);
    expect(document.activeElement).toBe(root.querySelector(".label-check"));
  });

  it("Escape on the manage button closes the picker, not the card", () => {
    const root = mount(sessionWith([], {}));
    (root.querySelector(".label-edit") as HTMLElement).click();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    (root.querySelector(".label-manage") as HTMLElement).dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(root.querySelector(".label-manage")).toBeNull();
    expect(root.querySelector(".label-edit")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(root.querySelector(".label-edit"));
    // Another key is left alone.
    (root.querySelector(".label-edit") as HTMLElement).click();
    const other = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    (root.querySelector(".label-manage") as HTMLElement).dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
    expect(root.querySelector(".label-manage")).not.toBeNull();
  });

  it("toggling sends card.labeled and card.unlabeled at once and the state follows", async () => {
    const s = sessionWith([], ROOM);
    const root = mount(s);
    (root.querySelector(".label-edit") as HTMLElement).click();
    const box = root.querySelector<HTMLInputElement>(".label-check");
    box!.checked = true;
    box!.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(s.send).toHaveBeenCalledWith("card.labeled", { cardId: CARD_ID, labelId: L3 });
    expect(s.state.cards[CARD_ID]?.labels).toEqual([L3]);

    const again = root.querySelector<HTMLInputElement>(".label-check");
    expect(again?.checked).toBe(true); // matches the new state
    again!.checked = false;
    again!.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(s.send).toHaveBeenCalledWith("card.unlabeled", { cardId: CARD_ID, labelId: L3 });
    expect(s.state.cards[CARD_ID]?.labels).toEqual([]);
  });

  it("Escape closes the picker, keeps the panel and returns the focus to Edit labels", () => {
    const root = mount(sessionWith([], ROOM));
    (root.querySelector(".label-edit") as HTMLElement).click();
    const box = root.querySelector<HTMLInputElement>(".label-check");
    box!.focus();
    box!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(root.querySelector(".label-picker")).toBeNull();
    expect(document.activeElement?.classList.contains("label-edit")).toBe(true);
  });

  it("not editable (view role): chips only, no Edit labels button", () => {
    const root = mount(sessionWith([L1], ROOM, "view"));
    expect(root.querySelectorAll(".label-chip").length).toBe(1);
    expect(root.querySelector(".label-edit")).toBeNull();
    expect(root.querySelectorAll("button").length).toBe(0);
  });
});
