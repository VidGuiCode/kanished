// drag.spec.ts (P1-13): mouse drag and drop of a card to another column and of a column to the first
// position, persisted across a reload; the click after a drag does not open the card panel.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { addCard, boxOf, createRoom, mark, openBoard, waitForStoredChanges } from "./helpers";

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
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator("section.column .column-title").first()).toHaveText("Doing");
    const doingAfter = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
    await expect(doingAfter.locator(".card", { hasText: cardTitle })).toBeVisible();
  });
});
