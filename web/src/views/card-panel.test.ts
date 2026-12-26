import { afterEach, describe, expect, it, vi } from "vitest";
import { openCardPanel, openRelatedCard } from "./card-panel";
import { makeCard, makeFakeSession, makeState } from "../testutil/fakes";
import { messageFor } from "../api/messages";
import { rebuilding } from "../ui/focus-keep";
import { closeAllDialogs } from "../ui/dialog";
import { closeMenu } from "../ui/menu";
import { takeLostDrafts } from "./unsaved-text";

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function key(el: Element, k: string): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
}

// refuseNext makes the next send fail locally with the given code (P2-FIX-04a: a refused save).
function refuseNext(session: { send: unknown }, code: "offline" | "no_member" | "ignored"): void {
  (session.send as { mockResolvedValueOnce: (v: unknown) => void }).mockResolvedValueOnce({
    ok: false,
    code,
    message: messageFor(code),
  });
}

function setup(role: "owner" | "edit" | "view" = "edit", cardOver: Partial<ReturnType<typeof makeCard>> = {}) {
  const state = makeState();
  state.cards.card1 = makeCard({ title: "First", description: "**bold** and [docs](https://example.com)", ...cardOver });
  const session = makeFakeSession(state, role);
  const returnFocus = document.createElement("button");
  document.body.append(returnFocus);
  const onCardGone = vi.fn();
  const onClose = vi.fn();
  return { session, state, returnFocus, onCardGone, onClose };
}

describe("openCardPanel", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it.each([
    ["comment-add-input", "comment-add-button", "A comment"],
    ["link-url-input", "link-add-button", "https://example.com"],
    ["checklist-add-input", "checklist-add-button", "One item"],
  ])("duplicate clicks on %s send once and a refusal lets the user retry", async (field, button, text) => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    document.querySelector<HTMLElement>(".link-open")?.click(); // the link fields stand behind it
    refuseNext(session, "offline");
    const input = () => document.querySelector<HTMLInputElement>("." + field)!;
    const add = () => document.querySelector<HTMLButtonElement>("." + button)!;
    input().value = text;
    add().click();
    add().click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(input().value).toBe(text);
    add().click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(2);
    expect(input().value).toBe("");
  });

  it("opens with the title, column name and the rendered Markdown description", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel");
    expect(panel?.getAttribute("role")).toBe("dialog");
    expect(panel?.querySelector(".card-panel-title")?.textContent).toBe("First");
    expect(panel?.querySelector(".card-panel-column")?.textContent).toBe("In To do");
    const md = panel?.querySelector(".md");
    expect(md?.querySelector("strong")?.textContent).toBe("bold");
    const a = md?.querySelector("a");
    expect(a?.getAttribute("href")).toBe("https://example.com/");
    expect(a?.getAttribute("target")).toBe("_blank");
  });

  it("XSS in the description renders as text", () => {
    const { session, returnFocus } = setup("edit", { description: "<img src=x onerror=alert(1)>" });
    openCardPanel(session, "card1", { returnFocus });
    const md = document.querySelector(".md");
    expect(md?.querySelector("img")).toBeNull();
    expect(md?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("edit title saves card.updated with the new title", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    input.value = "Renamed";
    key(input, "Enter");
    await flush();
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("card.updated");
    expect(data).toEqual({ cardId: "card1", title: "Renamed" });
  });

  it("the panel is named by the card title, also while the title is edited (P2-REVIEW)", () => {
    const { session, returnFocus } = setup("edit", { title: "Fix login" });
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    expect(panel.querySelector(".card-panel-title")?.textContent).toBe("Fix login");
    expect(panel.getAttribute("aria-label")).toBe("Fix login");

    // The editor replaces the h2 aria-labelledby points at: the label still names the panel.
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    expect(document.querySelector(".card-panel-title")).toBeNull();
    expect(document.querySelector(".card-panel-title-input")).not.toBeNull();
    expect(panel.getAttribute("aria-label")).toBe("Fix login");
  });

  it("edit description: save sends card.updated, cancel sends nothing, too long is refused", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    const ta = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    ta.value = "new **text**";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".card-panel-save") as HTMLElement).click();
    await flush();
    const [, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(data).toEqual({ cardId: "card1", description: "new **text**" });
    session.notify(); // the real session re-renders after load

    // cancel
    session.send.mockClear();
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    (document.querySelector(".card-panel-cancel") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();

    // too long
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    const ta2 = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    ta2.value = "x".repeat(20_001);
    ta2.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".card-panel-save") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".card-panel .field-error")?.textContent).toContain("too long");
  });

  it("empty description shows 'Add a description' which opens the editor", () => {
    const { session, returnFocus } = setup("edit", { description: "" });
    openCardPanel(session, "card1", { returnFocus });
    const add = document.querySelector(".card-panel-add-desc") as HTMLElement;
    expect(add.textContent).toBe("Add a description");
    add.click();
    expect(document.querySelector(".card-panel-desc-input")).not.toBeNull();
  });

  it("delete card asks for confirmation, then sends card.deleted and closes", async () => {
    const { session, returnFocus, onClose } = setup();
    openCardPanel(session, "card1", { returnFocus, onClose });
    (document.querySelector(".card-panel-delete") as HTMLElement).click();
    await flush();
    const dialog = document.querySelector(".dialog-backdrop");
    expect(dialog?.textContent).toContain("“First” will be deleted for everyone.");
    (dialog?.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("card.deleted");
    expect(data).toEqual({ cardId: "card1" });
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(onClose).toHaveBeenCalled();
  });

  it("is a modal drawer: a click on its backdrop closes it like Close does and returns the focus (P2-FIX-30)", () => {
    const { session, returnFocus, onClose } = setup();
    returnFocus.focus();
    openCardPanel(session, "card1", { returnFocus, onClose });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    expect(panel.getAttribute("aria-modal")).toBe("true");
    // The page under the panel is inert while it is open.
    expect(returnFocus.hasAttribute("inert")).toBe(true);
    const backdrop = panel.previousElementSibling as HTMLElement;
    expect(backdrop.className).toBe("drawer-backdrop");

    backdrop.click();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.querySelector(".drawer-backdrop")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    // The opener is usable again by the time the focus goes back to it.
    expect(returnFocus.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(returnFocus);
  });

  it("opening another card replaces the panel and leaves one backdrop (P2-FIX-30)", () => {
    const { session, state, returnFocus } = setup();
    state.cards.card2 = makeCard({ title: "Second" });
    openCardPanel(session, "card1", { returnFocus });
    openCardPanel(session, "card2", { returnFocus });
    expect(document.querySelectorAll(".card-panel")).toHaveLength(1);
    expect(document.querySelectorAll(".drawer-backdrop")).toHaveLength(1);
    expect(document.querySelector(".card-panel-title")?.textContent).toBe("Second");
  });

  it("Escape closes and returns focus", () => {
    const { session, returnFocus } = setup();
    returnFocus.focus();
    openCardPanel(session, "card1", { returnFocus });
    key(document.querySelector(".card-panel") as HTMLElement, "Escape");
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.activeElement).toBe(returnFocus);
  });

  it("closes and calls onCardGone when the card disappears from the state", () => {
    const { session, state, returnFocus, onCardGone } = setup();
    openCardPanel(session, "card1", { returnFocus, onCardGone });
    expect(document.querySelector(".card-panel")).not.toBeNull();
    delete state.cards.card1;
    session.notify();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(onCardGone).toHaveBeenCalled();
  });

  it("view role is read-only: no edit or delete controls, no inputs anywhere in the panel (P2-05)", () => {
    const { session, returnFocus } = setup("view");
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel");
    expect(panel?.querySelector("input")).toBeNull();
    expect(panel?.querySelector("textarea")).toBeNull();
    expect(document.querySelector(".card-panel-edit-title")).toBeNull();
    expect(document.querySelector(".card-panel-edit-desc")).toBeNull();
    expect(document.querySelector(".card-panel-add-desc")).toBeNull();
    expect(document.querySelector(".card-panel-delete")).toBeNull();
    expect(document.querySelector(".md strong")).not.toBeNull(); // description still rendered
  });

  it("Archive sends card.archived, closes the panel and focuses the column's next tile", async () => {
    const { session, returnFocus } = setup();
    // A minimal board DOM so the focus target exists: colA with card2's tile.
    const col = document.createElement("section");
    col.className = "column";
    col.setAttribute("data-column-id", "colA");
    const tile = document.createElement("button");
    tile.className = "card";
    tile.textContent = "Second";
    col.append(tile);
    document.body.append(col);
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-archive") as HTMLElement).click();
    await flush();
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("card.archived");
    expect(data).toEqual({ cardId: "card1" });
    expect(document.querySelector(".card-panel")).toBeNull(); // the panel closed
    expect(document.activeElement).toBe(tile); // the next tile took the focus
    // The card is gone from the board: a toast offers the way back (P2-FIX-34).
    expect(document.querySelector(".toast .toast-text")?.textContent).toBe("Card archived");
    session.state.cards.card1!.archived = true; // the fake session does not apply what it sends
    (document.querySelector(".toast .toast-action") as HTMLElement).click();
    await flush();
    expect(session.send.mock.calls[1]).toEqual(["card.restored", { cardId: "card1" }]);
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("a refused Archive keeps the panel open and offers no Undo (P2-FIX-34)", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    refuseNext(session, "offline");
    (document.querySelector(".card-panel-archive") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".card-panel")).not.toBeNull();
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("an archived card shows the banner; Restore sends card.restored and the panel stays open", async () => {
    const { session, state, returnFocus } = setup("edit", { archived: true });
    openCardPanel(session, "card1", { returnFocus });
    expect(document.querySelector(".archived-banner")?.textContent).toContain("This card is archived.");
    expect(document.querySelector(".archived-banner-restore")).not.toBeNull();
    (document.querySelector(".archived-banner-restore") as HTMLElement).click();
    await flush();
    const [rtype, rdata] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(rtype).toBe("card.restored");
    expect(rdata).toEqual({ cardId: "card1" });
    expect(document.querySelector(".card-panel")).not.toBeNull(); // the panel stays open
    // The applied event re-renders the panel (the real session applies optimistic state).
    state.cards.card1!.archived = false;
    session.notify({ kind: "state" });
    expect(document.querySelector(".archived-banner")).toBeNull(); // the banner is gone
  });

  it("Restore asks again when the card's column is gone by the time the question is answered (P2-FIX-58)", async () => {
    const { session, state, returnFocus } = setup("edit", { archived: true, columnId: "colB" });
    state.columns = [
      { columnId: "colA", title: "To do", done: false, limit: 1, cards: ["card2"] },
      { columnId: "colB", title: "Doing", done: false, limit: 1, cards: ["card3"] },
    ];
    state.cards.card3 = makeCard({ title: "Third", columnId: "colB" });
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".archived-banner-restore") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog")?.textContent).toContain("“Doing” already has 1 of 1 card");
    state.columns = state.columns.slice(0, 1);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")?.textContent).toContain("“To do” already has 1 of 1 card");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send.mock.calls[0]?.slice(0, 2)).toEqual(["card.restored", { cardId: "card1" }]);
  });

  it("the archived banner on a view link has no Restore, and no Archive on any card", () => {
    const { session, returnFocus } = setup("view", { archived: true });
    openCardPanel(session, "card1", { returnFocus });
    expect(document.querySelector(".archived-banner")?.textContent).toContain("This card is archived.");
    expect(document.querySelector(".archived-banner-restore")).toBeNull();
    expect(document.querySelector(".card-panel-archive")).toBeNull();
    expect(document.querySelector(".card-panel-delete")).toBeNull();

    const { session: s2, returnFocus: rf2 } = setup("view");
    openCardPanel(s2, "card1", { returnFocus: rf2 });
    expect(document.querySelector(".card-panel-archive")).toBeNull();
  });

  it("keeps an open title edit, its text, its focus and its caret while another change arrives", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    await flush(); // the focus request runs in a microtask
    const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    expect(document.activeElement).toBe(input); // only the render that opened the editor focuses it
    input.value = "Alpha beta gamma";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(5, 5);

    session.notify(); // a remote change rebuilds the whole panel
    await flush();

    const again = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    expect(again).not.toBeNull();
    expect(again.value).toBe("Alpha beta gamma");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(5);
    expect(session.send).not.toHaveBeenCalled(); // the half-typed title was not saved
  });

  it("a blur caused by a rebuild does not save the title; a real blur still does", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    await flush();
    const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    input.value = "Half typed";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // Chromium fires blur when a rebuild removes the focused input; jsdom does not.
    rebuilding(() => {
      input.dispatchEvent(new Event("blur"));
    });
    await flush();
    expect(session.send).not.toHaveBeenCalled();

    input.dispatchEvent(new Event("blur")); // the user leaving the field does save
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the description editor's focus and caret across a remote change", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    await flush();
    const ta = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(ta);
    ta.value = "first line\nsecond line";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.setSelectionRange(3, 3);

    session.notify();
    await flush();

    const again = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    expect(again).not.toBeNull();
    expect(again.value).toBe("first line\nsecond line");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(3);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a refused title save shows the message and gives the editor back with the typed text", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    await flush();
    const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    input.value = "Renamed";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    refuseNext(session, "offline");
    key(input, "Enter");
    await flush();

    expect(document.querySelector(".card-panel .state-error")?.textContent).toBe(messageFor("offline"));
    const back = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    expect(back).not.toBeNull();
    expect(back.value).toBe("Renamed");
  });

  it("a refused title is kept when the description is open by then, and does not take its place", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    document.querySelector<HTMLElement>(".card-panel-edit-title")!.click();
    refuseNext(session, "ignored");
    const input = document.querySelector<HTMLInputElement>(".card-panel-title-input")!;
    input.value = "Typed title";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new FocusEvent("blur"));
    document.querySelector<HTMLElement>(".card-panel-edit-desc")!.click();
    document.querySelector<HTMLElement>(".comment-add-input")!.focus();
    await flush();
    expect(document.querySelector(".card-panel-desc-input")).not.toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".comment-add-input")); // it pulls the focus nowhere
    document.querySelector<HTMLElement>(".card-panel-cancel")!.click();
    document.querySelector<HTMLElement>(".card-panel-close")!.click();
    openCardPanel(session, "card1", { returnFocus });
    expect(document.querySelector<HTMLInputElement>(".card-panel-title-input")?.value).toBe("Typed title");
  });

  it("a refused save is spoken once; a redraw keeps the line on screen and says nothing (P2-FIX-27)", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const { session, returnFocus } = setup();
      openCardPanel(session, "card1", { returnFocus });
      (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
      await flush();
      const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
      input.value = "Renamed";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      refuseNext(session, "no_member");
      key(input, "Enter");
      await flush();
      const region = document.querySelector(".alert-region") as HTMLElement;
      expect(region.textContent).toBe("Set your name in this room first.");
      const before = document.querySelector(".card-panel .state-error");
      expect(before?.textContent).toBe("Set your name in this room first.");

      // The screen reader has read it; another person now changes the board and the panel is
      // rebuilt.
      region.textContent = "";
      session.notify({ kind: "state" });
      await flush();
      const line = document.querySelector(".card-panel .state-error");
      expect(line).not.toBe(before); // rebuilt
      expect(line?.textContent).toBe("Set your name in this room first."); // still on screen
      expect(line?.getAttribute("role")).toBeNull();
      expect(line?.getAttribute("aria-live")).toBeNull();
      expect(region.textContent).toBe(""); // and not spoken again
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a no_member refusal is shown too, and the description editor keeps its text", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    await flush();
    const ta = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    ta.value = "typed while nameless";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    refuseNext(session, "no_member");
    (document.querySelector(".card-panel-save") as HTMLElement).click();
    await flush();

    expect(document.querySelector(".card-panel .state-error")?.textContent).toBe("Set your name in this room first.");
    const back = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    expect(back).not.toBeNull();
    expect(back.value).toBe("typed while nameless");
  });

  it("resolves a returnFocus function at close and falls back to the board for a detached target", () => {
    const board = document.createElement("main");
    board.className = "board";
    board.tabIndex = -1;
    document.body.append(board);

    const { session } = setup();
    const tile = document.createElement("button");
    document.body.append(tile);
    const returnFocus = vi.fn(() => tile);
    openCardPanel(session, "card1", { returnFocus });
    key(document.querySelector(".card-panel") as HTMLElement, "Escape");
    expect(returnFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(tile);

    const { session: s2 } = setup();
    const gone = document.createElement("button"); // never appended: detached, like a rebuilt-away tile
    openCardPanel(s2, "card1", { returnFocus: () => gone });
    key(document.querySelector(".card-panel") as HTMLElement, "Escape");
    expect(document.activeElement).toBe(board);
  });

  it("follows the connection: offline shows the panel's banner and hides the edit controls", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    expect(document.querySelector(".card-panel-edit-title")).not.toBeNull();

    // The fake keeps status as a plain field (the real session has a getter).
    const setStatus = (status: "online" | "offline") => {
      (session as unknown as { status: string }).status = status;
      session.notify({ kind: "status", status });
    };
    setStatus("offline");
    expect(document.querySelector(".card-panel .banner-offline")).not.toBeNull();
    expect(document.querySelector(".card-panel-edit-title")).toBeNull();
    // The panel builds its banner again with every render, so no part of it is a live region
    // (P2-FIX-28): the board speaks the offline state once.
    session.notify();
    expect(document.querySelector(".card-panel .banner-offline")).not.toBeNull();
    expect(document.querySelectorAll(".card-panel [role='status'], .card-panel [role='alert'], .card-panel [aria-live]")).toHaveLength(0);

    setStatus("online");
    expect(document.querySelector(".card-panel .banner-offline")).toBeNull();
    expect(document.querySelector(".card-panel-edit-title")).not.toBeNull();
  });

  it("“You are offline” goes when the connection is back; another message stays (P3-FIX-13)", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const line = (): string | undefined => document.querySelector(".card-panel .state-error")?.textContent ?? undefined;
    for (const [code, after] of [["offline", undefined], ["ignored", messageFor("ignored")]] as const) {
      refuseNext(session, code);
      document.querySelector<HTMLElement>(".card-panel-archive")?.click();
      await flush();
      expect(line()).toBe(messageFor(code));
      session.notify({ kind: "status", status: "online" });
      expect(line()).toBe(after);
    }
  });

  it("keeps the focus on the panel's own control while a remote change arrives", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const closeBtn = document.querySelector(".card-panel-close") as HTMLElement;
    closeBtn.focus();

    session.notify();
    await flush();

    const again = document.querySelector(".card-panel-close") as HTMLElement;
    expect(again).not.toBe(closeBtn); // the panel really was rebuilt
    expect(document.activeElement).toBe(again); // …and the focus stayed in the panel, not on body
  });

  it("re-renders every 60 s while open and stops when it closes", () => {
    vi.useFakeTimers();
    try {
      const { session, state, returnFocus } = setup();
      openCardPanel(session, "card1", { returnFocus });
      expect(document.querySelector(".card-panel-title")?.textContent).toBe("First");

      state.cards.card1!.title = "Later";
      vi.advanceTimersByTime(60_000);
      expect(document.querySelector(".card-panel-title")?.textContent).toBe("Later");

      const open = document.querySelector(".card-panel") as HTMLElement;
      key(open, "Escape");
      expect(document.querySelector(".card-panel")).toBeNull();

      // The panel's own interval is gone with it: the detached panel is not rebuilt any more,
      // while the open one refreshed a minute in (jsdom keeps a selectionchange timeout of its
      // own, so counting timers says nothing).
      state.cards.card1!.title = "After close";
      vi.advanceTimersByTime(120_000);
      expect(open.querySelector(".card-panel-title")?.textContent).toBe("Later");
    } finally {
      vi.useRealTimers();
    }
  });
});

// P2-FIX-06: a card opened from inside the panel (a blocker, a blocked card) keeps the panel's own
// callbacks, so a card deleted by someone else is still reported and the label manager still opens.
describe("openRelatedCard (P2-FIX-06)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("keeps the current panel's onCardGone and onManageLabels", async () => {
    const { state, returnFocus, onCardGone } = setup();
    const session = makeFakeSession(state, "edit");
    const onManageLabels = vi.fn();
    openCardPanel(session, "card1", { returnFocus, onCardGone, onManageLabels });

    openRelatedCard(session, "card2");
    await flush();
    const panel = document.querySelector(".card-panel") as HTMLElement;
    expect(panel.querySelector(".card-panel-title")?.textContent).toBe("Second");

    // Another user deletes the related card: the panel closes and the panel's callback runs.
    delete session.state.cards.card2;
    session.state.columns[0]!.cards = ["card1"];
    session.notify();
    await flush();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(onCardGone).toHaveBeenCalledTimes(1);

    // The label manager button of a related card reaches the same manager ("Manage labels" sits in
    // the open label picker).
    openCardPanel(session, "card1", { returnFocus, onCardGone, onManageLabels });
    openRelatedCard(session, "card1");
    await flush();
    (document.querySelector(".card-panel .label-edit") as HTMLElement).click();
    await flush();
    (document.querySelector(".card-panel .label-manage") as HTMLElement).click();
    expect(onManageLabels).toHaveBeenCalled();
  });

  it("opens with both callbacks undefined when no panel is open", async () => {
    const { state, returnFocus } = setup();
    const session = makeFakeSession(state, "edit");
    openRelatedCard(session, "card2");
    await flush();
    expect(document.querySelector(".card-panel-title")?.textContent).toBe("Second");
    // No panel was open, so a deleted card closes silently and nothing throws.
    delete session.state.cards.card2;
    session.notify();
    await flush();
    expect(document.querySelector(".card-panel")).toBeNull();
    void returnFocus;
  });
});

describe("the panel editors' error messages (P2-FIX-21)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });
  const shown = (): string => {
    const el = document.querySelector<HTMLElement>(".card-panel .field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };

  it("description: the message stays after a change by another person and leaves on typing", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    let ta = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    ta.value = "x".repeat(20_001);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".card-panel-save") as HTMLElement).click();
    await flush();
    expect(shown()).toBe("Description is too long (20 000 characters max).");
    session.notify();
    session.notify();
    expect(shown()).toBe("Description is too long (20 000 characters max).");
    ta = document.querySelector(".card-panel-desc-input") as HTMLTextAreaElement;
    expect(ta.value.length).toBe(20_001);
    ta.value = "short";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shown()).toBe("");
    session.notify();
    expect(shown()).toBe("");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("title: the message stays after a change by another person; a reopened editor starts clean", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    let input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    input.value = "   ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    key(input, "Enter");
    await flush();
    expect(shown()).toBe("Enter a card title.");
    session.notify();
    expect(shown()).toBe("Enter a card title.");
    input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    key(input, "Escape");
    (document.querySelector(".card-panel-edit-title") as HTMLElement).click();
    expect(document.querySelector(".card-panel-title-input")).not.toBeNull();
    expect(shown()).toBe("");
    expect(session.send).not.toHaveBeenCalled();
  });
});

// filled lists the buttons that still show as the filled accent button: every other button carries
// one of the quiet styles, or is drawn as a link (a blocker's title).
function filled(root: Element): string[] {
  const quiet = ["secondary-button", "danger-button", "muted-button", "quiet-button", "remove-button", "icon-button", "dep-card"];
  return Array.from(root.querySelectorAll("button"))
    .filter((b) => !quiet.some((c) => b.classList.contains(c)))
    .map((b) => b.classList[0] ?? "");
}

describe("the top bar of the card (P2-FIX-50)", () => {
  afterEach(() => {
    closeMenu();
    document.body.replaceChildren();
    document.body.className = "";
    vi.unstubAllGlobals();
  });

  it("the column is a button: its menu lists the columns, ticks this one and moves the card to the end of another", async () => {
    const { session, state, returnFocus } = setup();
    state.columns[1]!.cards = ["card9"];
    state.cards.card9 = makeCard({ title: "Last one", columnId: state.columns[1]!.columnId });
    openCardPanel(session, "card1", { returnFocus });
    const button = document.querySelector("button.card-panel-column") as HTMLElement;
    button.click();
    const items = Array.from(document.querySelectorAll<HTMLElement>(".menu-item"));
    expect(items.map((i) => i.textContent)).toEqual(state.columns.map((c) => c.title));
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    items[1]!.click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("card.moved", { cardId: "card1", columnId: state.columns[1]!.columnId, after: "card9" });
    expect(document.querySelector(".toast")?.textContent).toContain(`Moved to ${state.columns[1]!.title}`);
    expect(document.activeElement).toBe(document.querySelector(".card-panel-column"));
  });

  it("choosing the card's own column sends nothing; a reader and an archived card have no button", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector("button.card-panel-column") as HTMLElement).click();
    (document.querySelector(".menu-item") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    const view = setup("view");
    openCardPanel(view.session, "card1", { returnFocus });
    expect(document.querySelector(".card-panel-column")?.tagName).toBe("P");
    const gone = setup("edit", { archived: true });
    openCardPanel(gone.session, "card1", { returnFocus });
    expect(document.querySelector(".card-panel-column")?.tagName).toBe("P");
  });

  it("a phone that is turned while a card is open changes the panel between sheet and drawer", () => {
    let flip: (ev: { matches: boolean }) => void = () => {};
    const removed = vi.fn();
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: (_: string, cb: typeof flip) => (flip = cb),
      removeEventListener: removed,
    }));
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    const seen = () => [panel.classList.contains("card-panel-sheet"), document.body.classList.contains("sheet-open")];
    expect(seen()).toEqual([true, true]);
    flip({ matches: false });
    expect(seen()).toEqual([false, false]);
    flip({ matches: true });
    expect(seen()).toEqual([true, true]);
    (document.querySelector(".card-panel-close") as HTMLElement).click();
    expect(document.body.classList.contains("sheet-open")).toBe(false);
    expect(removed).toHaveBeenCalled();
  });
});

describe("the panel's button hierarchy (P2-FIX-23)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("only the actions that submit a form are filled; the actions that open something are secondary", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    expect(filled(panel)).toEqual(["checklist-add-button", "comment-add-button"]);
    (panel.querySelector(".link-open") as HTMLElement).click();
    expect(filled(panel)).toEqual(["checklist-add-button", "link-add-button", "comment-add-button"]);
    // What changes a section is a quiet button beside its heading (P2-FIX-50).
    for (const opener of [".card-panel-edit-desc", ".assignee-assign", ".label-edit", ".dep-add"]) {
      expect(panel.querySelector(`.card-section-head > h3 + ${opener}`)?.classList.contains("quiet-button"), opener).toBe(true);
    }
  });

  it("an open description editor has one filled button, Save; Cancel is secondary", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-edit-desc") as HTMLElement).click();
    const actions = document.querySelector(".card-panel-actions") as HTMLElement;
    expect(filled(actions)).toEqual(["card-panel-save"]);
    expect(actions.querySelector(".card-panel-cancel")?.classList.contains("secondary-button")).toBe(true);
  });

  it("Move to…, Archive and Delete card share one row; only Delete card has the danger style", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const footer = document.querySelector(".card-panel-footer") as HTMLElement;
    expect(Array.from(footer.children).map((b) => b.textContent)).toEqual(["Move to…", "Archive", "Delete card"]);
    expect(Array.from(footer.children).map((b) => b.classList.contains("danger-button"))).toEqual([false, false, true]);
    expect(Array.from(footer.children).map((b) => b.classList.contains("secondary-button"))).toEqual([true, true, false]);
  });

  it("an archived card's Restore is a secondary button: the banner has no filled button (P2-FIX-27)", () => {
    const { session, returnFocus } = setup("edit", { archived: true });
    openCardPanel(session, "card1", { returnFocus });
    const banner = document.querySelector(".archived-banner") as HTMLElement;
    expect(Array.from(banner.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Restore"]);
    expect(filled(banner)).toEqual([]);
    expect(banner.querySelector(".archived-banner-restore")?.classList.contains("secondary-button")).toBe(true);
  });

  it("a viewer's panel has no empty action row", () => {
    const { session, returnFocus } = setup("view");
    openCardPanel(session, "card1", { returnFocus });
    expect(document.querySelector(".card-panel")).not.toBeNull();
    expect(document.querySelector(".card-panel-footer")).toBeNull();
  });

  it("the comment box has a field label like the other fields", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const label = document.querySelector(".comment-add label") as HTMLElement;
    expect(label.textContent).toBe("Add a comment");
    expect(label.classList.contains("field-label")).toBe(true);
    expect(label.getAttribute("for")).toBe("comment-add-input");
  });
});

describe("typed text is never lost and the focus comes back (P2-FIX-31)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  const q = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;
  const maybe = (sel: string): Element | null => document.querySelector(sel);
  // type writes into a field the way a person does: the value, then the input event.
  function type(sel: string, text: string): HTMLInputElement {
    const el = q<HTMLInputElement>(sel);
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el;
  }
  const focusKey = (): string | null => (document.activeElement as HTMLElement | null)?.getAttribute("data-focus-key") ?? null;

  function withLists() {
    return setup("edit", {
      checklist: [{ itemId: "item1", text: "Check PR", done: false }],
      comments: [{ commentId: "c1", by: "AAAAAAAAAAA", at: 1, text: "First comment", edited: false }],
    });
  }

  it("the description typed so far is back in its editor after Escape, × and a click beside the card", () => {
    const { session, returnFocus } = setup();
    for (const leave of ["escape", "close", "backdrop"] as const) {
      openCardPanel(session, "card1", { returnFocus });
      if (leave === "escape") {
        q(".card-panel-edit-desc").click();
        type(".card-panel-desc-input", "half a description");
        // Escape on the panel itself (the focus is outside the editor) closes the card.
        key(q(".card-panel"), "Escape");
      } else {
        // The editor opened by itself, with the text and the note that says where it comes from.
        expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("half a description");
        expect(q(".draft-note").textContent).toContain("Your unsaved text is back.");
        if (leave === "close") q(".card-panel-close").click();
        else q(".drawer-backdrop").click();
      }
      expect(maybe(".card-panel")).toBeNull();
    }
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("half a description");
    // Opening the card does not put the focus into the restored editor.
    expect(focusKey()).toBe("panel:close");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("another card does not get the draft, and nothing reaches the browser's storage", () => {
    const { session, returnFocus } = setup();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-desc").click();
    type(".card-panel-desc-input", "only for the first card");
    type(".comment-add-input", "a comment draft");
    q(".card-panel-close").click();
    openCardPanel(session, "card2", { returnFocus });
    expect(maybe(".card-panel-desc-input")).toBeNull();
    expect(q<HTMLTextAreaElement>(".comment-add-input").value).toBe("");
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.length + sessionStorage.length).toBe(0);
    setItem.mockRestore();
  });

  it("Escape in the description editor only leaves the editor: the card stays open, the text is kept, the focus is on Edit", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-desc").click();
    const ta = type(".card-panel-desc-input", "typed, then Escape");
    key(ta, "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    expect(maybe(".card-panel-desc-input")).toBeNull();
    expect(focusKey()).toBe("panel:edit-desc");
    // The same from Save or Cancel inside the editor: Escape leaves the editor, not the card.
    q(".card-panel-edit-desc").click();
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("typed, then Escape");
    expect(maybe(".draft-note")).not.toBeNull();
    key(q(".card-panel-cancel"), "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    expect(maybe(".card-panel-desc-input")).toBeNull();
    // A second Escape, now outside every editor, closes the card.
    key(document.activeElement as HTMLElement, "Escape");
    expect(maybe(".card-panel")).toBeNull();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("Cancel drops the description draft, Discard gives the saved text back, Save clears the draft", async () => {
    const { session, returnFocus } = setup("edit", { description: "saved text" });
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-desc").click();
    type(".card-panel-desc-input", "draft one");
    q(".card-panel-cancel").click();
    expect(focusKey()).toBe("panel:edit-desc");
    q(".card-panel-edit-desc").click();
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("saved text");
    expect(maybe(".draft-note")).toBeNull();

    key(type(".card-panel-desc-input", "draft two"), "Escape");
    q(".card-panel-edit-desc").click();
    q(".draft-discard").click();
    await flush();
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("saved text");
    expect(maybe(".draft-note")).toBeNull();
    expect(focusKey()).toBe("panel:desc");

    type(".card-panel-desc-input", "draft three");
    q(".card-panel-save").click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: "card1", description: "draft three" }, expect.any(String));
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(maybe(".card-panel-desc-input")).toBeNull();
  });

  it("a card without a description: the focus returns to Add a description", () => {
    const { session, returnFocus } = setup("edit", { description: "" });
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-add-desc").click();
    key(type(".card-panel-desc-input", "first words"), "Escape");
    expect(focusKey()).toBe("panel:add-desc");
    q(".card-panel-add-desc").click();
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("first words");
  });

  it("title: Escape leaves the editor with the focus on Edit title and keeps the text; Enter saves and clears it", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-title").click();
    key(type(".card-panel-title-input", "First, renamed"), "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    expect(q(".card-panel-title").textContent).toBe("First");
    expect(focusKey()).toBe("panel:edit-title");
    expect(session.send).not.toHaveBeenCalled();

    // The card opens again with the title text in its field.
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLInputElement>(".card-panel-title-input").value).toBe("First, renamed");
    expect(q(".card-panel-title-row .draft-note").textContent).toContain("Your unsaved text is back.");

    // A blur towards Discard does not save the text that is being dropped.
    const input = q<HTMLInputElement>(".card-panel-title-input");
    input.focus();
    input.dispatchEvent(new FocusEvent("blur", { relatedTarget: q(".draft-discard") }));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    q(".draft-discard").click();
    await flush();
    expect(q<HTMLInputElement>(".card-panel-title-input").value).toBe("First");
    expect(maybe(".draft-note")).toBeNull();

    key(type(".card-panel-title-input", "Second name"), "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: "card1", title: "Second name" }, expect.any(String));
    session.notify(); // the session took the change: the panel renders again
    expect(focusKey()).toBe("panel:edit-title");
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(maybe(".card-panel-title-input")).toBeNull();
  });

  it("a title saved by leaving the field keeps the focus where the person went", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-title").click();
    await flush(); // the editor takes the focus one microtask after it opened
    type(".card-panel-title-input", "Renamed by blur");
    q(".comment-add-input").focus(); // the title field loses the focus and saves
    await flush();
    session.notify();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(focusKey()).toBe("comments:add");
  });

  it("a refused description save keeps the text as a draft, also when the card is closed then", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    q(".card-panel-edit-desc").click();
    type(".card-panel-desc-input", "written offline");
    refuseNext(session, "offline");
    q(".card-panel-save").click();
    await flush();
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("written offline");
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLTextAreaElement>(".card-panel-desc-input").value).toBe("written offline");
  });

  it("comment, checklist and link fields give their text back when the card opens again", () => {
    const { session, returnFocus } = withLists();
    openCardPanel(session, "card1", { returnFocus });
    type(".comment-add-input", "half a comment");
    type(".checklist-add-input", "half an item");
    q(".link-open").click();
    type(".link-url-input", "https://example.com/half");
    type(".link-title-input", "Half a title");
    q(".drawer-backdrop").click();
    expect(maybe(".card-panel")).toBeNull();
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLTextAreaElement>(".comment-add-input").value).toBe("half a comment");
    expect(q<HTMLInputElement>(".checklist-add-input").value).toBe("half an item");
    expect(q<HTMLInputElement>(".link-url-input").value).toBe("https://example.com/half");
    expect(q<HTMLInputElement>(".link-title-input").value).toBe("Half a title");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("checklist item editor: Escape only leaves it, the focus is on the item's menu button, the text is kept; Cancel drops it", () => {
    const { session, returnFocus } = withLists();
    openCardPanel(session, "card1", { returnFocus });
    q(".checklist-item-menu").click();
    q(".checklist-menu-edit").click();
    key(type(".checklist-edit-input", "Check the PR twice"), "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    expect(maybe(".checklist-edit-input")).toBeNull();
    expect(focusKey()).toBe("checklist:menu:item1");
    expect(q(".checklist-text").textContent).toBe("Check PR");

    // Closed and opened again, the card shows the editor with the text.
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLTextAreaElement>(".checklist-edit-input").value).toBe("Check the PR twice");
    expect(q(".checklist-item .draft-note").textContent).toContain("Your unsaved text is back.");
    expect(focusKey()).toBe("panel:close");

    // Escape from the Save button also only leaves the editor.
    key(q(".checklist-edit-save"), "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    q(".checklist-item-menu").click();
    q(".checklist-menu-edit").click();
    q(".checklist-edit-cancel").click();
    expect(focusKey()).toBe("checklist:menu:item1");
    q(".checklist-item-menu").click();
    q(".checklist-menu-edit").click();
    expect(q<HTMLTextAreaElement>(".checklist-edit-input").value).toBe("Check PR");
    expect(maybe(".draft-note")).toBeNull();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("checklist item editor: Save puts the focus back on the item's menu button and clears the draft", async () => {
    const { session, returnFocus } = withLists();
    openCardPanel(session, "card1", { returnFocus });
    q(".checklist-item-menu").click();
    q(".checklist-menu-edit").click();
    type(".checklist-edit-input", "Check PR and merge");
    q(".checklist-edit-save").click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("checklist.updated", { cardId: "card1", itemId: "item1", text: "Check PR and merge" });
    session.notify();
    expect(focusKey()).toBe("checklist:menu:item1");
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(maybe(".checklist-edit-input")).toBeNull();
  });

  // A field gives every line end back as "\n" and an input drops it, while an AI client can store "\r\n".
  const crlf = "one\r\ntwo";
  const editors: { what: string; open: string[]; field: string; save: string; over: Partial<ReturnType<typeof makeCard>>; sent: [string, object] }[] = [
    {
      what: "title",
      open: [".card-panel-edit-title"],
      field: ".card-panel-title-input",
      save: "",
      over: { title: crlf },
      sent: ["card.updated", { cardId: "card1", title: "changed" }],
    },
    {
      what: "description",
      open: [".card-panel-edit-desc"],
      field: ".card-panel-desc-input",
      save: ".card-panel-save",
      over: { description: crlf },
      sent: ["card.updated", { cardId: "card1", description: "changed" }],
    },
    {
      what: "checklist item",
      open: [".checklist-item-menu", ".checklist-menu-edit"],
      field: ".checklist-edit-input",
      save: ".checklist-edit-save",
      over: { checklist: [{ itemId: "item1", text: crlf, done: false }] },
      sent: ["checklist.updated", { cardId: "card1", itemId: "item1", text: "changed" }],
    },
    {
      what: "comment",
      open: [".comment-edit"],
      field: ".comment-edit-input",
      save: ".comment-edit-save",
      over: { comments: [{ commentId: "c1", by: "AAAAAAAAAAA", at: 1, text: crlf, edited: false }] },
      sent: ["comment.edited", { cardId: "card1", commentId: "c1", text: "changed" }],
    },
  ];
  it.each(editors)("a $what with Windows line ends that nobody changed is not sent and leaves no draft (P3-FIX-08)", async (e) => {
    const { session, returnFocus } = setup("edit", e.over);
    openCardPanel(session, "card1", { returnFocus });
    const open = (): void => e.open.forEach((sel) => q(sel).click());
    const save = (): void => (e.save === "" ? key(q(e.field), "Enter") : q(e.save).click());
    open();
    save();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    // Typed and taken back is unchanged too, also after another change built the editor again.
    open();
    const shown = q<HTMLInputElement>(e.field).value;
    type(e.field, "changed");
    session.notify();
    type(e.field, shown);
    session.notify();
    save();
    await flush();
    expect(session.send).not.toHaveBeenCalled();

    open();
    key(q(e.field), "Escape");
    open();
    expect(maybe(".draft-note")).toBeNull();

    type(e.field, "changed");
    save();
    await flush();
    expect(session.send.mock.calls.map((c) => c.slice(0, 2))).toEqual([e.sent]);
  });

  it("comment editor: Escape only leaves it, the focus is on the comment's Edit, the text is kept; Save returns the focus", async () => {
    const { session, returnFocus } = withLists();
    openCardPanel(session, "card1", { returnFocus });
    q(".comment-edit").click();
    key(type(".comment-edit-input", "First comment, longer"), "Escape");
    expect(maybe(".card-panel")).not.toBeNull();
    expect(maybe(".comment-edit-input")).toBeNull();
    expect(focusKey()).toBe("comments:editbtn:c1");

    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(q<HTMLTextAreaElement>(".comment-edit-input").value).toBe("First comment, longer");
    expect(q(".comment .draft-note").textContent).toContain("Your unsaved text is back.");

    q(".comment-edit-save").click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("comment.edited", { cardId: "card1", commentId: "c1", text: "First comment, longer" });
    session.notify();
    expect(focusKey()).toBe("comments:editbtn:c1");
    q(".card-panel-close").click();
    openCardPanel(session, "card1", { returnFocus });
    expect(maybe(".comment-edit-input")).toBeNull();
  });

  it("the drafts of a card that is gone are left to the board, which shows them (P2-FIX-58)", () => {
    const { session, state, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    type(".comment-add-input", "for a card that goes away");
    const before = { ...state, cards: { ...state.cards } };
    const title = state.cards.card1?.title ?? "";
    delete state.cards.card1;
    session.notify();
    expect(maybe(".card-panel")).toBeNull();
    expect(takeLostDrafts(session, before).texts).toEqual([{ label: `Comment: “${title}”`, text: "for a card that goes away" }]);
    expect(takeLostDrafts(session, before).texts).toEqual([]);
  });

  it("a view link never gets an editor from a draft", () => {
    const { session, returnFocus } = setup("view");
    openCardPanel(session, "card1", { returnFocus });
    expect(maybe(".card-panel-desc-input")).toBeNull();
    expect(maybe(".draft-note")).toBeNull();
  });
});

describe("a question asked from a card (P2-FIX-32)", () => {
  afterEach(() => {
    closeAllDialogs();
    document.body.replaceChildren();
  });

  it("Delete card with a picker open: the question has the focus on Cancel, Escape closes it first, the card stays", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".assignee-assign") as HTMLElement).click();
    expect(document.querySelector(".assignee-picker")).not.toBeNull();
    (document.querySelector(".card-panel-delete") as HTMLElement).click();
    await flush();
    const dialog = document.querySelector(".dialog") as HTMLElement;
    expect(dialog.querySelector("h2")?.textContent).toBe("Delete card?");
    // The picker closed behind the question and tried to take the focus; the question keeps it.
    expect(document.activeElement).toBe(dialog.querySelector(".dialog-cancel"));
    (document.querySelector(".assignee-assign") as HTMLElement | null)?.focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Escape, wherever it arrives, closes the question and not the card.
    key(document.body, "Escape");
    await flush();
    expect(document.querySelector(".dialog")).toBeNull();
    expect(document.querySelector(".card-panel")).not.toBeNull();
    expect(session.send).not.toHaveBeenCalled();
    // The next Escape closes the card.
    key(document.querySelector(".card-panel") as HTMLElement, "Escape");
    expect(document.querySelector(".card-panel")).toBeNull();
  });

  it("the question never stays open after its card closed", async () => {
    const { session, state, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    (document.querySelector(".card-panel-delete") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog")).not.toBeNull();
    // Someone else deletes the card: the panel closes, and the question goes with it.
    delete state.cards.card1;
    session.notify();
    await flush();
    expect(document.querySelector(".card-panel")).toBeNull();
    expect(document.querySelector(".dialog")).toBeNull();
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe("card panel consistency (P2-FIX-35)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("an archived card says so first: the notice and Restore come before the title and every control", () => {
    const { session, returnFocus } = setup("edit", { archived: true });
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    expect(panel.firstElementChild?.className).toBe("archived-banner");
    expect(panel.children[1]?.className).toBe("card-panel-top");
    // Restore is the first control a Tab reaches after the notice; "Edit title" comes after it.
    const buttons = Array.from(panel.querySelectorAll("button")).map((b) => b.classList[0]);
    expect(buttons.indexOf("archived-banner-restore")).toBe(0);
    expect(buttons.indexOf("archived-banner-restore")).toBeLessThan(buttons.indexOf("card-panel-edit-title"));
    expect(panel.querySelectorAll(".archived-banner")).toHaveLength(1);
    // An archived card is in no column: the line says where it was.
    expect(panel.querySelector(".card-panel-column")?.textContent).toBe("Was in To do");
  });

  it("an archived card whose column is gone says so; a card on the board says where it is", () => {
    const gone = setup("edit", { archived: true, columnId: "colZ" });
    openCardPanel(gone.session, "card1", { returnFocus: gone.returnFocus });
    expect(document.querySelector(".card-panel-column")?.textContent).toBe("Was in a deleted column");
    const onBoard = setup();
    openCardPanel(onBoard.session, "card1", { returnFocus: onBoard.returnFocus });
    expect(document.querySelector(".card-panel-column")?.textContent).toBe("In To do");
    expect(document.querySelector(".archived-banner")).toBeNull();
  });

  it("after Restore the notice goes and Close takes the focus; a refused Restore keeps the focus on Restore", async () => {
    const { session, state, returnFocus } = setup("edit", { archived: true });
    openCardPanel(session, "card1", { returnFocus });
    const restore = (): HTMLElement => document.querySelector(".archived-banner-restore") as HTMLElement;

    refuseNext(session, "offline");
    restore().focus();
    restore().click();
    await flush();
    expect(document.querySelector(".archived-banner")).not.toBeNull();
    expect(document.activeElement).toBe(restore());

    restore().click();
    await flush();
    state.cards.card1!.archived = false; // the fake session does not apply what it sends
    session.notify({ kind: "state" });
    expect(document.querySelector(".archived-banner")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".card-panel-close"));
  });

  it("a click on the title starts the edit, as “Edit title” does", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const title = document.querySelector(".card-panel-title") as HTMLElement;
    expect(title.classList.contains("is-editable")).toBe(true);
    // The title is no button: the button next to it stays the way for the keyboard.
    expect(title.getAttribute("role")).toBeNull();
    expect(title.hasAttribute("tabindex")).toBe(false);
    expect(document.querySelector(".card-panel-edit-title")).not.toBeNull();
    title.click();
    const input = document.querySelector(".card-panel-title-input") as HTMLInputElement;
    expect(input.value).toBe("First");
    expect(document.querySelector(".card-panel-title")).toBeNull();
  });

  it("a click that ends a text selection in the title does not start the edit", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    vi.stubGlobal("getSelection", () => ({ toString: () => "Fir" }));
    (document.querySelector(".card-panel-title") as HTMLElement).click();
    expect(document.querySelector(".card-panel-title-input")).toBeNull();
  });

  it("a title that cannot be edited does not react to a click: a view link, and offline", () => {
    const view = setup("view");
    openCardPanel(view.session, "card1", { returnFocus: view.returnFocus });
    let title = document.querySelector(".card-panel-title") as HTMLElement;
    expect(title.classList.contains("is-editable")).toBe(false);
    title.click();
    expect(document.querySelector(".card-panel-title-input")).toBeNull();

    const offline = setup();
    (offline.session as unknown as { status: string }).status = "offline";
    openCardPanel(offline.session, "card1", { returnFocus: offline.returnFocus });
    title = document.querySelector(".card-panel-title") as HTMLElement;
    expect(title.classList.contains("is-editable")).toBe(false);
    title.click();
    expect(document.querySelector(".card-panel-title-input")).toBeNull();
  });

  it("every small remove action of the card has one look", () => {
    const { session, state, returnFocus } = setup("edit", {
      dueDate: "2026-12-05",
      assignees: ["AAAAAAAAAAA"],
      checklist: [{ itemId: "item0000001", text: "one", done: false }],
      links: [{ linkId: "link0000001", url: "https://example.com/", title: "" }],
      comments: [{ commentId: "comment0001", by: "AAAAAAAAAAA", at: 1, text: "mine", edited: false }],
      blockedBy: ["card2"],
    });
    state.members = { AAAAAAAAAAA: { name: "Ana", kind: "human" } } as typeof state.members;
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    // A checklist item has no remove button of its own: Delete is in the item's menu (P2-FIX-40).
    expect(panel.querySelector(".checklist-item-delete")).toBeNull();
    const removes = [".date-clear", ".assignee-remove", ".link-delete", ".dep-remove", ".comment-delete"];
    for (const selector of removes) {
      const buttons = Array.from(panel.querySelectorAll(selector));
      expect(buttons.length, selector).toBeGreaterThan(0);
      for (const b of buttons) {
        expect(b.classList.contains("remove-button"), selector).toBe(true);
        // No second look on the same button.
        for (const other of ["muted-button", "secondary-button", "danger-button", "compact-button"]) {
          expect(b.classList.contains(other), `${selector} ${other}`).toBe(false);
        }
      }
    }
    // The card's own final action keeps the danger button.
    expect(panel.querySelector(".card-panel-delete")?.classList.contains("danger-button")).toBe(true);
    expect(panel.querySelector(".card-panel-delete")?.classList.contains("remove-button")).toBe(false);
  });

  it("“Description” is a heading of the same kind as every section heading", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const headings = Array.from(document.querySelectorAll(".card-panel h3"));
    expect(headings[0]?.textContent).toBe("Description");
    expect(headings.length).toBeGreaterThan(5);
    // No heading has a size of its own in the markup: one stylesheet rule sizes them all.
    for (const heading of headings) {
      expect(heading.getAttribute("style")).toBeNull();
      expect(heading.className).toBe("");
    }
  });

  it("the panel gives its scroll position back after a rebuild", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    // jsdom has no layout. This stands in for the browser: emptying the panel cuts the position.
    let top = 0;
    Object.defineProperty(panel, "scrollTop", {
      configurable: true,
      get: () => (panel.childElementCount === 0 ? 0 : top),
      set: (v: number) => {
        top = v;
      },
    });
    const original = panel.removeChild.bind(panel);
    panel.removeChild = ((child: Node) => {
      const removed = original(child);
      if (panel.childElementCount === 0) top = 0; // what the browser does while the panel is empty
      return removed;
    }) as typeof panel.removeChild;
    panel.scrollTop = 420;
    session.notify({ kind: "state" });
    expect(panel.childElementCount).toBeGreaterThan(3); // it was rebuilt
    expect(top).toBe(420);
  });
});

describe("a typed date is saved once, when the person is done with it", () => {
  afterEach(() => {
    closeAllDialogs();
    (document.querySelector(".card-panel-close") as HTMLElement | null)?.click();
    document.body.replaceChildren();
  });

  const due = (): HTMLInputElement => document.querySelector("#card-due-date") as HTMLInputElement;
  // typeDate does what Chromium does while the year of 25 December 2026 is typed: a complete date
  // and a "change" after each digit.
  function typeDate(input: HTMLInputElement, values = ["0002-12-25", "0020-12-25", "0202-12-25", "2026-12-25"]): void {
    for (const v of values) {
      key(input, "2");
      input.value = v;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  function open(over: Partial<ReturnType<typeof makeCard>> = {}) {
    const s = setup("edit", over);
    openCardPanel(s.session, "card1", { returnFocus: s.returnFocus });
    due().focus();
    return s;
  }

  it("the digits of the year send nothing and keep the field; leaving it sends the whole date once", async () => {
    const { session } = open();
    const field = due();
    typeDate(field, ["0002-12-25"]);
    session.notify(); // a remote change
    expect(due()).toBe(field); // a new field would start at its first part again
    typeDate(field, ["0020-12-25", "0202-12-25", "2026-12-25"]);
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    field.blur();
    await flush();
    expect(session.send.mock.calls.map((c) => c.slice(0, 2))).toEqual([["card.updated", { cardId: "card1", dueDate: "2026-12-25" }]]);
    expect(due()).toBe(field); // the focus is still on its way to the next control
    await new Promise((r) => setTimeout(r, 0));
    expect(due()).not.toBe(field); // the change that waited is drawn now
  });

  it("Enter saves the typed date; the blur after it sends nothing more", async () => {
    const { session } = open({ dueDate: "2026-12-25" });
    typeDate(due(), ["2026-11-25", "2026-11-30"]);
    key(due(), "Enter");
    await flush();
    due().blur();
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ cardId: "card1", dueDate: "2026-11-30" }]);
  });

  it("Escape gives the saved date back and keeps the card open", async () => {
    const { session } = open({ dueDate: "2026-11-01" });
    typeDate(due());
    key(due(), "Escape");
    await flush();
    expect(document.querySelector(".card-panel")).not.toBeNull();
    expect(due().value).toBe("2026-11-01");
    due().blur();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("half a date does not clear the saved one", async () => {
    const { session } = open({ dueDate: "2026-11-01" });
    const field = due();
    key(field, "Backspace");
    field.value = "";
    Object.defineProperty(field, "validity", { value: { badInput: true } });
    field.dispatchEvent(new Event("change", { bubbles: true }));
    field.blur();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(due().value).toBe("2026-11-01");
    expect(due().closest(".date-field")?.querySelector(".field-error")?.textContent).toBe("Enter the whole date.");
  });

  it("a date picked with the mouse is saved at once, also after typing", async () => {
    const { session } = open();
    typeDate(due(), ["0002-12-25"]);
    due().dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2 }));
    due().value = "2026-12-24";
    due().dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ cardId: "card1", dueDate: "2026-12-24" }]);
  });

  it("moving the focus to Clear with Tab saves the typed date", async () => {
    const { session } = open({ dueDate: "2026-12-25" });
    typeDate(due(), ["2026-12-24"]);
    (document.querySelector('[aria-label="Clear due date"]') as HTMLElement).focus();
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ cardId: "card1", dueDate: "2026-12-24" }]);
  });

  it("a press on Clear keeps the typed date in the field; only the click drops it", async () => {
    const { session } = open();
    typeDate(due());
    const clear = document.querySelector('[aria-label="Clear due date"]') as HTMLElement;
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    clear.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true); // the browser leaves the focus in the field
    session.notify(); // a remote change waits for the typed date
    expect(clear.isConnected).toBe(true);
    clear.click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(due().value).toBe("");
    expect(document.activeElement).toBe(due());
    expect(clear.isConnected).toBe(false); // the change that waited is drawn now
  });

  it("the order of the two dates is checked against the room as it is when the person is done", async () => {
    const { session } = open();
    typeDate(due());
    session.state.cards.card1!.startDate = "2027-01-01"; // set by someone else meanwhile
    session.notify();
    due().blur();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(due().value).toBe("2026-12-25");
    expect(due().closest(".date-field")?.querySelector(".field-error")?.textContent).toBe("The due date is before the start date.");
  });
});

// Safari brings only the line of the cursor into view, and the field stays half under the row at the lower edge.
describe("a text box that takes the focus is whole in view", () => {
  const proto = HTMLElement.prototype as unknown as { scrollIntoViewIfNeeded?: () => void };
  afterEach(() => {
    (document.querySelector(".card-panel-close") as HTMLElement | null)?.click();
    delete proto.scrollIntoViewIfNeeded;
    document.body.replaceChildren();
  });

  it("with the keyboard, but not under a press, and a rebuild gives the panel its place back after it", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    const shown: string[] = [];
    proto.scrollIntoViewIfNeeded = function (this: HTMLElement) {
      shown.push(this.className);
      panel.scrollTop = 500;
    };
    const comment = (): HTMLElement => panel.querySelector(".comment-add-input") as HTMLElement;
    const close = panel.querySelector(".card-panel-close") as HTMLElement;
    comment().focus();
    expect([shown, panel.scrollTop]).toEqual([["comment-add-input"], 500]);
    close.focus();
    comment().dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    comment().focus();
    comment().dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    expect(shown).toHaveLength(1);

    close.focus();
    comment().focus();
    expect(shown).toHaveLength(2);
    panel.scrollTop = 30;
    session.notify();
    expect(document.activeElement).toBe(comment());
    expect(panel.scrollTop).toBe(30);
  });

  // The browser sends focusin again to the field that has the focus when the person comes back to the window.
  it("not again when the window gets the focus back, also after a rebuild meanwhile", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const scroll = vi.fn();
    proto.scrollIntoViewIfNeeded = scroll;
    const comment = (): HTMLElement => document.querySelector(".comment-add-input") as HTMLElement;
    comment().focus();
    expect(scroll).toHaveBeenCalledTimes(1);
    comment().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    session.notify();
    comment().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("not when the connection comes back and the box gets the focus again", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const scroll = vi.fn();
    proto.scrollIntoViewIfNeeded = scroll;
    const comment = (): HTMLElement => document.querySelector(".comment-add-input") as HTMLElement;
    comment().focus();
    for (const status of ["offline", "online"] as const) {
      (session as unknown as { status: string }).status = status;
      session.notify({ kind: "status", status });
      expect(document.activeElement === comment()).toBe(status === "online");
    }
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  // A finger that taps has gone up by the time of the focus: a button that moves then gets no click.
  it("not for a button or a tick; an editor that opens is shown, also where the button did not have the focus", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const panel = document.querySelector(".card-panel") as HTMLElement;
    const shown: string[] = [];
    proto.scrollIntoViewIfNeeded = function (this: HTMLElement) {
      shown.push(this.className);
    };
    for (const el of panel.querySelectorAll<HTMLElement>("button, input")) el.focus();
    expect(shown).toEqual([]);
    (document.activeElement as HTMLElement).blur();
    (panel.querySelector(".card-panel-edit-desc, .card-panel-add-desc") as HTMLElement).click();
    await Promise.resolve();
    expect(shown).toEqual(["card-panel-desc-input"]);
  });

  it("works in a browser that does not know the call", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const comment = document.querySelector(".comment-add-input") as HTMLElement;
    comment.focus();
    expect(document.activeElement).toBe(comment);
  });
});

describe("the panel waits for a conversion and for a press", () => {
  afterEach(() => {
    vi.useRealTimers();
    (document.querySelector(".card-panel-close") as HTMLElement | null)?.click();
    document.body.replaceChildren();
  });

  it("a remote change during a conversion leaves the field alone and is drawn after it", () => {
    vi.useFakeTimers();
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const add = document.querySelector(".checklist-add-input") as HTMLInputElement;
    add.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    session.state.cards.card1!.title = "Changed";
    session.notify();
    expect(document.querySelector(".checklist-add-input")).toBe(add);
    add.value = "東京";
    add.dispatchEvent(new Event("compositionend", { bubbles: true }));
    add.dispatchEvent(new Event("input", { bubbles: true })); // some browsers send it last
    vi.advanceTimersByTime(1);
    expect(document.querySelector(".card-panel-title")?.textContent).toBe("Changed");
    expect((document.querySelector(".checklist-add-input") as HTMLInputElement).value).toBe("東京");
  });

  it("a card deleted by someone else closes the panel also during a conversion", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    document.querySelector(".checklist-add-input")?.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    delete session.state.cards.card1;
    session.notify();
    expect(document.querySelector(".card-panel")).toBeNull();
  });

  it("a button that is pressed when the panel changes still gets its click", () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    const edit = document.querySelector(".card-panel-edit-desc") as HTMLElement;
    edit.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    session.notify();
    expect(edit.isConnected).toBe(true);
    edit.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    edit.click();
    expect(document.querySelector(".card-panel-desc-input")).not.toBeNull();
  });
});

describe("a text that someone else changed while it is open in an editor", () => {
  afterEach(() => {
    closeAllDialogs();
    document.body.replaceChildren();
  });

  // changeRemotely is what the session does with another person's card.updated.
  function changeRemotely(session: ReturnType<typeof makeFakeSession>, over: Partial<ReturnType<typeof makeCard>>): void {
    Object.assign(session.state.cards.card1!, over);
    (session as unknown as { notify: (e: { kind: string }) => void }).notify({ kind: "state" });
  }

  function type(el: HTMLInputElement | HTMLTextAreaElement, text: string): void {
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const titleInput = () => document.querySelector<HTMLInputElement>(".card-panel-title-input")!;
  const descInput = () => document.querySelector<HTMLTextAreaElement>(".card-panel-desc-input")!;
  const button = (sel: string) => document.querySelector<HTMLButtonElement>(sel)!;

  it("an untouched title editor takes the new title over and leaving it sends nothing", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-title").click();
    changeRemotely(session, { title: "Theirs" });
    expect(titleInput().value).toBe("Theirs");
    titleInput().dispatchEvent(new FocusEvent("blur"));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".card-panel-title")?.textContent).toBe("Theirs");
  });

  it("a typed title is not saved over a new one on blur; Enter asks first", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-title").click();
    type(titleInput(), "Mine");
    changeRemotely(session, { title: "Theirs" });
    expect(document.querySelector(".changed-note")?.textContent).toContain("Theirs");
    titleInput().dispatchEvent(new FocusEvent("blur"));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(titleInput().value).toBe("Mine");

    key(titleInput(), "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    button(".dialog-cancel").click();
    await flush();
    expect(titleInput().value).toBe("Mine");

    key(titleInput(), "Enter");
    button(".dialog-confirm").click();
    await flush();
    expect(session.send.mock.calls.map((c) => [c[0], c[1]])).toEqual([["card.updated", { cardId: "card1", title: "Mine" }]]);
    changeRemotely(session, { title: "Mine" }); // the event comes back from the room
    expect(document.querySelector(".card-panel-title-input")).toBeNull();
  });

  it("“Use this title” drops the typed title and its draft", async () => {
    const { session, returnFocus } = setup();
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-title").click();
    type(titleInput(), "Mine");
    changeRemotely(session, { title: "Theirs" });
    button(".changed-note-take").click();
    expect(titleInput().value).toBe("Theirs");
    expect(document.querySelector(".changed-note")).toBeNull();
    key(titleInput(), "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("saving a description asks before it replaces a newer one", async () => {
    const { session, returnFocus } = setup("edit", { description: "Old" });
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-desc").click();
    type(descInput(), "Mine");
    changeRemotely(session, { description: "Theirs" });
    expect(descInput().value).toBe("Mine");
    expect(document.querySelector(".changed-note-text")?.textContent).toBe("Theirs");
    button(".card-panel-save").click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    button(".dialog-cancel").click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(descInput().value).toBe("Mine");
    button(".card-panel-save").click();
    button(".dialog-confirm").click();
    await flush();
    expect(session.send.mock.calls.map((c) => c[1])).toEqual([{ cardId: "card1", description: "Mine" }]);
  });

  it("an untouched description editor sends nothing after a remote change", async () => {
    const { session, returnFocus } = setup("edit", { description: "Old" });
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-desc").click();
    changeRemotely(session, { description: "Theirs" });
    expect(descInput().value).toBe("Theirs");
    button(".card-panel-save").click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a draft that opens again still knows the text it was typed over", async () => {
    const { session, returnFocus } = setup("edit", { description: "Old" });
    openCardPanel(session, "card1", { returnFocus });
    button(".card-panel-edit-desc").click();
    type(descInput(), "Mine");
    button(".card-panel-close").click();
    changeRemotely(session, { description: "Theirs" });
    openCardPanel(session, "card1", { returnFocus });
    expect(descInput().value).toBe("Mine");
    expect(document.querySelector(".changed-note-text")?.textContent).toBe("Theirs");
    button(".card-panel-save").click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog-confirm")).not.toBeNull();
  });
});
