// keyboard.spec.ts (P2-16, FR-BOARD-05): a card moves with the keyboard alone — Space picks it up,
// the arrow keys move the preview, Space drops it — the move survives a reload, and Escape cancels
// without sending anything. The announcements go to the polite live region.
import { expect, test } from "@playwright/test";
import { addCard, createRoom, mark, waitForStoredChanges } from "./helpers";

test.describe("keyboard moves (P2-16)", () => {
  test("Space, arrows, Space move a card into Doing and keep it there; Escape cancels", async ({ page }) => {
    await createRoom(page);
    const cardTitle = `Keyboard card ${mark()}`;
    await addCard(page, "To do", cardTitle);
    const todo = page.locator("section.column", { hasText: "To do" }).first();
    const doing = page.locator("section.column", { hasText: "Doing" }).first();
    const tile = todo.locator(".card-open", { hasText: cardTitle }).first();
    const live = page.locator('[aria-live="polite"]');

    // Pick up: the tile is marked and the announcement names the card.
    await tile.focus();
    await page.keyboard.press("Space");
    await expect(page.locator(".card.is-picked")).toHaveCount(1);
    await expect(live).toContainText(`Picked up “${cardTitle}”.`);

    // One column right: the preview shows the card in Doing before the drop, and the announcement
    // names the whole position (the column is empty at this point: 1 of 1).
    await page.keyboard.press("ArrowRight");
    await expect(doing.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await expect(live).toHaveText(`“${cardTitle}”, “Doing”, position 1 of 1.`);

    // Drop: the tile stays in Doing and nothing is picked any more.
    await page.keyboard.press("Space");
    await expect(page.locator(".card.is-picked")).toHaveCount(0);
    await expect(doing.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await expect(live).toHaveText(`Dropped “${cardTitle}” in “Doing”, position 1 of 1.`);

    // The move is stored: after a reload the card is still in Doing. Waiting for the confirmation
    // keeps the reload from reading the board before the move reached the server (P2-FIX-14).
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    const doingAfter = page.locator("section.column", { hasText: "Doing" }).first();
    await expect(doingAfter.locator(".card-open", { hasText: cardTitle })).toBeVisible();

    // Escape cancels a pick-up: the card does not move.
    const tileAgain = doingAfter.locator(".card-open", { hasText: cardTitle }).first();
    await tileAgain.focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator('section.column', { hasText: "To do" }).first().locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(live).toContainText("Move cancelled.");
    await expect(doingAfter.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator('section.column', { hasText: "Doing" }).first().locator(".card-open", { hasText: cardTitle })).toBeVisible();
  });

  test("after a column is deleted the focus is on the menu button of its neighbour (P2-FIX-50)", async ({ page }) => {
    await createRoom(page);
    const menus = page.locator("section.column .column-menu");
    await expect(menus).toHaveCount(3);
    await menus.nth(1).focus();
    await page.keyboard.press("Enter");
    await page.locator(".menu .menu-item", { hasText: "Delete" }).press("Enter");
    await expect(menus).toHaveCount(2);
    await expect(menus.nth(1)).toBeFocused();
  });
});
