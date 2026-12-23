// field-errors.spec.ts (P2-FIX-21): an inline error message stays until the user edits the field or
// the action succeeds. Every view rebuilds on a change by another person, and Chromium is where the
// message used to vanish while the typed value stayed.
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { addCard, card, createRoom, mark, openAndJoin, roomMenu } from "./helpers";

test.describe("inline error messages survive live updates (P2-FIX-21)", () => {
  let b: Page;
  let ctxB: BrowserContext | null = null;

  test.beforeEach(async ({ page, browser }: { page: Page; browser: Browser }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const created = await createRoom(page, { roomName: `Errors ${mark()}`, displayName: `Ana ${mark()}` });
    ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    b = await ctxB.newPage();
    await openAndJoin(b, created.edit, `Bo ${mark()}`);
  });

  test.afterEach(async () => {
    await ctxB?.close();
    ctxB = null;
  });

  test("B adds a link without https://, A then adds a card, B still sees the message", async ({ page }) => {
    const first = `First ${mark()}`;
    await addCard(page, "To do", first);
    await card(b, first).click();
    const form = b.locator(".card-panel .link-form");
    await b.locator(".card-panel .link-open").click();
    await form.locator(".link-url-input").fill("example.com");
    await form.locator(".link-add-button").click();
    const error = form.locator(".field-error");
    await expect(error).toHaveText("Links must start with http:// or https://.");
    await expect(error).toBeVisible();

    // A's change reaches B: the board and the open panel are rebuilt.
    const second = `Second ${mark()}`;
    await addCard(page, "To do", second);
    await expect(card(b, second)).toBeVisible({ timeout: 5000 });

    await expect(error).toBeVisible();
    await expect(error).toHaveText("Links must start with http:// or https://.");
    await expect(form.locator(".link-url-input")).toHaveValue("example.com");
    await expect(b.locator(".card-panel .link-item")).toHaveCount(0);

    // Editing the field takes the message away; adding the corrected link keeps it away.
    await form.locator(".link-url-input").fill("https://example.com");
    await expect(error).toBeHidden();
    await form.locator(".link-add-button").click();
    await expect(b.locator(".card-panel .link-item")).toHaveCount(1);
    await expect(b.locator(".card-panel .link-form .field-error")).toBeHidden();
  });

  test("the duplicate-label message shows, stays on its own and through A's change", async ({ page }) => {
    await roomMenu(b, "labels");
    const panel = b.locator(".labels-panel");
    const name = `Bug${mark()}`.slice(0, 30);
    await panel.locator(".label-name-input").fill(name);
    await panel.locator(".label-create").click();
    await expect(panel.locator(".label-chip", { hasText: name })).toBeVisible();

    await panel.locator(".label-name-input").fill(name.toUpperCase());
    await panel.locator(".label-create").click();
    const error = panel.locator(".label-new .field-error");
    await expect(error).toHaveText("A label with this name already exists.");
    await expect(error).toBeVisible();

    // The pre-check saw it go within 0.8 s with nobody acting: look again after 1.5 s.
    await b.waitForTimeout(1500);
    await expect(error).toBeVisible();
    await expect(error).toHaveText("A label with this name already exists.");

    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: 5000 });
    await expect(error).toBeVisible();
    await expect(panel.locator(".label-name-input")).toHaveValue(name.toUpperCase());
    await expect(panel.locator(".label-chip")).toHaveCount(1);

    await panel.locator(".label-name-input").fill("Other");
    await expect(error).toBeHidden();
  });
});
