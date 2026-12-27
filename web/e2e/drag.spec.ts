// drag.spec.ts (P1-13): mouse drag and drop of a card to another column and of a column to the first
// position, persisted across a reload; the click after a drag does not open the card panel.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { addCard, boxOf, createRoom, mark, onLayer, openAndJoin, openBoard, roomMenu, waitForStoredChanges } from "./helpers";

// dragMouse performs a mouse drag from the centre of `from` to the centre of `to`. Both ends are
// waited for first: the board redraws on every change, so a locator can point at an element that
// is being replaced (P2-FIX-12). The drop target is often an empty card list, which has no height
// and is therefore attached but not "visible" to Playwright, so only the source must be visible.
async function dragMouse(page: Page, from: Locator, to: Locator): Promise<void> {
  await expect(from).toBeVisible();
  await expect(to).toBeAttached();
  const a = await boxOf(from);
  const b = await boxOf(to);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 });
  await page.mouse.up();
}

test.describe("drag and drop", () => {
  test("card to another column and column to first position survive a reload; click after drag is swallowed", async ({ page }) => {
    await createRoom(page);
    await openBoard(page);
    const cardTitle = `Drag me ${mark()}`;
    await addCard(page, "To do", cardTitle);
    await addCard(page, "To do", `Stays ${mark()}`);
    await waitForStoredChanges(page); // the board must not be mid-save when the drag starts

    const todo = page.locator("section.column", { has: page.locator(".column-title", { hasText: "To do" }) });
    const doing = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
    const card = todo.locator(".card", { hasText: cardTitle });

    // Drag the card into the Doing column's card list.
    await dragMouse(page, card, doing.locator(".cards"));
    await expect(doing.locator(".card", { hasText: cardTitle })).toBeVisible();
    await expect(todo.locator(".card", { hasText: cardTitle })).toHaveCount(0);
    // The click after the drag did not open the panel.
    await expect(page.locator(".card-panel")).toHaveCount(0);

    // Drag the Doing column (by its header, not a button) to the first position.
    await waitForStoredChanges(page); // the card move above is stored before the next drag
    const firstTitle = await page.locator("section.column .column-title").first().textContent();
    expect(firstTitle).toBe("To do");
    const todoHeader = todo.locator(".column-header .column-title");
    const doingHeader = doing.locator(".column-header .column-title");
    await dragMouse(page, doingHeader, todoHeader);
    await expect(page.locator("section.column .column-title").first()).toHaveText("Doing");

    await waitForStoredChanges(page);
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await doing.locator(".card", { hasText: cardTitle }).click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    // Reload: the new order and the moved card are kept. The column move is stored first, or the
    // reload would read the old order from the server (P2-FIX-14).
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator("section.column .column-title").first()).toHaveText("Doing");
    const doingAfter = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
    await expect(doingAfter.locator(".card", { hasText: cardTitle })).toBeVisible();
  });

  test("a card is reordered inside a column over its limit without a question (P2-FIX-52)", async ({ page }) => {
    await createRoom(page);
    const col = page.locator("section.column").first();
    await addCard(page, "To do", "Upper");
    await addCard(page, "To do", "Lower");
    await col.locator(".column-menu").click();
    await page.getByRole("menuitem", { name: "Set card limit…" }).click();
    await page.locator(".dialog-input").fill("1");
    await page.locator(".dialog-confirm").click();
    await expect(col.locator(".column-count")).toHaveText("2 / 1");
    await waitForStoredChanges(page);
    await dragMouse(page, col.locator(".card", { hasText: "Lower" }), col.locator(".card", { hasText: "Upper" }));
    await expect(col.locator(".card .card-title")).toHaveText(["Lower", "Upper"]);
    await expect(page.locator(".dialog")).toHaveCount(0);
  });

  // What the unit tests cannot show: a real list that scrolls under a real pointer.
  test("the wheel during a drag: the card lands under the pointer, not where the pointer was before the scroll", async ({ page }) => {
    test.setTimeout(60_000);
    await createRoom(page);
    await openBoard(page);
    const doing = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
    const mover = `Mover ${mark()}`;
    await addCard(page, "To do", mover);
    await doing.locator(".add-card").click();
    const input = doing.locator(".add-card-input");
    for (let i = 0; i < 24; i++) {
      await input.fill(`C${String(i).padStart(2, "0")} ${mark()}`);
      await input.press("Enter");
      await expect(doing.locator(".card")).toHaveCount(i + 1);
    }
    await doing.locator(".add-card-cancel").click();
    await waitForStoredChanges(page);

    const list = doing.locator("ol.cards");
    await list.evaluate((el) => (el.scrollTop = 0));
    const from = await boxOf(page.locator(".card", { hasText: mover }));
    const box = await boxOf(list);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 5 });
    await expect(doing.locator(".drop-placeholder")).toBeAttached();
    await page.mouse.wheel(0, 700);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(400);
    // The pointer stands still: the placeholder comes to it.
    const gap = (): Promise<number> =>
      doing.locator(".drop-placeholder").evaluate((el, py) => {
        const r = el.getBoundingClientRect();
        return Math.max(r.top - py, py - r.bottom, 0);
      }, y);
    await expect.poll(gap).toBeLessThan(120);
    await page.mouse.up();
    const landed = doing.locator(".card", { hasText: mover });
    await expect(landed).toBeVisible();
    await waitForStoredChanges(page);
    const after = await boxOf(landed);
    expect(Math.abs(after.y + after.height / 2 - y)).toBeLessThan(200);
    const titles = await doing.locator(".card-title").allTextContents();
    expect(titles.findIndex((t) => t.includes(mover))).toBeGreaterThan(5);
  });

  test("the grabbed point of a card stays under the pointer across the board", async ({ page }) => {
    await createRoom(page);
    const title = `Held ${mark()}`;
    await addCard(page, "To do", title);
    const at = await boxOf(page.locator(".card", { hasText: title }));
    const start = { x: at.x + 40, y: at.y + 20 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // held is where the ghost lies from the pointer.
    const held = async (x: number, y: number): Promise<{ x: number; y: number }> => {
      await page.mouse.move(x, y, { steps: 5 });
      const g = await boxOf(page.locator(".drag-ghost"));
      return { x: g.x - x, y: g.y - y };
    };
    const near = await held(start.x + 20, start.y + 10);
    const far = await held(start.x + 700, start.y + 400);
    expect(Math.abs(far.x - near.x)).toBeLessThan(1);
    expect(Math.abs(far.y - near.y)).toBeLessThan(1);
    expect(near.y).toBeLessThan(0); // the pointer is on the card
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await waitForStoredChanges(page);
  });

  test("a press released on the header leaves nothing on the pointer", async ({ page }) => {
    await createRoom(page);
    await openBoard(page);
    const title = `Stay ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    const card = page.locator(".card", { hasText: title });
    const a = await boxOf(card);
    const doing = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
    const b = await boxOf(doing);
    // One quick step from the card to the header: the board sees no move before the release.
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(600, 5);
    await page.mouse.up();
    await page.mouse.move(b.x + b.width / 2, b.y + 100, { steps: 5 });
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.locator("section.column", { has: page.locator(".column-title", { hasText: "To do" }) }).locator(".card", { hasText: title })).toBeVisible();
  });

  test("a full column that gets another name while the question is open takes no dragged card (P2-FIX-50)", async ({ page, browser }) => {
    const { edit } = await createRoom(page);
    await addCard(page, "To do", "Mover");
    await addCard(page, "Doing", "Resident");
    const doing = page.locator("section.column").nth(1);
    await doing.locator(".column-menu").click();
    await page.locator(".menu-item", { hasText: "Set card limit" }).click();
    await page.locator(".dialog input").fill("1");
    await page.locator(".dialog-confirm").click();
    await waitForStoredChanges(page);
    const other = await browser.newContext({ reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, edit, `Bo ${mark()}`);

    await dragMouse(page, page.locator(".card", { hasText: "Mover" }), doing.locator(".cards"));
    await expect(page.locator(".dialog")).toContainText("Column is full");
    await second.locator("section.column").nth(1).locator(".column-menu").click();
    await second.locator(".menu-item", { hasText: "Rename" }).click();
    await second.locator(".column-rename").fill("Blue");
    await second.keyboard.press("Enter");
    await expect(doing.locator(".column-title")).toHaveText("Blue");
    await page.locator(".dialog-confirm").click();
    await expect(page.locator(".toast")).toContainText("“Doing” is now “Blue”. The card was not moved.");
    await expect(page.locator("section.column").first().locator(".card", { hasText: "Mover" })).toHaveCount(1);
    await other.close();
  });

  test("a column that gets another name while the card is in the hand does not take it (P2-FIX-58)", async ({ page, browser }) => {
    const { owner } = await createRoom(page);
    await addCard(page, "To do", "Mover");
    await waitForStoredChanges(page);
    const other = await browser.newContext({ reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, owner, `Bo ${mark()}`);

    const doing = page.locator("section.column").nth(1);
    const from = await boxOf(page.locator(".card", { hasText: "Mover" }));
    const to = await boxOf(doing);
    await page.mouse.move(from.x + 40, from.y + 20);
    await page.mouse.down();
    await page.mouse.move(to.x + 100, to.y + 120, { steps: 10 });
    await second.locator("section.column").nth(1).locator(".column-menu").click();
    await second.locator(".menu-item", { hasText: "Rename" }).click();
    await second.locator(".column-rename").fill("Blue");
    await second.keyboard.press("Enter");
    await expect(second.locator(".column-title", { hasText: "Blue" })).toBeVisible();
    // The board stands still while the card is in the hand; the header does not. The new name of the
    // room, which is sent after the one of the column, tells that both are there.
    await roomMenu(second, "rename");
    await second.fill("#rename-input", "Second");
    await second.click(".dialog-confirm");
    await expect(page.locator(".board-name")).toContainText("Second");
    await expect(doing.locator(".column-title")).toHaveText("Doing");
    await page.mouse.up();
    await expect(page.locator(".toast")).toContainText("“Doing” is now “Blue”. The card was not moved.");
    await expect(page.locator("section.column").first().locator(".card", { hasText: "Mover" })).toHaveCount(1);
    await other.close();
  });
});
