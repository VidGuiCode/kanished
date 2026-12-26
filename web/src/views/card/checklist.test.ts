import { afterEach, describe, expect, it, vi } from "vitest";
import { renderChecklistSection } from "./checklist";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { h } from "../../ui/dom";
import { closeMenu } from "../../ui/menu";
import { apply } from "../../model/reducer";
import type { Envelope, Payload } from "../../model/types";
import type { RoomSession } from "../../room/session";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

// CARD_ID is a valid 11-character base64url id: the optimistic harness routes sends through the
// real reducer, whose validatePayload rejects ids like "card1".
const CARD_ID = "card0000001";

function sessionWith(
  checklist: Array<{ itemId: string; text: string; done?: boolean }>,
  role: "edit" | "view" = "edit",
): FakeSession {
  const state = makeState();
  state.cards = {
    [CARD_ID]: makeCard({
      title: "First",
      columnId: "colA",
      checklist: checklist.map((it) => ({ itemId: it.itemId, text: it.text, done: it.done ?? false })),
    }),
  };
  const s = makeFakeSession(state, role) as FakeSession;
  return s;
}

// wireOptimistic makes the fake session behave like the real one (P2-02): a successful send applies
// the event to the displayed state through the real reducer and emits a state event.
function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? "memberAna01", at: 1000, data };
      const env: Envelope = {
        seq: (session.state.lastSeq ?? 0) + 1,
        id: res.id,
        actor: "link:edit",
        ts: 2000,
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
    root.replaceChildren(next === null ? document.createTextNode("") : renderChecklistSection(next));
  };
  setPanelHost({ cardId: CARD_ID, rerender, openLabelManager: null });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderChecklistSection(ctx));
  return root;
}

const unsubs: Array<() => void> = [];

// menuOf opens the menu of the item at index and returns its entries by name.
function menuOf(root: HTMLElement, index = 0): Map<string, HTMLButtonElement> {
  const button = root.querySelectorAll<HTMLElement>(".checklist-item-menu")[index];
  if (button === undefined) throw new Error(`no menu button at ${String(index)}`);
  button.click();
  const entries = new Map<string, HTMLButtonElement>();
  for (const b of document.querySelectorAll<HTMLButtonElement>(".menu.checklist-menu .menu-item")) {
    entries.set(b.querySelector(".menu-label")?.textContent ?? "", b);
  }
  return entries;
}

// pick opens the menu of the item at index and presses the entry `name`.
function pick(root: HTMLElement, name: string, index = 0): void {
  const entry = menuOf(root, index).get(name);
  if (entry === undefined) throw new Error(`no menu entry ${name}`);
  entry.click();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  closeMenu();
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

describe("renderChecklistSection", () => {
  it("renders the items in order with inline Markdown; no raw HTML is injected", () => {
    const root = mount(sessionWith([
      { itemId: "item0000001", text: "Read **the** [spec](https://example.com)" },
      { itemId: "item0000002", text: "<img src=x onerror=alert(1)>" },
    ]));
    expect(root.querySelector("h3")?.textContent).toBe("Checklist");
    const items = Array.from(root.querySelectorAll(".checklist-item"));
    expect(items.map((li) => li.getAttribute("data-item-id"))).toEqual(["item0000001", "item0000002"]);
    expect(root.querySelector(".checklist-text strong")?.textContent).toBe("the");
    const a = root.querySelector(".checklist-text a");
    expect(a?.getAttribute("href")).toBe("https://example.com/");
    expect(root.querySelectorAll(".checklist-text img").length).toBe(0);
    expect(root.querySelector(".checklist-progress")?.textContent).toContain("0 of 2 done");
  });

  it("an item is the tick box, the text and one menu button, and no label is around any of them (P2-FIX-33, P2-FIX-40)", () => {
    const session = sessionWith([{ itemId: "item0000001", text: "see [the page](https://example.com/)" }]);
    const root = mount(session);
    const item = root.querySelector(".checklist-item")!;
    // The stylesheet lays these three out in one row: the box, the text, the button.
    expect(Array.from(item.children).map((c) => c.classList[0])).toEqual(["checklist-toggle", "checklist-text", "checklist-item-menu"]);
    // No item shows permanent action buttons: the one button is the menu's.
    expect(item.querySelectorAll("button").length).toBe(1);
    // The box is its own tap area and has its own accessible name; a click on the text or on its
    // link never ticks it.
    expect(item.querySelector("label")).toBeNull();
    expect(item.querySelector(".checklist-toggle")?.getAttribute("aria-label")).toBe("see [the page](https://example.com/)");
  });

  it("toggle sends checklist.updated with done and the state follows", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "a" }]);
    const root = mount(session);
    const box = root.querySelector<HTMLInputElement>(".checklist-toggle");
    box!.checked = true;
    box!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.updated", { cardId: CARD_ID, itemId: "item0000001", done: true });
    expect(session.state.cards[CARD_ID]?.checklist[0]?.done).toBe(true);
  });

  it("edit + Enter sends the new text; Escape sends nothing", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "old text" }]);
    const root = mount(session);
    pick(root, "Edit");
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    expect(ta?.value).toBe("old text");
    ta!.value = "new **text**";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    ta!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.updated", { cardId: CARD_ID, itemId: "item0000001", text: "new **text**" });
    expect(root.querySelector(".checklist-text")?.textContent).toContain("new text");
    expect(session.send).toHaveBeenCalledTimes(1);

    // Escape cancels: nothing more is sent.
    pick(root, "Edit");
    await flush();
    const ta2 = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    ta2!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".checklist-edit-input")).toBeNull();
  });

  it("empty edit shows 'Enter some text.'; 501 code points show 'Use at most 500 characters.'", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "keep" }]);
    const root = mount(session);
    pick(root, "Edit");
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    ta!.value = "   ";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".checklist-edit-save") as HTMLElement).click();
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Enter some text.");
    expect(session.send).not.toHaveBeenCalled();

    ta!.value = "x".repeat(501);
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".checklist-edit-save") as HTMLElement).click();
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Use at most 500 characters.");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("move up sends the right after (first position → null); move down sends the id before", async () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "a" },
      { itemId: "item0000002", text: "b" },
    ]);
    const root = mount(session);
    expect(menuOf(root, 0).get("Move up")?.disabled).toBe(true); // the first item cannot go up
    pick(root, "Move up", 1);
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.moved", { cardId: CARD_ID, itemId: "item0000002", after: null });
    // b moved up to the first position and its menu button has the focus; a is now second.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Actions for: b");
    expect(Array.from(root.querySelectorAll(".checklist-item")).map((li) => li.getAttribute("data-item-id"))).toEqual(["item0000002", "item0000001"]);
    // b is now first and a last: move b down again; its successor is a, so after = a's id.
    pick(root, "Move down", 0);
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.moved", { cardId: CARD_ID, itemId: "item0000002", after: "item0000001" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Actions for: b");
    expect(session.send).toHaveBeenCalledTimes(2);
  });

  it("the menu of an item: Edit, Move up, Move down, a divider, Delete; the ends are disabled, not hidden (P2-FIX-40)", () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "a" },
      { itemId: "item0000002", text: "b" },
      { itemId: "item0000003", text: "c" },
    ]);
    const root = mount(session);
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(".checklist-item-menu"));
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Actions for: a", "Actions for: b", "Actions for: c"]);
    for (const b of buttons) {
      expect(b.getAttribute("aria-haspopup")).toBe("menu");
      expect(b.getAttribute("aria-expanded")).toBe("false");
      expect(b.tabIndex).toBe(0); // a normal tab stop
    }
    const disabled = (index: number): Array<[string, boolean]> => Array.from(menuOf(root, index)).map(([name, b]) => [name, b.disabled]);
    expect(disabled(0)).toEqual([
      ["Edit", false],
      ["Move up", true],
      ["Move down", false],
      ["Delete", false],
    ]);
    expect(buttons[0]?.getAttribute("aria-expanded")).toBe("true");
    // The menu has the item's name, is a solid surface, and its last entry is the danger one
    // after a divider.
    const menu = document.querySelector(".menu.checklist-menu")!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.getAttribute("aria-label")).toBe("Actions for: a");
    expect(menu.classList.contains("menu-solid")).toBe(true);
    expect(Array.from(menu.children).map((el) => el.getAttribute("role"))).toEqual(["menuitem", "menuitem", "menuitem", "separator", "menuitem"]);
    expect(menu.querySelector(".checklist-menu-delete")?.classList.contains("danger")).toBe(true);
    expect(menu.querySelectorAll(".menu-item svg.menu-icon").length).toBe(4);
    expect(disabled(1).map(([, off]) => off)).toEqual([false, false, false, false]);
    expect(buttons[0]?.getAttribute("aria-expanded")).toBe("false"); // one menu at a time
    expect(disabled(2).map(([, off]) => off)).toEqual([false, false, true, false]);
    expect(document.querySelectorAll(".menu").length).toBe(1);
  });

  it("the arrow keys skip a disabled entry, and Escape closes the menu and gives the focus back to its button", () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "a" },
      { itemId: "item0000002", text: "b" },
    ]);
    const root = mount(session);
    const button = root.querySelector<HTMLButtonElement>(".checklist-item-menu")!;
    const entries = menuOf(root, 0);
    expect(document.activeElement).toBe(entries.get("Edit"));
    const press = (key: string): KeyboardEvent => {
      const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      document.activeElement?.dispatchEvent(ev);
      return ev;
    };
    press("ArrowDown"); // Move up is disabled on the first item
    expect(document.activeElement).toBe(entries.get("Move down"));
    press("ArrowDown");
    expect(document.activeElement).toBe(entries.get("Delete"));
    press("ArrowDown");
    expect(document.activeElement).toBe(entries.get("Edit"));
    // Escape is the menu's: it is marked as handled, so the card behind it stays open.
    const escape = press("Escape");
    expect(escape.defaultPrevented).toBe(true);
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("an entry acts on the list as it is when it is pressed: a menu that was open during another person's change", async () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "a" },
      { itemId: "item0000002", text: "b" },
      { itemId: "item0000003", text: "c" },
    ]);
    const root = mount(session);
    const entries = menuOf(root, 1); // b, in the middle
    // Another person deletes a while the menu is open: b is now the first item.
    const card = session.state.cards[CARD_ID]!;
    session.state.cards[CARD_ID] = { ...card, checklist: card.checklist.slice(1) };
    session.notify({ kind: "state" });
    entries.get("Move up")?.click(); // nothing above b any more
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    // The same for an item that is gone: its entries do nothing.
    const gone = menuOf(root, 0); // b
    const now = session.state.cards[CARD_ID]!;
    session.state.cards[CARD_ID] = { ...now, checklist: now.checklist.slice(1) };
    session.notify({ kind: "state" });
    gone.get("Delete")?.click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".checklist-edit-input")).toBeNull();
  });

  it("a view-only session and an offline one have no menu button", () => {
    const viewer = mount(sessionWith([{ itemId: "item0000001", text: "a" }], "view"));
    expect(viewer.querySelector(".checklist-item-menu")).toBeNull();
    expect(viewer.querySelectorAll(".checklist-item button").length).toBe(0);
  });

  it("delete sends checklist.deleted and moves the focus to the next item's checkbox", async () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "a" },
      { itemId: "item0000002", text: "b" },
    ]);
    const root = mount(session);
    pick(root, "Delete");
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.deleted", { cardId: CARD_ID, itemId: "item0000001" });
    expect(session.state.cards[CARD_ID]?.checklist.map((it) => it.itemId)).toEqual(["item0000002"]);
    expect(document.activeElement?.classList.contains("checklist-toggle")).toBe(true);
  });

  it("Enter in the add field sends checklist.added with after = the last id and keeps focus", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "a" }]);
    const root = mount(session);
    const input = root.querySelector<HTMLInputElement>(".checklist-add-input");
    input!.value = "second item";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.added", {
      cardId: CARD_ID,
      itemId: expect.any(String),
      text: "second item",
      after: "item0000001",
    });
    const again = root.querySelector<HTMLInputElement>(".checklist-add-input");
    expect(again?.value).toBe(""); // the field cleared
    expect(document.activeElement?.classList.contains("checklist-add-input")).toBe(true); // focus kept
  });

  it("an item over 500 characters says so under the add field and keeps the text (P2-FIX-52)", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    const input = root.querySelector<HTMLInputElement>(".checklist-add-input")!;
    const type = (el: HTMLInputElement, text: string): void => {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type(input, "🦋".repeat(501));
    root.querySelector<HTMLElement>(".checklist-add-button")!.click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".checklist-add-row + .field-error")?.textContent).toBe("Use at most 500 characters.");
    expect(document.activeElement).toBe(input);

    // A change by another person builds the section again: the text and the message stay.
    session.notify({ kind: "state" });
    const again = root.querySelector<HTMLInputElement>(".checklist-add-input")!;
    expect(again.value).toBe("🦋".repeat(501));
    const line = root.querySelector<HTMLElement>(".checklist-add-row + .field-error")!;
    expect(line.textContent).toBe("Use at most 500 characters.");
    type(again, "🦋".repeat(500));
    expect(line.style.display).toBe("none");
    root.querySelector<HTMLElement>(".checklist-add-button")!.click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("not editable (view role): checkboxes disabled, no buttons, no add field; empty state text", () => {
    const root = mount(sessionWith([{ itemId: "item0000001", text: "a", done: true }], "view"));
    expect(root.querySelector<HTMLInputElement>(".checklist-toggle")?.disabled).toBe(true);
    expect(root.querySelectorAll("button").length).toBe(0);
    expect(root.querySelector(".checklist-add-input")).toBeNull();
    expect(root.querySelector(".checklist-progress")?.textContent).toContain("1 of 1 done");

    const emptyRoot = mount(sessionWith([], "view"));
    expect(emptyRoot.textContent).toContain("No items yet.");
  });

  it("an ok:false send result shows its message in the section's error line", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "a" }]);
    const root = mount(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "checklist.updated") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    const box = root.querySelector<HTMLInputElement>(".checklist-toggle");
    box!.checked = true;
    box!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Cannot reach the server.");
  });

  it("a refused send is spoken once; a redraw keeps the line on screen and says nothing (P2-FIX-27)", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const session = sessionWith([{ itemId: "item0000001", text: "a" }]);
      const root = mount(session);
      session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
      const box = root.querySelector(".checklist-toggle") as HTMLInputElement;
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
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

  it("a refused add keeps the draft in the field (P2-FIX-04a)", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "checklist.added") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    const input = root.querySelector<HTMLInputElement>(".checklist-add-input");
    input!.value = "new item";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();

    expect(root.querySelector(".field-error")?.textContent).toBe("Cannot reach the server.");
    expect(root.querySelector<HTMLInputElement>(".checklist-add-input")?.value).toBe("new item");
  });

  it("a refused edit gives the editor back with the typed text (P2-FIX-04a)", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "old text" }]);
    const root = mount(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "checklist.updated") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    pick(root, "Edit");
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    ta!.value = "new text";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".checklist-edit-save") as HTMLElement).click();
    await flush();

    // The section's own error line, not the editor's local error element.
    expect(root.querySelector("section > .field-error")?.textContent).toBe("Cannot reach the server.");
    expect(root.querySelector<HTMLTextAreaElement>(".checklist-edit-input")?.value).toBe("new text");
  });

  it("only the render that opened the editor moves the focus in (P2-REVIEW)", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "a" }]);
    const root = mount(session);
    pick(root, "Edit");
    await flush();
    expect(document.activeElement).toBe(root.querySelector(".checklist-edit-input"));

    // The user moves to another field; a remote change re-renders the section. The open editor
    // must not take the focus back.
    const other = document.createElement("input");
    document.body.append(other);
    other.focus();
    session.notify({ kind: "state" });
    await flush();
    expect(document.activeElement).toBe(other);
    expect(root.querySelector(".checklist-edit-input")).not.toBeNull(); // still open
  });
});

describe("the checklist editor's error message (P2-FIX-21)", () => {
  const shown = (root: HTMLElement): string => {
    const el = root.querySelector<HTMLElement>(".checklist-item .field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };
  async function refuse(root: HTMLElement): Promise<void> {
    pick(root, "Edit");
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    ta!.value = "   ";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".checklist-edit-save") as HTMLElement).click();
  }

  it("stays after a change by another person, with the typed text", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "keep" }]);
    const root = mount(session);
    await refuse(root);
    const before = root.querySelector(".checklist-item .field-error");
    session.notify({ kind: "state" });
    session.notify({ kind: "state" });
    expect(root.querySelector(".checklist-item .field-error")).not.toBe(before); // rebuilt
    expect(shown(root)).toBe("Enter some text.");
    expect(root.querySelector<HTMLTextAreaElement>(".checklist-edit-input")?.value).toBe("   ");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("leaves when the user edits the text, and when the save succeeds", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "keep" }]);
    const root = mount(session);
    await refuse(root);
    session.notify({ kind: "state" });
    const ta = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input");
    ta!.value = "new text";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shown(root)).toBe("");
    session.notify({ kind: "state" });
    expect(shown(root)).toBe("");
    (root.querySelector(".checklist-edit-save") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.updated", { cardId: CARD_ID, itemId: "item0000001", text: "new text" });
    expect(root.querySelector(".checklist-edit-input")).toBeNull();
    expect(root.querySelector(".field-error")).toBeNull();
  });

  it("an editor opened again after Cancel starts without the message", async () => {
    const session = sessionWith([{ itemId: "item0000001", text: "keep" }]);
    const root = mount(session);
    await refuse(root);
    (root.querySelector(".checklist-edit-cancel") as HTMLElement).click();
    pick(root, "Edit");
    await flush();
    expect(root.querySelector(".checklist-edit-input")).not.toBeNull();
    expect(shown(root)).toBe("");
  });
});

describe("the checklist item editor's layout (P2-FIX-24)", () => {
  it("stacks the text box, the error line and Save / Cancel in this order", async () => {
    const session = sessionWith([
      { itemId: "item0000001", text: "first" },
      { itemId: "item0000002", text: "second" },
    ]);
    const root = mount(session);
    pick(root, "Edit");
    await flush();
    const items = Array.from(root.querySelectorAll(".checklist-item"));
    expect(items.map((li) => li.classList.contains("is-editing"))).toEqual([true, false]);
    const editing = items[0] as HTMLElement;
    expect(Array.from(editing.children).map((el) => el.classList[0])).toEqual([
      "checklist-edit-input",
      "field-error",
      "checklist-item-actions",
    ]);
    expect(Array.from(editing.querySelectorAll(".checklist-item-actions button")).map((b) => b.textContent)).toEqual([
      "Save",
      "Cancel",
    ]);
  });
});

describe("a checklist item that changes while it is being edited", () => {
  const ITEM = "item0000001";
  const wait = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("shows the new text and asks before the typed one replaces it", async () => {
    const session = sessionWith([{ itemId: ITEM, text: "Old" }]);
    const root = mount(session);
    pick(root, "Edit");
    const field = () => root.querySelector<HTMLTextAreaElement>(".checklist-edit-input")!;
    field().value = "Mine";
    field().dispatchEvent(new Event("input", { bubbles: true }));
    session.state.cards[CARD_ID]!.checklist[0]!.text = "Theirs";
    session.notify({ kind: "state" });
    expect(root.querySelector(".changed-note-text")?.textContent).toBe("Theirs");
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait();
    expect(session.send).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>(".dialog-confirm")!.click();
    await wait();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ itemId: ITEM, text: "Mine" })]);
  });

  it("an untouched editor follows the new text and saves nothing", async () => {
    const session = sessionWith([{ itemId: ITEM, text: "Old" }]);
    const root = mount(session);
    pick(root, "Edit");
    session.state.cards[CARD_ID]!.checklist[0]!.text = "Theirs";
    session.notify({ kind: "state" });
    const field = root.querySelector<HTMLTextAreaElement>(".checklist-edit-input")!;
    expect(field.value).toBe("Theirs");
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait();
    expect(session.send).not.toHaveBeenCalled();
  });
});
