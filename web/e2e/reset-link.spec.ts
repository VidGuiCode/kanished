// reset-link.spec.ts (P2-18): the owner resets the join or view link in Share. The new link shows at
// once, the browser that was on the board with the reset link is told "This link was replaced", the
// other link keeps working, and a fresh window on the old join link gets "This link is not valid".
// A reset whose answer gets lost still ends with the new link and the chosen tokens revoked.
import { appendFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { formatLink, parseLink } from "../src/crypto/link";
import { deriveLinkSecret } from "../src/crypto/secrets";
import { parseToken } from "../src/crypto/token";
import { baseUrl, createRoom, joinRoom, linksOf, mark, openWay, recordSecrets, roomMenu } from "./helpers";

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
    await expect(memberPage.locator(".device-rooms")).toBeVisible(); // the page before it says "Kanished" too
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

// memberToken creates an edit token with the join link in another browser. The result asks the server
// with that token and gives the status: 200 while it works, 401 when it was revoked.
async function memberToken(browser: Browser, edit: string, name: string): Promise<() => Promise<number>> {
  const ctx = await browser.newContext();
  const member = await ctx.newPage();
  await member.goto(edit);
  await joinRoom(member, `Mem ${mark()}`);
  await roomMenu(member, "tokens");
  await openWay(member, "Private");
  await member.fill(".token-name-input", name);
  await member.locator('.token-choice-rights input[value="edit"]').check();
  await member.click(".token-create");
  const value = await member.locator(".token-value").inputValue();
  await ctx.close();
  const token = parseToken(value);
  const secret = b64u(token.secret);
  // The teardown looks for the token and its secret in the server's files and log.
  const secrets = process.env.KANISHED_E2E_SECRETS ?? "";
  if (secrets !== "") await appendFile(secrets, `${value}\n${secret}\n`);
  return async () => {
    const res = await fetch(`${baseUrl()}/api/v1/rooms/${token.roomId}`, { headers: { Authorization: `Bearer ${secret}` } });
    return res.status;
  };
}

test.describe("a reset whose answer gets lost", () => {
  const joinRow = (page: Page) => page.locator('.share-row[data-role="edit"]');
  const question = (page: Page, role: "join" | "view") => page.locator(".dialog", { hasText: `Reset the ${role} link?` });

  // loseReset answers "Reset and revoke these" for the member's token; the connection breaks after
  // the server stored the reset, or before it got the request. After a stored one the server tells the
  // page about it, and the page then asks for the versions: these questions break too, until the way
  // of the test goes on.
  const roomInfo = /\/api\/v1\/rooms\/[^/]+$/;
  async function loseReset(page: Page, browser: Browser, stored: boolean) {
    const { owner, edit } = await createRoom(page, { roomName: `Lost ${mark()}` });
    const name = `Agent ${mark()}`;
    const status = await memberToken(browser, edit, name);
    let first = true;
    await page.route("**/links/edit", async (route) => {
      if (!first) return route.continue();
      first = false;
      if (stored) {
        await page.route(roomInfo, (asked) => asked.abort("connectionfailed"));
        await route.fetch();
      }
      await route.abort("connectionfailed");
    });
    await page.click(".share-button");
    await joinRow(page).locator(".share-reset").click();
    await expect(question(page, "join").locator(".share-reset-tokens")).toContainText(name);
    await question(page, "join").locator(".dialog-confirm").click();
    await expect(joinRow(page).locator(".retry-button")).toHaveText("Try again");
    if (stored) await expect(page.locator(".share-unchecked")).toBeVisible();
    await page.unroute(roomInfo);
    expect(await status()).toBe(200);
    return { owner, edit, name, status };
  }

  const cancelViewReset = async (page: Page): Promise<void> => {
    await page.locator('.share-row[data-role="view"] .share-reset').click();
    await question(page, "view").locator(".dialog-cancel").click();
  };
  const reopen = async (page: Page): Promise<void> => {
    await page.click(".share-close");
    await page.click(".share-button");
    await expect(joinRow(page).locator(".share-link")).toBeVisible();
  };

  for (const way of [
    { name: "Try again", go: (page: Page) => joinRow(page).locator(".retry-button").click() },
    { name: "Reset link again", go: (page: Page) => joinRow(page).locator(".share-reset").click() },
    { name: "Share opened again", go: reopen },
    { name: "a cancelled reset of the view link", go: cancelViewReset },
  ]) {
    test(`stored, then ${way.name}: the new link shows and the chosen token is revoked`, async ({ page, browser }) => {
      const { owner, status } = await loseReset(page, browser, true);
      await way.go(page);
      await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
      await expect(joinRow(page).locator(".share-reset-note")).toContainText("New link");
      await expect(joinRow(page).locator(".share-link")).toHaveValue(await linkAtVersion(owner, "edit", 2));
      await expect(joinRow(page).locator(".retry-button")).toHaveCount(0);
      await expect(question(page, "join")).toHaveCount(0);
      expect(await status()).toBe(401);
    });
  }

  test("stored, and the page still hears from the server: the new link shows without a press", async ({ page, browser }) => {
    const { owner, edit } = await createRoom(page, { roomName: `Heard ${mark()}` });
    const status = await memberToken(browser, edit, `Agent ${mark()}`);
    await page.route("**/links/edit", async (route) => {
      await route.fetch();
      await route.abort("connectionfailed");
    });
    await page.click(".share-button");
    await joinRow(page).locator(".share-reset").click();
    await question(page, "join").locator(".dialog-confirm").click();
    await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
    await expect(joinRow(page).locator(".share-link")).toHaveValue(await linkAtVersion(owner, "edit", 2));
    await expect(joinRow(page).locator(".retry-button")).toHaveCount(0);
    expect(await status()).toBe(401);
  });

  for (const way of [
    { name: "Share opened again", go: reopen },
    { name: "a cancelled reset of the view link", go: cancelViewReset },
  ]) {
    test(`never stored, then ${way.name}: not shown as done, and Try again finishes it`, async ({ page, browser }) => {
      const { owner, edit, status } = await loseReset(page, browser, false);
      await way.go(page);
      await expect(joinRow(page).locator(".retry-button")).toHaveText("Try again");
      await expect(joinRow(page).locator(".share-link")).toHaveValue(edit);
      await expect(joinRow(page).locator(".share-reset-note")).toHaveCount(0);
      expect(await status()).toBe(200);
      await joinRow(page).locator(".retry-button").click();
      await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
      await expect(joinRow(page).locator(".share-link")).toHaveValue(await linkAtVersion(owner, "edit", 2));
      expect(await status()).toBe(401);
    });
  }

  test("never stored, then Reset link again: the question names the token again", async ({ page, browser }) => {
    const { owner, name, status } = await loseReset(page, browser, false);
    await joinRow(page).locator(".share-reset").click();
    await expect(question(page, "join").locator(".share-reset-tokens")).toContainText(name);
    await question(page, "join").locator(".dialog-confirm").click();
    await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
    await expect(joinRow(page).locator(".share-link")).toHaveValue(await linkAtVersion(owner, "edit", 2));
    expect(await status()).toBe(401);
  });

  test("Try again waits while Reset link asks again, so only the new answer is sent", async ({ page, browser }) => {
    const { owner, status } = await loseReset(page, browser, false);
    let sent = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/links/edit")) sent += 1;
    });
    let answerNow = (): void => {};
    const held = new Promise<void>((resolve) => (answerNow = resolve));
    await page.route(roomInfo, async (route) => {
      await held;
      await route.continue();
    });
    await joinRow(page).locator(".share-reset").click();
    await expect(joinRow(page).locator(".retry-button")).toBeDisabled();
    answerNow();
    await question(page, "join").locator(".dialog-confirm").click();
    await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
    await expect(joinRow(page).locator(".share-link")).toHaveValue(await linkAtVersion(owner, "edit", 2));
    await expect(joinRow(page).locator(".retry-button")).toHaveCount(0);
    expect(sent).toBe(1);
    expect(await status()).toBe(401);
  });
});
