// links.spec.ts (P2-20, FR-LINK-05, FR-LINK-06, FR-SYNC-01): three browsers on one board where the
// owner replaces one link. The browser that held the replaced link is told at once, the other link
// keeps working and still gets live changes (measured, not just "arrives"), a fresh window on the old
// link is refused, the new one joins, and a second owner device reads the same links.
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { EVENT_POST, addCard, card, createRoom, deliveryMs, mark, openAndJoin, openViewer, recordSecrets } from "./helpers";
import type { RoomLinks } from "./helpers";

const LIVE_MS = 1000; // PRD §5.5: a change appears for everyone within one second.

test.describe("replacing a link with three browsers on the board (P2-20)", () => {
  let b: Page;
  let c: Page;
  let ctxB: BrowserContext | null = null;
  let ctxC: BrowserContext | null = null;
  let links: RoomLinks;

  test.beforeEach(async ({ page, browser }: { page: Page; browser: Browser }) => {
    const created = await createRoom(page, { roomName: `Links ${mark()}`, displayName: `Ana ${mark()}` });
    links = { owner: created.owner, edit: created.edit, view: created.view };
    ctxB = await browser.newContext();
    b = await ctxB.newPage();
    await openAndJoin(b, links.edit, `Bo ${mark()}`);
    ctxC = await browser.newContext();
    c = await ctxC.newPage();
    await openViewer(c, links.view);
  });

  test.afterEach(async () => {
    await ctxB?.close();
    await ctxC?.close();
    ctxB = null;
    ctxC = null;
  });

  // resetLink presses "Reset link" on the join or view row, confirms, and returns the new link
  // (recorded for the teardown scan).
  async function resetLink(page: Page, role: "edit" | "view"): Promise<string> {
    await page.locator(".share-button").click();
    const row = page.locator(`.share-row[data-role="${role}"]`);
    await row.locator(".share-reset").click();
    const confirm = page.locator(".dialog", { hasText: `Reset the ${role === "edit" ? "join" : "view"} link?` });
    await confirm.locator(".dialog-confirm").click();
    await expect(row.locator(".share-reset-note")).toContainText("New link — the old one no longer works.", { timeout: 5000 });
    const link = await row.locator(".share-link").inputValue();
    expect(link).not.toBe(role === "edit" ? links.edit : links.view);
    await recordSecrets(link);
    return link;
  }

  test("resetting the join link tells the member, and the viewer still gets changes within 1 s", async ({ page }) => {
    const before = `First ${mark()}`;
    await addCard(page, "To do", before);
    await expect(card(b, before)).toBeVisible({ timeout: 5000 });

    const newEdit = await resetLink(page, "edit");

    // The member's browser is told at once and loses the board; the viewer keeps it.
    await expect(b.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(b.locator(".link-replaced h2")).toHaveText("This link was replaced");
    // The layout of every error page (P2-FIX-37): the Kanished name above the heading.
    await expect(b.locator(".link-replaced.problem-page .problem-brand h1")).toHaveText("Kanished");
    await expect(b.locator(".link-replaced .problem-actions button")).toHaveText(["Remove from this device", "Back to start"]);
    await expect(b.locator("main.board")).toHaveCount(0);
    await expect(c.locator(".link-replaced")).toHaveCount(0);
    await expect(c.locator("main.board")).toBeVisible();

    // The view link is untouched: the owner's next card reaches the viewer within one second.
    await page.locator(".share-close").click();
    const title = `After reset ${mark()}`;
    const [ms] = await deliveryMs(page, EVENT_POST, () => addCard(page, "To do", title), [
      { page: c, selector: "button.card-open", text: title },
    ]);
    expect(ms).toBeLessThan(LIVE_MS);
    await expect(card(c, title)).toBeVisible();
    test.info().annotations.push({ type: "A → viewer card after a reset", description: `${ms} ms` });

    // The new link is the version the Share row shows, not the one the member used.
    expect(newEdit).not.toBe(links.edit);
  });

  test("the old join link is refused in a fresh browser and the new one joins", async ({ page, browser }) => {
    const newEdit = await resetLink(page, "edit");
    await page.locator(".share-close").click();
    await expect(b.locator(".link-replaced")).toBeVisible({ timeout: 5000 });

    const oldCtx = await browser.newContext();
    const oldPage = await oldCtx.newPage();
    await oldPage.goto(links.edit);
    await expect(oldPage.locator(".problem-page h2")).toHaveText("This link is not valid", { timeout: 5000 });
    await expect(oldPage.locator(".problem-page p")).toHaveText("It does not open this room — ask the owner for a new link.");
    await oldPage.close();
    await oldCtx.close();

    const newCtx = await browser.newContext();
    const newPage = await newCtx.newPage();
    await openAndJoin(newPage, newEdit, `New ${mark()}`);
    await expect(newPage.locator(".role-badge")).toHaveText("Can edit");
    await newPage.close();
    await newCtx.close();
  });

  test("resetting the view link tells the viewer, and the member still gets changes within 1 s", async ({ page }) => {
    const before = `First ${mark()}`;
    await addCard(page, "To do", before);
    await expect(card(c, before)).toBeVisible({ timeout: 5000 });

    const newView = await resetLink(page, "view");

    await expect(c.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(c.locator(".link-replaced h2")).toHaveText("This link was replaced");
    await expect(b.locator(".link-replaced")).toHaveCount(0);
    await expect(b.locator("main.board")).toBeVisible();

    await page.locator(".share-close").click();
    const title = `After view reset ${mark()}`;
    const [ms] = await deliveryMs(page, EVENT_POST, () => addCard(page, "To do", title), [
      { page: b, selector: "button.card-open", text: title },
    ]);
    expect(ms).toBeLessThan(LIVE_MS);
    await expect(card(b, title)).toBeVisible();
    test.info().annotations.push({ type: "A → member card after a view reset", description: `${ms} ms` });
    expect(newView).not.toBe(links.view);
  });

  test("a second owner device shows the links of the Share dialog after a reset", async ({ page, browser }) => {
    const newEdit = await resetLink(page, "edit");
    const view = await page.locator('.share-row[data-role="view"] .share-link').inputValue();
    await page.locator(".share-close").click();

    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await openAndJoin(page2, links.owner, `Owner2 ${mark()}`);
    await expect(page2.locator(".role-badge")).toHaveText("Owner");
    await page2.locator(".share-button").click();
    await expect(page2.locator('.share-row[data-role="edit"] .share-link')).toHaveValue(newEdit);
    await expect(page2.locator('.share-row[data-role="view"] .share-link')).toHaveValue(view);
    await page2.close();
    await ctx2.close();
  });
});
