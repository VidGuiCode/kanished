// dialogs.spec.ts (P2-FIX-32, UX audit 2026-12-10 findings 14, 35 and 36): one rule for every
// dialog. A question asked from a card takes the focus and Escape closes it before the card; it
// never stays open after its card closed; Share has the focus on its first Copy button and Escape
// closes it at once; a question about something that cannot be undone starts on Cancel, so Enter
// right after it opened deletes nothing.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, createRoom, joinRoom, linksOf, labelMenu, mark, openWay, roomMenu, waitForStoredChanges } from "./helpers";

const T = 5000;

const tile = (page: Page, title: string) => page.locator(".card", { hasText: title }).first();

// expectStartsOnCancel checks an open question: the focus is on its Cancel button, and Enter (the
// key a hurried person presses) closes it without doing the dangerous thing.
async function expectStartsOnCancel(page: Page, title: string): Promise<void> {
  const dialog = page.locator(".dialog", { hasText: title });
  await expect(dialog).toBeVisible({ timeout: T });
  await expect(dialog.locator(".dialog-cancel")).toBeFocused({ timeout: T });
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0, { timeout: T });
}

test.describe("dialogs take the focus and start safe (P2-FIX-32)", () => {
  test.describe.configure({ timeout: 60_000 });

  test("Delete card with a picker open: the question has the focus, Escape closes it first, then the card", async ({ page }) => {
    await createRoom(page);
    const title = `Dialog ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    await tile(page, title).click();
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });

    for (const picker of [".assignee-assign", ".label-edit"]) {
      await page.click(picker);
      await page.click(".card-panel-delete");
      const dialog = page.locator(".dialog", { hasText: "Delete card?" });
      await expect(dialog).toBeVisible({ timeout: T });
      // The picker closed behind the question and gave the focus to its own button: the question
      // has it all the same.
      await expect(dialog.locator(".dialog-cancel")).toBeFocused({ timeout: T });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0, { timeout: T });
      await expect(page.locator(".card-panel")).toBeVisible();
      // The focus is back in the card, on the button that asked.
      await expect(page.locator(".card-panel-delete")).toBeFocused({ timeout: T });
    }
    // Only now Escape closes the card, and the card still exists.
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(tile(page, title)).toBeVisible();
  });

  test("a question never stays open after its card closed", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Dialogs ${mark()}` });
    const { edit } = await linksOf(owner);
    const title = `Gone ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    const other = await browser.newContext();
    try {
      const page2 = await other.newPage();
      await page2.goto(edit);
      await joinRoom(page2, `Bo ${mark()}`);
      await expect(tile(page2, title)).toBeVisible({ timeout: T });

      await tile(page, title).click();
      await page.click(".card-panel-delete");
      await expect(page.locator(".dialog", { hasText: "Delete card?" })).toBeVisible({ timeout: T });

      // The other person deletes the card: the panel closes and takes its question along.
      await tile(page2, title).click();
      await page2.click(".card-panel-delete");
      await page2.locator(".dialog-confirm", { hasText: "Delete card" }).click();
      await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
      await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });
      await expect(page.locator(".dialog-backdrop")).toHaveCount(0);
    } finally {
      await other.close();
    }
  });

  test("Share: the focus is on the first Copy button, by mouse and by keyboard, and Escape closes it at once", async ({ page }) => {
    await createRoom(page);
    await waitForStoredChanges(page);
    const firstCopy = page.locator(".share-row").first().locator(".share-copy");

    await page.click(".share-button");
    await expect(firstCopy).toBeFocused({ timeout: T });
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".share-button")).toBeFocused({ timeout: T });

    await page.keyboard.press("Enter"); // the focused Share button
    await expect(firstCopy).toBeFocused({ timeout: T });
    // A click on plain text in the dialog takes the focus from every control; Escape still closes.
    await page.locator(".dialog h2").click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });
  });

  test("every question about something that cannot be undone starts on Cancel", async ({ page }) => {
    await createRoom(page);
    const title = `Safe ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    // Delete column (it holds a card, so the question shows).
    const column = page.locator("section.column", { has: page.locator(".column-title", { hasText: "To do" }) }).first();
    await column.locator(".column-menu").click();
    await page.locator('[role="menuitem"]', { hasText: "Delete" }).click();
    await expectStartsOnCancel(page, "Delete column “To do”?");
    await expect(tile(page, title)).toBeVisible();

    // Delete card.
    await tile(page, title).click();
    await page.click(".card-panel-delete");
    await expectStartsOnCancel(page, "Delete card?");
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(tile(page, title)).toBeVisible();

    // Delete label.
    const label = `Label ${mark()}`;
    await roomMenu(page, "labels");
    await page.fill(".labels-panel .label-name-input", label);
    await page.keyboard.press("Enter");
    const row = page.locator(".labels-panel .label-row", { hasText: label });
    await expect(row).toBeVisible({ timeout: T });
    await labelMenu(page, label, "Delete");
    await expectStartsOnCancel(page, "Delete label “");
    await expect(row).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".labels-panel")).toHaveCount(0, { timeout: T });

    // Reset link.
    await waitForStoredChanges(page);
    await page.click(".share-button");
    const viewRow = page.locator('.share-row[data-role="view"]');
    const before = await viewRow.locator(".share-link").inputValue();
    await viewRow.locator(".share-reset").click();
    await expectStartsOnCancel(page, "Reset the view link?");
    await expect(viewRow.locator(".share-link")).toHaveValue(before);
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });

    // Revoke token.
    const token = `Token ${mark()}`;
    await roomMenu(page, "tokens");
    await openWay(page, "Private");
    await page.fill(".token-name-input", token);
    await page.click(".token-create");
    await page.click(".token-done");
    const tokenRow = page.locator(".token-row", { hasText: token });
    await expect(tokenRow).toBeVisible({ timeout: T });
    await tokenRow.locator(".token-revoke").click();
    await expectStartsOnCancel(page, `Revoke the token “${token}”?`);
    await expect(tokenRow).toBeVisible();
  });
});
