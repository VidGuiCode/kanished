// reset-link.spec.ts (P2-18): the owner resets the join or view link in Share. The new link shows at
// once, the browser that was on the board with the reset link is told "This link was replaced", the
// other link keeps working, and a fresh window on the old join link gets "This link is not valid".
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { formatLink, parseLink } from "../src/crypto/link";
import { deriveLinkSecret } from "../src/crypto/secrets";
import { createRoom, joinRoom, linksOf, mark, recordSecrets, roomMenu } from "./helpers";

// linkAtVersion derives the join or view link at a given link version (a reset moves it to 2) and
// records its secret for the teardown scan.
async function linkAtVersion(owner: string, role: "edit" | "view", version: number): Promise<string> {
  const parsed = parseLink(owner);
  const link = formatLink({
    host: parsed.host,
    roomId: parsed.roomId,
    key: parsed.key,
    secret: await deriveLinkSecret(parsed.secret, role, version),
  });
  await recordSecrets(link);
  return link;
}

// resetLink resets a link in the owner's Share dialog and waits until the row shows the new one.
async function resetLink(page: Page, role: "edit" | "view"): Promise<void> {
  await page.click(".share-button");
  await page.locator(`.share-row[data-role="${role}"] .share-reset`).click();
  await page.locator(".dialog", { hasText: `Reset the ${role === "edit" ? "join" : "view"} link?` }).locator(".dialog-confirm").click();
  await expect(page.locator(`.share-row[data-role="${role}"] .share-reset-note`)).toContainText("New link");
}

test.describe("reset the join or view link (P2-18)", () => {
  test("owner resets the join link: the new link shows at once, the join-link browser is told, the view-link browser stays", async ({ page, browser }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Reset ${mark()}` });
    const { edit, view } = await linksOf(owner);

    // A member on the join link and a viewer on the view link.
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await memberPage.goto(edit);
    await joinRoom(memberPage, `Mem ${mark()}`);
    await expect(memberPage.locator(".role-badge")).toHaveText("Can edit");
    const viewCtx = await browser.newContext();
    const viewPage = await viewCtx.newPage();
    await viewPage.goto(view);
    await expect(viewPage.locator("main.board")).toBeVisible();
    await expect(viewPage.locator(".role-badge")).toHaveText("View only");

    // Share → Reset link on the join row: the confirm text carries the OQ-19 sentence.
    await page.click(".share-button");
    const joinRow = page.locator('.share-row[data-role="edit"]');
    await expect(joinRow.locator(".share-link")).toHaveValue(edit);
    await joinRow.locator(".share-reset").click();
    const confirm = page.locator(".dialog", { hasText: `Reset the join link?` });
    await expect(confirm.locator(".dialog-body")).toContainText("The old link stops working at once.");
    await expect(confirm.locator(".dialog-body")).toContainText("People who already opened the board can still read what their browser already shows.");
    await confirm.locator(".dialog-confirm").click();

    // The row shows the version 2 link and says the old one no longer works.
    const newEdit = await linkAtVersion(owner, "edit", 2);
    await expect(joinRow.locator(".share-reset-note")).toContainText("New link — the old one no longer works.");
    await expect(joinRow.locator(".share-link")).toHaveValue(newEdit);

    // The member's browser is told within 5 s; the viewer keeps its board.
    await expect(memberPage.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(memberPage.locator(".link-replaced h2")).toHaveText("This link was replaced");
    await expect(memberPage.locator(".link-replaced")).toContainText(roomName);
    await expect(memberPage.locator("main.board")).toHaveCount(0);
    await expect(viewPage.locator(".link-replaced")).toHaveCount(0);
    await expect(viewPage.locator("main.board")).toBeVisible();

    // The view link still receives live changes: the owner renames the board.
    const newName = `Reset live ${mark()}`;
    await page.locator(".share-close").click();
    await roomMenu(page, "rename");
    await page.fill("#rename-input", newName);
    await page.click(".dialog .dialog-confirm");
    await expect(page.locator(".board-name")).toContainText(newName);
    await expect(viewPage.locator(".board-name")).toContainText(newName, { timeout: 3000 });

    // "Remove from this device" drops the dead record and goes back to the start page.
    await memberPage.locator(".link-replaced-remove").click();
    await expect(memberPage.locator("h1")).toHaveText("Kanished");
    const records = await memberPage.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as unknown[]);
    expect(records).toEqual([]);

    await memberPage.close();
    await memberCtx.close();
    await viewPage.close();
    await viewCtx.close();
  });

  test("a fresh window on the old join link is refused, the new link joins, and the view link survives its own reset", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Reset2 ${mark()}` });
    const { edit, view } = await linksOf(owner);

    const viewCtx = await browser.newContext();
    const viewPage = await viewCtx.newPage();
    await viewPage.goto(view);
    await expect(viewPage.locator("main.board")).toBeVisible();

    const joinCtx = await browser.newContext();
    const joinPage = await joinCtx.newPage();
    await joinPage.goto(edit);
    await joinRoom(joinPage, `Mem ${mark()}`);

    // Owner resets the view link: the viewer is told, the member keeps the board.
    await page.click(".share-button");
    const viewRow = page.locator('.share-row[data-role="view"]');
    await viewRow.locator(".share-reset").click();
    const confirm = page.locator(".dialog", { hasText: "Reset the view link?" });
    await expect(confirm.locator(".dialog-body")).toContainText("People who already opened the board can still read what their browser already shows.");
    await confirm.locator(".dialog-confirm").click();
    await expect(viewRow.locator(".share-link")).toHaveValue(await linkAtVersion(owner, "view", 2));
    await expect(viewPage.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(joinPage.locator(".link-replaced")).toHaveCount(0);
    await expect(joinPage.locator("main.board")).toBeVisible();

    // The old view link in a fresh window is refused; the new one opens the board.
    const oldCtx = await browser.newContext();
    const oldPage = await oldCtx.newPage();
    await oldPage.goto(view);
    await expect(oldPage.locator(".problem-page h2")).toHaveText("This link is not valid");
    await oldPage.close();
    await oldCtx.close();

    const newCtx = await browser.newContext();
    const newPage = await newCtx.newPage();
    await newPage.goto(await linkAtVersion(owner, "view", 2));
    await expect(newPage.locator("main.board")).toBeVisible();
    await expect(newPage.locator(".role-badge")).toHaveText("View only");
    await newPage.close();
    await newCtx.close();

    await viewPage.close();
    await viewCtx.close();
    await joinPage.close();
    await joinCtx.close();
  });

  test("a member whose join link was reset and who got the view link keeps the room after a reload", async ({ page, browser }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Demote ${mark()}` });
    const { edit, view } = await linksOf(owner);
    const ctx = await browser.newContext();
    const member = await ctx.newPage();
    await member.goto(edit);
    await joinRoom(member, `Mem ${mark()}`);
    await resetLink(page, "edit");
    await expect(member.locator(".link-replaced")).toBeVisible({ timeout: 5000 });

    await member.goto(view);
    await expect(member.locator("main.board")).toBeVisible();
    await expect.poll(() => member.evaluate(() => location.hash)).toBe("");
    await member.reload();
    await expect(member.locator("main.board")).toBeVisible();
    await expect(member.locator(".role-badge")).toHaveText("View only");
    // From "Rooms on this device" too.
    await member.goto(new URL("/", view).href);
    await member.locator(".device-rooms-open", { hasText: roomName }).click();
    await expect(member.locator("main.board")).toBeVisible();
    await ctx.close();
  });

  test("a link that is reset on the join screen shows the replaced page, not a board", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Joining ${mark()}` });
    const { edit } = await linksOf(owner);
    const ctx = await browser.newContext();
    const member = await ctx.newPage();
    await member.goto(edit);
    await expect(member.locator("#join-name")).toBeVisible();
    await resetLink(page, "edit");
    await expect(member.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(member.locator("#join-name")).toHaveCount(0);
    await ctx.close();
  });

  test("a second owner device sees the new link after a reload", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Reset3 ${mark()}` });
    const { view } = await linksOf(owner);

    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(owner);
    await joinRoom(page2, `Owner2 ${mark()}`);
    await expect(page2.locator(".role-badge")).toHaveText("Owner");

    await page.click(".share-button");
    await page.locator('.share-row[data-role="edit"] .share-reset').click();
    await page.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();
    const newEdit = await linkAtVersion(owner, "edit", 2);
    await expect(page.locator('.share-row[data-role="edit"] .share-link')).toHaveValue(newEdit);

    // The other owner device reads the stored version on its next open (the link is derived, never
    // sent), so a reload shows the same new join link and the untouched view link.
    await page2.reload();
    await page2.waitForSelector("main.board");
    await page2.click(".share-button");
    const rows = page2.locator(".share-row");
    await expect(rows.nth(0).locator(".share-link")).toHaveValue(newEdit);
    await expect(rows.nth(1).locator(".share-link")).toHaveValue(view);
    await expect(rows.nth(1).locator(".share-reset-note")).toHaveCount(0);

    await page2.close();
    await ctx2.close();
  });

  test("a reset from a page that missed the last one still removes everyone on the current link", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Reset4 ${mark()}` });
    await linksOf(owner);
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(owner);
    await joinRoom(page2, `Owner2 ${mark()}`);
    // The second owner device has Share open while the first one resets.
    await page2.click(".share-button");
    await expect(page2.locator('.share-row[data-role="edit"] .share-link')).toBeVisible();

    const reset = async (p: typeof page): Promise<void> => {
      await p.locator('.share-row[data-role="edit"] .share-reset').click();
      await p.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();
      await expect(p.locator(".share-reset-note")).toBeVisible();
    };
    // joined opens the join link of a version as a new member.
    const joined = async (version: number) => {
      const ctx = await browser.newContext();
      const p = await ctx.newPage();
      await p.goto(await linkAtVersion(owner, "edit", version));
      await joinRoom(p, `Mem ${mark()}`);
      await expect(p.locator(".role-badge")).toHaveText("Can edit");
      return { ctx, p };
    };

    await page.click(".share-button");
    await reset(page);
    const carol = await joined(2);
    await reset(page2);
    await expect(carol.p.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(page2.locator('.share-row[data-role="edit"] .share-link')).toHaveValue(await linkAtVersion(owner, "edit", 3));

    // The first device missed version 3; Share closed and opened again in the same page.
    const dan = await joined(3);
    await page.locator(".share-close").click();
    await page.click(".share-button");
    await reset(page);
    await expect(dan.p.locator(".link-replaced")).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.share-row[data-role="edit"] .share-link')).toHaveValue(await linkAtVersion(owner, "edit", 4));

    for (const c of [carol.ctx, dan.ctx, ctx2]) await c.close();
  });

  test("Share opened again in the same page shows the new link, on this and on another owner device", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Reset5 ${mark()}` });
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(owner);
    await joinRoom(page2, `Owner2 ${mark()}`);

    const joinRow = page.locator('.share-row[data-role="edit"]');
    for (const version of [2, 3]) {
      await page.click(".share-button");
      await joinRow.locator(".share-reset").click();
      await page.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();
      await expect(joinRow.locator(".share-reset-note")).toBeVisible();
      await page.locator(".share-close").click();
      const link = await linkAtVersion(owner, "edit", version);
      for (const p of [page, page2]) {
        await p.click(".share-button");
        await expect(p.locator('.share-row[data-role="edit"] .share-link')).toHaveValue(link);
        await p.locator(".share-close").click();
      }
    }
    await ctx2.close();
  });
});
