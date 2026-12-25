import { afterEach, describe, expect, it, vi } from "vitest";
import { renderColumn } from "./column";
import type { ColumnCtx } from "./column";
import { archiveCard } from "./archive-undo";
import { makeCard, makeFakeSession, makeState, stubMediaQuery } from "../testutil/fakes";
import { closeToast } from "../ui/toast";
import { closeAllDialogs } from "../ui/dialog";

function makeCtx(role: "owner" | "edit" | "view" = "edit") {
  const session = makeFakeSession(makeState(), role);
  const forms = new Set<string>();
  const drafts = new Map<string, string>();
  let focusRequest: string | null = null;
  const ctx: ColumnCtx = {
    session,
    role: session.role,
    get state() {
      return session.state;
    },
    save: (type, data, eventId) => session.send(type, data, eventId).then((res) => res.ok),
    formOpen: (k) => forms.has(k),
    setFormOpen: (k, open) => {
      if (open) forms.add(k);
      else forms.delete(k);
    },
    draft: (k) => drafts.get(k) ?? "",
    setDraft: (k, v) => drafts.set(k, v),
    requestFocus: (k) => {
      focusRequest = k;
    },
    consumeFocusRequest: (k) => {
      if (focusRequest !== k) return false;
      focusRequest = null;
      return true;
    },
    onCardGone: vi.fn(),
    today: "2026-12-01",
    rerender: vi.fn(),
    clearFilters: vi.fn(),
  };
  return { session, ctx, forms, drafts };
}

// rerenderInto re-renders the column into root (what the board does on state/form changes).
function rerenderInto(root: HTMLElement, ctx: ColumnCtx, col: import("../model/types").Column): void {
  root.replaceChildren(renderColumn(ctx, col));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function key(el: Element, k: string, opts: KeyboardEventInit = {}): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
}

describe("renderColumn", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("draws the visible cards in the given order, skips an unknown id, and ticks the cards of a Done column", () => {
    const { ctx } = makeCtx();
    const col = ctx.state.columns[0]!;
    const drawn = (ids: string[]) => Array.from(renderColumn(ctx, col, ids).querySelectorAll(".card"),
      (card) => card.getAttribute("data-card-id"));
    ctx.state.cards["d1"] = ctx.state.cards.card1!;
    expect(drawn(["card1", "d1"])).toEqual(["card1", "d1"]);
    expect(drawn(["d1", "card1"])).toEqual(["d1", "card1"]);
    expect(drawn(["missing"])).toEqual([]);
    const done = renderColumn(ctx, { ...col, done: true });
    expect(done.querySelector(".finish-star")?.getAttribute("aria-hidden")).toBe("true");
    expect(renderColumn(ctx, col).querySelector(".finish-star")).toBeNull();
  });

  it("repeated Enter and Add during a pending save create just one card", async () => {
    const { ctx, session, forms } = makeCtx();
    forms.add("addcard:colA");
    const root = renderColumn(ctx, ctx.state.columns[0]!);
    const input = root.querySelector<HTMLTextAreaElement>(".add-card-input")!;
    input.value = "Only once";
    key(input, "Enter");
    key(input, "Enter");
    root.querySelector<HTMLButtonElement>(".add-card-submit")!.click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    input.value = "Another";
    key(input, "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(2);
  });

  it("add card sends card.created with after = last card id and keeps the form open", async () => {
    const { session, ctx, drafts } = makeCtx();
    const col = ctx.state.columns[0]!;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, col));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "New card\nsecond line";
    key(ta, "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("card.created");
    expect(data.title).toBe("New card second line"); // newline → space
    expect(data.columnId).toBe("colA");
    expect(data.after).toBe("card2"); // last card of the column
    // form still open, the draft cleared once the save was accepted (P2-FIX-04b)
    expect(drafts.get("addcard:colA")).toBe("");
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(root.querySelector(".add-card-input")).not.toBeNull();
    expect((root.querySelector(".add-card-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("a refused add card gives the typed text back to the box (P2-FIX-04b)", async () => {
    const { session, ctx } = makeCtx();
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "Keep me\nplease";
    ta.dispatchEvent(new Event("input"));
    key(ta, "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(ctx.draft("addcard:colA")).toBe("Keep me\nplease");
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect((root.querySelector(".add-card-input") as HTMLTextAreaElement).value).toBe("Keep me\nplease");
  });

  it("add card refuses an empty title with an inline message and sends nothing", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "   ";
    key(ta, "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".field-error")?.textContent).toBe("Enter a card title.");
  });

  it("after a card was added the form's second button says Done; a form opened again says Cancel (P2-FIX-50)", async () => {
    const { ctx } = makeCtx();
    const col = ctx.state.columns[0]!;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, col));
    const second = (): string | null | undefined => root.querySelector(".add-card-cancel")?.textContent;
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, col);
    expect(second()).toBe("Cancel");
    (root.querySelector(".add-card-input") as HTMLTextAreaElement).value = "One";
    (root.querySelector(".add-card-submit") as HTMLElement).click();
    await flush();
    rerenderInto(root, ctx, col);
    expect(second()).toBe("Done");
    // With the next title in the field the button throws it away, and says so.
    const field = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    field.value = "Two";
    field.dispatchEvent(new Event("input"));
    expect(second()).toBe("Cancel");
    field.value = "";
    field.dispatchEvent(new Event("input"));
    expect(second()).toBe("Done");
    (root.querySelector(".add-card-cancel") as HTMLElement).click();
    rerenderInto(root, ctx, col);
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, col);
    expect(second()).toBe("Cancel");
  });

  it("on a phone the card's menu is a sheet with its title and a row for each other column (P2-FIX-50)", async () => {
    stubMediaQuery(true);
    try {
      const { ctx, session } = makeCtx();
      const col = ctx.state.columns[0]!;
      const root = document.createElement("div");
      document.body.append(root);
      root.append(renderColumn(ctx, col));
      const title = ctx.state.cards[col.cards[0]!]!.title;
      (root.querySelector(".card-actions") as HTMLElement).click();
      const menu = document.querySelector(".menu.menu-sheet") as HTMLElement;
      expect(menu.querySelector(".menu-head-name")?.textContent).toBe(title);
      const others = ctx.state.columns.slice(1);
      const labels = Array.from(menu.querySelectorAll(".menu-label")).map((l) => l.textContent);
      expect(labels).toEqual(["Open", ...others.map((c) => `Move to ${c.title}`), "Move to…", "Archive"]);
      (menu.querySelectorAll(".menu-item")[1] as HTMLElement).click();
      await flush();
      expect(session.send).toHaveBeenCalledWith("card.moved", expect.objectContaining({ cardId: col.cards[0], columnId: others[0]!.columnId }));
    } finally {
      vi.unstubAllGlobals();
      document.body.replaceChildren();
    }
  });

  it("Escape cancels the add-card form", () => {
    const { ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    key(root.querySelector(".add-card-input") as HTMLElement, "Escape");
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(root.querySelector(".add-card-input")).toBeNull();
    expect(root.querySelector(".add-card")).not.toBeNull();
  });

  it("menu: rename via Enter saves column.renamed; Escape restores; empty refused", async () => {
    const { session, ctx, forms } = makeCtx();
    const col = ctx.state.columns[0]!;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, col));
    (root.querySelector(".column-menu") as HTMLElement).click();
    const rename = document.querySelector('[role="menuitem"]') as HTMLElement;
    expect(rename.textContent).toContain("Rename");
    rename.click();
    rerenderInto(root, ctx, col);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("To do");
    input.value = "Backlog";
    key(input, "Enter");
    await flush();
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("column.renamed");
    expect(data).toEqual({ columnId: "colA", title: "Backlog" });
    void forms;
  });

  it("the section is named by the column title, also while the title is renamed (P2-REVIEW)", () => {
    const { ctx } = makeCtx();
    const col = ctx.state.columns[0]!;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, col));
    const section = root.querySelector(".column") as HTMLElement;
    expect(section.getAttribute("aria-label")).toBe("To do");
    expect(section.querySelector("h2")?.getAttribute("id")).toBe("col-title-colA");

    // The rename input replaces the h2 aria-labelledby points at: the label still names the section.
    ctx.setFormOpen("rename:colA", true);
    rerenderInto(root, ctx, col);
    const renaming = root.querySelector(".column") as HTMLElement;
    expect(renaming.querySelector("h2")).toBeNull();
    expect(renaming.querySelector(".column-rename")).not.toBeNull();
    expect(renaming.getAttribute("aria-label")).toBe("To do");
  });

  it("rename with an empty title is refused and sends nothing", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (document.querySelector('[role="menuitem"]') as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    input.value = "   ";
    key(input, "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".field-error")?.textContent).toBe("Enter a column title.");
  });

  it("Rename from the menu focuses and selects the name once (P2-FIX-04b)", async () => {
    const { ctx } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (document.querySelector('[role="menuitem"]') as HTMLElement).click(); // Rename is the first item
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    await flush();
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("To do".length);

    // A later render without a request builds the input again but does not focus it.
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    await flush();
    const again = root.querySelector(".column-rename") as HTMLInputElement;
    expect(again).not.toBe(input);
    expect(again.value).toBe("To do");
    expect(document.activeElement).not.toBe(again);
  });

  it("a refused rename reopens the input with the typed name (P2-FIX-04b)", async () => {
    const { session, ctx } = makeCtx();
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (document.querySelector('[role="menuitem"]') as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    input.value = "Backlog";
    input.dispatchEvent(new Event("input"));
    key(input, "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(ctx.formOpen("rename:colA")).toBe(true); // the form is back
    const again = root.querySelector(".column-rename") as HTMLInputElement;
    expect(again.value).toBe("Backlog");
    expect(document.activeElement).toBe(again);
  });

  it("move left/right send column.moved with the right after values", async () => {
    const { session, ctx } = makeCtx();
    // three columns
    ctx.state.columns.splice(1, 0, { columnId: "colM", title: "Doing", done: false, limit: null, cards: [] });
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[1]!)); // middle column colM
    (root.querySelector(".column-menu") as HTMLElement).click();
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    items.find((i) => i.textContent?.includes("Move left"))?.click();
    await flush();
    let [, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(data).toEqual({ columnId: "colM", after: null }); // two to the left of index 1 → null
    items.length = 0;
    (root.querySelector(".column-menu") as HTMLElement).click();
    const items2 = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    items2.find((i) => i.textContent?.includes("Move right"))?.click();
    await flush();
    [, data] = session.send.mock.calls[1] as [string, Record<string, unknown>];
    expect(data).toEqual({ columnId: "colM", after: "colB" }); // right neighbour
  });

  it("move left is hidden for the first column; move right for the last (P2-16); delete disabled for the only column", () => {
    const { ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!)); // first of two
    (root.querySelector(".column-menu") as HTMLElement).click();
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    expect(items.find((i) => i.textContent?.includes("Move left"))).toBeUndefined(); // hidden at the edge
    expect(items.find((i) => i.textContent?.includes("Move right"))?.disabled).toBe(false);

    // the last column hides Move right instead
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    const rootLast = document.createElement("div");
    rootLast.append(renderColumn(ctx, ctx.state.columns[1]!)); // last of two
    (rootLast.querySelector(".column-menu") as HTMLElement).click();
    const itemsLast = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    expect(itemsLast.find((i) => i.textContent?.includes("Move right"))).toBeUndefined();
    expect(itemsLast.find((i) => i.textContent?.includes("Move left"))?.disabled).toBe(false);

    // only column → delete disabled with hint
    ctx.state.columns = [ctx.state.columns[0]!];
    const root2 = document.createElement("div");
    root2.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root2.querySelector(".column-menu") as HTMLElement).click();
    const items2 = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    const del = items2.find((i) => i.textContent?.includes("Delete"));
    expect(del?.disabled).toBe(true);
    expect(del?.textContent).toContain("A board needs at least one column");
  });

  it("delete an empty column sends column.deleted directly (no dialog)", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[1]!)); // colB, no cards
    (root.querySelector(".column-menu") as HTMLElement).click();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect((session.send.mock.calls[0] as [string, Record<string, unknown>])[1]).toEqual({ columnId: "colB" });
  });

  it("the delete confirm says one card in the singular (P2-FIX-06)", async () => {
    const { ctx } = makeCtx();
    ctx.state.columns[0]!.cards = ["card1"]; // one card
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    expect(document.querySelector(".dialog-backdrop")?.textContent).toContain(
      "Its 1 card is archived; you can restore it from Archived.",
    );
    expect(document.querySelector(".dialog-backdrop")?.textContent).not.toContain("Its 1 card are");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
  });

  it("delete a column with cards asks first; confirm sends, cancel does not", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!)); // colA with 2 cards
    (root.querySelector(".column-menu") as HTMLElement).click();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    const dialog = document.querySelector(".dialog-backdrop");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Its 2 cards are archived; you can restore them from Archived.");
    // cancel first
    (dialog?.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    // again, confirm
    (root.querySelector(".column-menu") as HTMLElement).click();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect((session.send.mock.calls[0] as [string, Record<string, unknown>])[1]).toEqual({ columnId: "colA" });
  });

  it("delete asks about the cards that are there now, not about those of the opened menu (P2-FIX-52)", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[1]!)); // colB, no cards
    (root.querySelector(".column-menu") as HTMLElement).click();
    // Someone else adds a card; a change makes new column objects, as the reducer does.
    const setCards = (cards: string[]): void => {
      session.state.columns[1] = { ...session.state.columns[1]!, cards };
    };
    setCards(["card1"]);
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")?.textContent).toContain("Its 1 card is archived");
    // A second card arrives while the question is open: it is asked again.
    setCards(["card1", "card2"]);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")?.textContent).toContain("Its 2 cards are archived");
    // A card that left meanwhile needs no new question.
    setCards(["card2"]);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("column.deleted", { columnId: "colB" }, expect.any(String));
  });

  it("view role renders no menu and no add-card", () => {
    const { ctx } = makeCtx("view");
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    expect(root.querySelector(".column-menu")).toBeNull();
    expect(root.querySelector(".add-card")).toBeNull();
    expect(root.querySelector(".card")).not.toBeNull();
  });

  it("a blocked card shows the Blocked badge with the active-blocker aria-label (P2-12)", () => {
    const { ctx } = makeCtx();
    ctx.state.cards["card1"]!.blockedBy = ["card2"];
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    const badge = root.querySelector(".card-blocked-badge");
    expect(badge?.textContent).toBe("Blocked");
    expect(badge?.getAttribute("aria-label")).toBe("Blocked by 1 card");

    // The blocker in the done column no longer blocks: no badge on a re-render.
    ctx.state.cards["card2"]!.columnId = "colB";
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(root.querySelector(".card-blocked-badge")).toBeNull();
  });

  it("the Done column menu item toggles and sends column.updated (P2-12)", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!)); // To do, done: false
    (root.querySelector(".column-menu") as HTMLElement).click();
    const item = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find(
      (i) => i.textContent?.includes("Done column"),
    ) as HTMLElement;
    expect(item.getAttribute("aria-checked")).toBe("false");
    item.click();
    await flush();
    let [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("column.updated");
    expect(data).toEqual({ columnId: "colA", done: true });

    // The Done column is checked; clicking sends done: false.
    const root2 = document.createElement("div");
    root2.append(renderColumn(ctx, ctx.state.columns[1]!)); // colB, done: true
    (root2.querySelector(".column-menu") as HTMLElement).click();
    const item2 = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find(
      (i) => i.textContent?.includes("Done column"),
    ) as HTMLElement;
    expect(item2.getAttribute("aria-checked")).toBe("true");
    item2.click();
    await flush();
    [type, data] = session.send.mock.calls[1] as [string, Record<string, unknown>];
    expect(type).toBe("column.updated");
    expect(data).toEqual({ columnId: "colB", done: false });
  });

  it("a done column shows the Done tag in the header (P2-12)", () => {
    const { ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[1]!)); // colB, done: true
    const tag = root.querySelector(".column-done-tag");
    expect(tag?.textContent).toBe("Done");
    expect(tag?.getAttribute("title")).toBe("Cards here count as finished");
    // The To do column has no tag.
    const rootTodo = document.createElement("div");
    rootTodo.append(renderColumn(ctx, ctx.state.columns[0]!));
    expect(rootTodo.querySelector(".column-done-tag")).toBeNull();
  });
});

describe("column card limit (P2-13)", () => {
  it("the header shows the count, or “n / limit”, with the full warning at the limit", () => {
    const { ctx } = makeCtx();
    let root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!)); // no limit
    expect(root.querySelector(".column-count")?.textContent).toBe("2");
    expect(root.querySelector(".column-count")?.getAttribute("aria-label")).toBe("2 cards");
    expect(root.querySelector(".column-count.is-full")).toBeNull();

    ctx.state.columns[0]!.limit = 5;
    root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    expect(root.querySelector(".column-count")?.textContent).toBe("2 / 5");
    expect(root.querySelector(".column-count")?.getAttribute("aria-label")).toBe("2 of 5 cards");
    expect(root.querySelector(".column-count.is-full")).toBeNull();

    ctx.state.columns[0]!.limit = 2;
    root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    expect(root.querySelector(".column-count")?.textContent).toBe("2 / 2");
    expect(root.querySelector(".column-count.is-full")).not.toBeNull();
    expect(root.querySelector(".column-count")?.getAttribute("aria-label")).toBe("2 of 2 cards, column is full");
  });

  it("Set card limit… opens the prompt; the menu shows it on editable boards", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    const item = Array.from(document.querySelectorAll("button")).find((i) => i.textContent === "Set card limit…") as HTMLElement;
    expect(item).not.toBeNull();
    item.click();
    await flush();
    expect(document.querySelector(".dialog-input")).not.toBeNull();
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("add card at the limit asks; cancel sends nothing, confirm sends", async () => {
    const { session, ctx } = makeCtx();
    ctx.state.columns[0]!.limit = 2; // the column already holds 2 cards
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "Third";
    key(ta, "Enter");
    await flush();
    expect(document.querySelector(".dialog-backdrop")).not.toBeNull();
    expect(document.querySelector(".dialog-backdrop")?.textContent).toContain(
      "“To do” already has 2 of 2 cards. Add this card anyway?",
    );
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();

    key(ta, "Enter");
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    const [type, data] = session.send.mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("card.created");
    expect(data.title).toBe("Third");
  });

  it("deleting an empty column still needs no dialog (FR-BOARD-02: with cards asks first)", async () => {
    const { session, ctx } = makeCtx();
    ctx.state.columns[0]!.cards = [];
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[])
      .find((i) => i.textContent?.includes("Delete"))
      ?.click();
    await flush();
    expect(document.querySelector(".dialog-backdrop")).toBeNull();
    expect(session.send).toHaveBeenCalledWith("column.deleted", { columnId: "colA" }, expect.any(String));
  });

  it("wraps card titles in .card-title and places badges inside .card-meta only when present (P2-FIX-17)", () => {
    const { ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    const cards = Array.from(root.querySelectorAll(".card"));
    expect(cards).toHaveLength(2);
    expect(cards[0]?.querySelector(".card-title")?.textContent).toBe("First");
    expect(cards[0]?.querySelector(".card-meta")).toBeNull();

    ctx.state.cards["card1"]!.priority = "high";
    ctx.state.cards["card1"]!.dueDate = "2026-12-01";
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const updated = root.querySelector('.card[data-card-id="card1"]');
    expect(updated?.querySelector(".card-title")?.textContent).toBe("First");
    const meta = updated?.querySelector(".card-meta");
    expect(meta).not.toBeNull();
    expect(meta?.querySelector(".card-priority")?.textContent).toBe("High");
    expect(meta?.querySelector(".card-due")).not.toBeNull();
  });
});

describe("board clarity on a tile and in a column (P2-FIX-34)", () => {
  afterEach(() => {
    closeToast();
    document.body.replaceChildren();
  });

  it("each count badge starts with an icon and keeps its words as the accessible name", () => {
    const { ctx } = makeCtx();
    const card = ctx.state.cards["card1"]!;
    card.checklist = [
      { itemId: "item0000001", text: "a", done: true },
      { itemId: "item0000002", text: "b", done: false },
    ];
    card.comments = [{ commentId: "comment0001", by: "m1", at: 1, text: "x", edited: false }];
    card.links = [
      { linkId: "link0000001", url: "https://example.com/", title: "" },
      { linkId: "link0000002", url: "https://example.org/", title: "" },
    ];
    card.blockedBy = ["card2"];
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    const tile = root.querySelector('.card[data-card-id="card1"]')!;
    const expected: Array<[string, string, string, string]> = [
      [".card-checklist-badge", "icon-checklist", "1/2", "Checklist: 1 of 2 done"],
      [".card-comment-badge", "icon-comment", "1", "1 comment"],
      [".card-link-badge", "icon-link", "2", "2 links"],
      [".card-blocked-badge", "icon-blocked", "Blocked", "Blocked by 1 card"],
    ];
    for (const [selector, icon, text, name] of expected) {
      const badge = tile.querySelector(selector)!;
      // The icon comes first and is decoration; the text after it is unchanged.
      expect(badge.firstElementChild?.getAttribute("class")).toBe(`icon ${icon}`);
      expect(badge.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
      expect(badge.textContent).toBe(text);
      expect(badge.getAttribute("aria-label")).toBe(name);
    }
    // A card without these has no badge and so no icon.
    expect(root.querySelector('.card[data-card-id="card2"] .icon')).toBeNull();
  });

  it("“No cards yet” hides while the add-card box of that column is open, and comes back", () => {
    const { ctx } = makeCtx();
    const empty = ctx.state.columns[1]!;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, empty));
    expect(root.querySelector(".empty-note")?.textContent).toBe("No cards yet");
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, empty);
    expect(root.querySelector(".add-card-input")).not.toBeNull();
    expect(root.querySelector(".empty-note")).toBeNull();
    (root.querySelector(".add-card-cancel") as HTMLElement).click();
    rerenderInto(root, ctx, empty);
    expect(root.querySelector(".empty-note")?.textContent).toBe("No cards yet");
    // The box of another column changes nothing here.
    ctx.setFormOpen("addcard:colA", true);
    rerenderInto(root, ctx, empty);
    expect(root.querySelector(".empty-note")?.textContent).toBe("No cards yet");
  });

  it("Archive in the tile menu shows “Card archived” with Undo, and Undo restores the card", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector('[data-focus-key="card-actions:card1"]') as HTMLElement).click();
    const archive = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((b) => b.textContent === "Archive")!;
    archive.click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("card.archived", { cardId: "card1" }, expect.any(String));
    const toast = document.querySelector(".toast")!;
    expect(toast.querySelector(".toast-text")?.textContent).toBe("Card archived");
    expect(toast.querySelector(".toast-action")?.textContent).toBe("Undo");

    // The fake session does not apply events: the card is archived by hand, as the reducer would.
    ctx.state.cards["card1"]!.archived = true;
    (toast.querySelector(".toast-action") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".toast")).toBeNull();
    expect(session.send).toHaveBeenCalledWith("card.restored", { cardId: "card1" });
  });

  // cards is the column when Undo has restored the card, last as the reducer puts it.
  it.each([
    ["the first card to the top", "card1", ["card2", "card3", "card1"], null],
    ["a card under the one it was under", "card2", ["card3", "card1", "new", "card2"], "card1"],
    ["the last card to where it is already", "card3", ["card1", "card2", "card3"], undefined],
    ["a card to the bottom when the one above it is gone", "card2", ["card3", "card2"], undefined],
    ["a card that was alone", "card1", ["card1"], undefined, ["card1"]],
    ["a first card whose column is gone", "card1", null, undefined],
  ])("Undo brings %s (P3-FIX-13)", async (_, cardId, cards, after, before = ["card1", "card2", "card3"]) => {
    const { session, ctx } = makeCtx();
    const { state } = session;
    for (const id of before) state.cards[id] = makeCard({ title: id });
    state.columns[0]!.cards = before;
    await archiveCard(ctx.session, cardId, ctx.save);
    state.cards[cardId]!.archived = true;
    if (cards === null) state.columns.shift();
    else state.columns[0]!.cards = cards;
    session.send.mockClear();
    document.querySelector<HTMLElement>(".toast-action")?.click();
    await flush();
    const move = ["card.moved", { cardId, columnId: "colA", after }];
    expect(session.send.mock.calls).toEqual([["card.restored", { cardId }], ...(after === undefined ? [] : [move])]);
  });

  it("a refused archive shows no toast, and a refused Undo says why", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    const archiveFromMenu = (): void => {
      (root.querySelector('[data-focus-key="card-actions:card1"]') as HTMLElement).click();
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find((b) => b.textContent === "Archive")!
        .click();
    };
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    archiveFromMenu();
    await flush();
    expect(document.querySelector(".toast")).toBeNull();

    archiveFromMenu();
    await flush();
    ctx.state.cards["card1"]!.archived = true;
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
    (document.querySelector(".toast-action") as HTMLElement).click();
    await flush();
    const refusal = document.querySelector(".toast")!;
    expect(refusal.classList.contains("toast-alert")).toBe(true);
    expect(refusal.querySelector(".toast-text")?.textContent).toBe("You are offline.");
    expect(refusal.querySelector(".toast-action")).toBeNull();
  });
});

describe("the column forms' error messages (P2-FIX-21)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });
  const shown = (root: HTMLElement): string => {
    const el = root.querySelector<HTMLElement>(".field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };

  it("add card: the message stays across a rebuild, leaves on typing and after Cancel", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    let ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "   ";
    ta.dispatchEvent(new Event("input"));
    key(ta, "Enter");
    await flush();
    rerenderInto(root, ctx, ctx.state.columns[0]!); // what a change by another person does
    expect(shown(root)).toBe("Enter a card title.");
    expect((root.querySelector(".add-card-input") as HTMLTextAreaElement).value).toBe("   ");

    ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "A";
    ta.dispatchEvent(new Event("input"));
    expect(shown(root)).toBe("");
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(shown(root)).toBe("");

    // Refused again, cancelled, opened again: no message is left over.
    ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    ta.value = "";
    key(ta, "Enter");
    await flush();
    expect(shown(root)).toBe("Enter a card title.");
    (root.querySelector(".add-card-cancel") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(root.querySelector(".add-card-input")).not.toBeNull();
    expect(shown(root)).toBe("");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("add card: the message leaves when the card is added", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".add-card") as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const ta = root.querySelector(".add-card-input") as HTMLTextAreaElement;
    key(ta, "Enter");
    await flush();
    expect(shown(root)).toBe("Enter a card title.");
    ta.value = "Real card"; // no input event: the submit itself clears the message
    key(ta, "Enter");
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(shown(root)).toBe("");
  });

  it("rename: the message stays across a rebuild", async () => {
    const { session, ctx } = makeCtx();
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    (root.querySelector(".column-menu") as HTMLElement).click();
    (document.querySelector('[role="menuitem"]') as HTMLElement).click();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    key(input, "Enter");
    await flush();
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    expect(root.querySelector(".column-header .field-error")?.textContent).toBe("Enter a column title.");
    expect((root.querySelector(".column-rename") as HTMLInputElement).value).toBe("   ");
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe("the card count's accessible name (P2-FIX-24)", () => {
  function nameOf(cards: string[], limit: number | null): string | null | undefined {
    const { ctx } = makeCtx();
    ctx.state.columns[0]!.cards = cards;
    ctx.state.columns[0]!.limit = limit;
    const root = document.createElement("div");
    root.append(renderColumn(ctx, ctx.state.columns[0]!));
    return root.querySelector(".column-count")?.getAttribute("aria-label");
  }

  it("says “1 card” for one card and “cards” for none or several", () => {
    expect(nameOf(["card1"], null)).toBe("1 card");
    expect(nameOf([], null)).toBe("0 cards");
    expect(nameOf(["card1", "card2"], null)).toBe("2 cards");
  });

  it("counts against the limit in words: “of 1 card”, “of 3 cards”", () => {
    expect(nameOf([], 1)).toBe("0 of 1 card");
    expect(nameOf(["card1"], 1)).toBe("1 of 1 card, column is full");
    expect(nameOf(["card1"], 3)).toBe("1 of 3 cards");
  });
});

describe("a click on the column name renames it (P2-FIX-35)", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("opens the rename field with the name, as “Rename” in the menu does", () => {
    const { ctx, forms, drafts } = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const title = root.querySelector(".column-title") as HTMLElement;
    expect(title.classList.contains("is-editable")).toBe(true);
    title.click();
    expect(forms.has("rename:colA")).toBe(true);
    expect(drafts.get("rename:colA")).toBe("To do");
    expect(ctx.rerender).toHaveBeenCalledTimes(1);
    // The board renders again: the field is there with the name, and takes the focus.
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    expect(input.value).toBe("To do");
    expect(root.querySelector(".column-title")).toBeNull();
    // The menu is still there for the keyboard.
    expect(root.querySelector(".column-menu")).not.toBeNull();
  });

  it("does nothing on a view link", () => {
    const { ctx, forms } = makeCtx("view");
    const root = document.createElement("div");
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const title = root.querySelector(".column-title") as HTMLElement;
    expect(title.classList.contains("is-editable")).toBe(false);
    title.click();
    expect(forms.size).toBe(0);
    expect(ctx.rerender).not.toHaveBeenCalled();
  });

  it("the rename error is a child of the header, after the field: the stylesheet gives it its own line", () => {
    const { ctx, forms } = makeCtx();
    forms.add("rename:colA");
    const root = document.createElement("div");
    document.body.append(root);
    rerenderInto(root, ctx, ctx.state.columns[0]!);
    const input = root.querySelector(".column-rename") as HTMLInputElement;
    input.value = "  ";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const error = root.querySelector(".column-header > .field-error") as HTMLElement;
    expect(error.textContent).toBe("Enter a column title.");
    expect(error.previousElementSibling).toBe(input);
  });
});

describe("a column that someone else renames while its rename field is open", () => {
  afterEach(() => {
    closeAllDialogs();
    document.body.replaceChildren();
  });

  function openRename() {
    const made = makeCtx();
    const root = document.createElement("div");
    document.body.append(root);
    const draw = () => rerenderInto(root, made.ctx, made.ctx.state.columns[0]!);
    made.ctx.rerender = draw;
    draw();
    root.querySelector<HTMLElement>(".column-title")!.click();
    const input = () => root.querySelector<HTMLInputElement>(".column-rename")!;
    const renameRemotely = (title: string) => {
      made.ctx.state.columns[0]!.title = title;
      draw();
    };
    const type = (text: string) => {
      input().value = text;
      input().dispatchEvent(new Event("input", { bubbles: true }));
    };
    return { ...made, root, input, renameRemotely, type };
  }

  it("an untouched field takes the new name over and leaving it sends nothing", async () => {
    const { session, root, input, renameRemotely } = openRename();
    renameRemotely("Theirs");
    expect(input().value).toBe("Theirs");
    input().dispatchEvent(new FocusEvent("blur"));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".column-rename")).toBeNull();
  });

  it("a typed name is not saved over the new one on blur; Enter asks first", async () => {
    const { session, root, input, renameRemotely, type } = openRename();
    type("Mine");
    renameRemotely("Theirs");
    expect(root.querySelector(".changed-note-text")?.textContent).toBe("Theirs");
    input().dispatchEvent(new FocusEvent("blur"));
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(input().value).toBe("Mine");
    key(input(), "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>(".dialog-confirm")!.click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send.mock.calls[0]!.slice(0, 2)).toEqual(["column.renamed", { columnId: "colA", title: "Mine" }]);
  });

  it("“Use this name” drops the typed name", async () => {
    const { session, root, input, renameRemotely, type } = openRename();
    type("Mine");
    renameRemotely("Theirs");
    root.querySelector<HTMLElement>(".changed-note-take")!.click();
    expect(input().value).toBe("Theirs");
    key(input(), "Enter");
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });
});
