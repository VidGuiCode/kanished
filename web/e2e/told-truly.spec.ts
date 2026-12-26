// told-truly.spec.ts (P3-FIX-09): nothing a person typed goes without a word, and what a page says about the
// room, its links and its cards is true: also when two people work at the same moment, when a browser
// keeps nothing, and when a link was reset on another device.
import { appendFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseToken } from "../src/crypto/token";
import { addCard, baseUrl, boxOf, card, checklistMenu, createRoom, linksOf, mark, onLayer, openAndJoin, openBoard, openWay, recordSecrets, roomMenu, waitForStoredChanges } from "./helpers";

const T = 5000;
const NOT_KEPT = "This browser does not keep this room. Save the owner key now, or you can lose the room.";
const said = (page: Page) => page.locator('body > .sr-only[aria-live="polite"]');

// second opens a second browser and closes it with the test.
const contexts: BrowserContext[] = [];
async function second(browser: Browser, o: Parameters<Browser["newContext"]>[0] = {}): Promise<Page> {
  const context = await browser.newContext(o);
  contexts.push(context);
  return context.newPage();
}
test.afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

test("a comment and a checklist item that go while somebody edits them give the typed text back", async ({ page, browser }) => {
  const { edit } = await createRoom(page, { roomName: `Gone ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const bo = await second(browser);
  await openAndJoin(bo, edit, `Bo ${mark()}`);
  await card(bo, title).click();
  await bo.locator(".comment-add-input").fill(`Old ${mark()}`);
  await bo.locator(".comment-add-button").click();
  await waitForStoredChanges(bo);
  await bo.locator(".comment-edit").click();
  const typed = `A long addition ${mark()}`;
  await bo.locator(".comment-edit-input").fill(typed);

  await card(page, title).click();
  await page.locator(".comment-delete").click();
  await page.locator(".dialog-confirm").click();

  const toast = bo.locator(".toast-alert");
  await expect(toast.locator(".toast-text")).toHaveText("The comment is no longer on the board. Your text is above the columns, ready to copy.", { timeout: T });
  await expect(bo.locator(".alert-region")).toContainText("The comment is no longer on the board.");
  await toast.getByRole("button", { name: "Show text" }).click();
  await expect(bo.locator(".card-panel")).toHaveCount(0);
  await expect(bo.locator(".unsaved-text-value")).toHaveValue(typed);
  await expect(bo.locator(".unsaved-text-value")).toBeFocused();
  await expect(bo.locator(".unsaved-text .field-label")).toHaveText(`Comment: “${title}”`);

  // Who deletes an entry gives up what they typed into it: no message.
  const item = `Item ${mark()}`;
  await page.locator(".checklist-add-input").fill(item);
  await page.locator(".checklist-add-input").press("Enter");
  await waitForStoredChanges(page);
  await checklistMenu(page, item, "Edit");
  await page.locator(".checklist-edit-input").fill(`${item}, longer`);
  await page.keyboard.press("Escape");
  await checklistMenu(page, item, "Delete");
  await expect(page.locator(".checklist-item")).toHaveCount(0);
  await waitForStoredChanges(page);
  await expect(page.locator(".toast-alert")).toHaveCount(0);
  await expect(page.locator(".msg-bar")).toHaveCount(0);
});

test("of two descriptions saved at the same moment, the one that was replaced is given to the person whose change replaced it", async ({ page, browser }) => {
  const { edit } = await createRoom(page, { roomName: `Same moment ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const bo = await second(browser);
  await openAndJoin(bo, edit, `Bo ${mark()}`);
  await waitForStoredChanges(bo);
  // Bo's line is slow: his change arrives after Ana's.
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let waiting = 0;
  await bo.route("**/api/v1/rooms/*/events", async (route) => {
    if (route.request().method() === "POST") {
      waiting += 1;
      await gate;
    }
    await route.continue();
  });
  const describe = async (who: Page, text: string): Promise<void> => {
    await card(who, title).click();
    await who.locator(".card-panel-add-desc").click();
    await who.locator(".card-panel-desc-input").fill(text);
    await who.locator(".card-panel-save").click();
  };
  const hers = `Hers ${mark()}`;
  const his = `His ${mark()}`;
  await describe(bo, his);
  await expect.poll(() => waiting).toBe(1);
  await describe(page, hers);
  await waitForStoredChanges(page);
  release();
  await expect(page.locator(".card-panel .md").first()).toHaveText(his, { timeout: T });
  const toast = bo.locator(".toast-alert");
  await expect(toast.locator(".toast-text")).toHaveText(
    "Your change replaced a text that you had not seen. That text is above the columns, ready to copy.",
    { timeout: T },
  );
  await toast.getByRole("button", { name: "Show text" }).click();
  await expect(bo.locator(".unsaved-text-value")).toHaveValue(hers);
  await expect(page.locator(".msg-bar")).toHaveCount(0);

  // A reload reads the same changes again, and says nothing.
  await bo.locator(".msg-bar [aria-label='Dismiss']").click();
  await bo.locator(".dialog").getByRole("button", { name: "Delete" }).click();
  await expect(bo.locator(".msg-bar")).toHaveCount(0);
  await onLayer(bo, 0);
  await bo.reload();
  await openBoard(bo);
  await expect(bo.locator(".board-header")).toBeVisible();
  await waitForStoredChanges(bo);
  await expect(bo.locator(".msg-bar")).toHaveCount(0);
});

test("a browser that keeps nothing: the board says so, and Rooms asks until the owner key is saved", async ({ page }) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("no", "QuotaExceededError");
    };
  });
  await page.goto(`${baseUrl()}/`);
  await page.fill("#room-name", `Unkept ${mark()}`);
  await page.fill("#display-name", `Ana ${mark()}`);
  await page.click('button[type="submit"]');
  await openBoard(page);
  await recordSecrets(page.url());
  await linksOf(page.url());
  const banner = page.locator(".banner-sync");
  await expect(banner).toContainText(NOT_KEPT);
  await expect(page.locator(".key-chip-open")).toHaveAttribute("title", NOT_KEPT);
  await waitForStoredChanges(page);
  await page.locator(".all-rooms-button").click();
  const dialog = page.locator(".dialog");
  await expect(dialog).toContainText(NOT_KEPT);
  await expect(dialog.getByRole("button", { name: "Stay" })).toBeFocused();
  await dialog.getByRole("button", { name: "Save owner key" }).click();
  await expect(dialog.locator("h2")).toHaveText("Owner key");
  await expect(dialog).toContainText(NOT_KEPT);
  await expect(dialog).not.toContainText("stored only in this browser");
  await dialog.locator(".owner-key-qr-toggle").click();
  await dialog.locator(".dialog-cancel").click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator(".key-chip")).toBeHidden();
  await page.locator(".all-rooms-button").click();
  await expect(page.locator("#room-name")).toBeVisible();
});

test("a browser that keeps nothing goes offline: Rooms speaks of the key only, and the connection that is back is spoken", async ({ page, context }) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("no", "QuotaExceededError");
    };
  });
  await page.goto(`${baseUrl()}/`);
  await page.fill("#room-name", `Unkept ${mark()}`);
  await page.fill("#display-name", `Ana ${mark()}`);
  await page.click('button[type="submit"]');
  await openBoard(page);
  await recordSecrets(page.url());
  await linksOf(page.url());
  await waitForStoredChanges(page);
  await context.setOffline(true);
  await expect(page.locator(".banner-offline")).toBeVisible();
  await page.locator(".all-rooms-button").click();
  await expect(page.locator(".dialog p")).toHaveText([NOT_KEPT]);
  await page.locator(".dialog").getByRole("button", { name: "Stay" }).click();
  await context.setOffline(false);
  await expect(page.locator(".banner-sync")).toContainText(NOT_KEPT, { timeout: 20_000 });
  await expect(said(page)).toContainText(`Back online. ${NOT_KEPT}`);
});

test("a board that another tab removes says that this browser does not keep it any more", async ({ page, context }) => {
  await createRoom(page, { roomName: `Removed ${mark()}` });
  await waitForStoredChanges(page);
  const list = await context.newPage();
  await list.goto(`${baseUrl()}/`);
  await list.locator(".device-rooms-remove").first().click();
  // The most important sentence comes first, and the key can be saved from here.
  await expect(list.locator(".dialog p").first()).toHaveText("You have not saved the owner key. Without it and without a link you lose this room.");
  await list.locator(".dialog").getByRole("button", { name: "Save owner key" }).click();
  await expect(list.locator(".dialog h2")).toHaveText("Owner key");
  await list.keyboard.press("Escape");
  await expect(list.locator(".device-rooms-remove")).toBeFocused();
  await expect(page.locator(".banner-sync")).toHaveCount(0);
  await list.locator(".device-rooms-remove").first().click();
  await list.locator(".dialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".banner-sync")).toContainText(NOT_KEPT);
  await page.locator(".all-rooms-button").click();
  await expect(page.locator(".dialog")).toContainText(NOT_KEPT);
  await page.locator(".dialog").getByRole("button", { name: "Stay" }).click();
  expect(await page.evaluate(() => localStorage.getItem("kanished.rooms.v1"))).toBe("[]");
  await page.locator(".dialog").waitFor({ state: "detached" });
});

test("an open Share dialog follows a reset on another device, and never copies the dead link", async ({ page, browser }) => {
  const { owner } = await createRoom(page, { roomName: `Two owners ${mark()}` });
  await waitForStoredChanges(page);
  // Only Chromium asks for a permission, and only there a page can read the clipboard without a question. So a
  // field in a tab of its own takes it with the keys.
  const other = await second(browser, browser.browserType().name() === "chromium" ? { permissions: ["clipboard-write"] } : {});
  const field = (await other.context().newPage()).locator("textarea");
  await field.page().setContent("<textarea></textarea>");
  const pasted = async (): Promise<string> => {
    await field.fill("");
    await field.press("ControlOrMeta+v");
    return field.inputValue();
  };
  await openAndJoin(other, owner, `Second ${mark()}`);
  const row = (p: Page) => p.locator('.share-row[data-role="view"]');
  const link = (p: Page): Promise<string> => row(p).locator(".share-link").inputValue();
  const openShare = async (p: Page): Promise<void> => {
    await p.locator(".share-button").click();
    await expect(row(p)).toBeVisible();
  };
  const reset = async (): Promise<string> => {
    const old = await link(page);
    await row(page).locator(".share-reset").click();
    await page.locator(".share-reset-actions .dialog-confirm").click();
    await expect(row(page).locator(".share-link")).not.toHaveValue(old);
    // The next Enter copies nothing: Copy of the join link is not what the person pressed for.
    await expect(page.locator(".share-close")).toBeFocused();
    const now = await link(page);
    await recordSecrets(now);
    return now;
  };
  await openShare(page);
  await openShare(other);
  const old = await link(other);
  await row(other).locator(".share-copy").focus();
  const first = await reset();
  await expect(row(other).locator(".share-link")).toHaveValue(first);
  await expect(row(other).locator(".share-reset-note")).toHaveText("New link — the old one no longer works.");
  expect(first).not.toBe(old);
  // The focus is still on Copy of the view link, so Enter never copies the link that can edit.
  await expect(row(other).locator(".share-copy")).toBeFocused();
  await other.keyboard.press("Enter");
  await expect(row(other).locator(".share-copy")).toHaveText("Copied");
  await expect.poll(pasted).toBe(first);

  // Without the message: the press on Copy asks. What the clipboard gets is the new link.
  await other.locator(".share-close").click();
  await other.route("**/api/v1/rooms/*/stream*", (route) => route.abort());
  await onLayer(other, 0);
  await other.reload();
  await openBoard(other);
  await openShare(other);
  const secondLink = await reset();
  await expect(row(other).locator(".share-link")).toHaveValue(first);
  await row(other).locator(".share-copy").click();
  await expect(row(other).locator(".share-copy")).toHaveText("Copied");
  await expect(row(other).locator(".share-link")).toHaveValue(secondLink);
  await expect.poll(pasted).toBe(secondLink);

  // Nothing answers: the last known link goes out with the line that it could not be checked.
  await other.route(/\/api\/v1\/rooms\/[^/]+$/, (route) => route.abort());
  await row(other).locator(".share-qr-toggle").click();
  await expect(row(other).locator(".share-qr svg")).toBeVisible();
  await expect(other.locator(".share-unchecked")).toContainText("The links could not be checked.");
});

test("a column that somebody deletes before the columns in view does not move them", async ({ page, browser }) => {
  await page.setViewportSize({ width: 820, height: 700 });
  const { edit } = await createRoom(page, { roomName: `Anchor ${mark()}` });
  for (const name of ["Four", "Five", "Six"]) {
    if ((await page.locator(".add-column-input").count()) === 0) await page.locator(".add-column-button").click();
    await page.locator(".add-column-input").fill(`${name} ${mark()}`);
    await page.locator(".add-column-submit").click();
  }
  await page.locator(".add-column-cancel").click();
  await waitForStoredChanges(page);
  const bo = await second(browser);
  await openAndJoin(bo, edit, `Bo ${mark()}`);
  const seen = page.locator("section.column", { hasText: `Five ${mark()}` });
  // Not at the end of the board, where a shorter board has no room to keep its place.
  await page.locator("main.board").evaluate((el) => (el.scrollLeft = 300));
  const x = async (): Promise<number> => Math.round((await boxOf(seen)).x);
  const before = await x();
  const menuOf = (name: string) => bo.locator("section.column", { has: bo.locator(".column-title", { hasText: name }) }).locator(".column-menu");
  await menuOf("To do").click();
  await bo.locator(".menu-item", { hasText: "Delete" }).click();
  await expect(page.locator(".column-title", { hasText: "To do" })).toHaveCount(0, { timeout: T });
  expect(Math.abs((await x()) - before)).toBeLessThanOrEqual(1);
});

test("a card that the filter hides: a line says so, and the button shows it", async ({ page }) => {
  await createRoom(page, { roomName: `Filter ${mark()}` });
  await addCard(page, "Doing", `Cook ${mark()}`);
  await page.locator(".filter-search").fill("cook");
  await expect(page.locator(".filter-status")).toHaveText("Showing 1 of 1 cards");
  const doing = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Doing" }) });
  await doing.locator(".add-card-input").fill(`Drinks ${mark()}`);
  await doing.locator(".add-card-submit").click();
  await expect(page.locator(".toast-text")).toHaveText("Card added. The filter hides it.");
  await expect(said(page)).toContainText("Card added. The filter hides it.");
  await page.locator(".toast-action").click();
  await expect(page.locator(".filter-search")).toHaveValue("");
  await expect(card(page, `Drinks ${mark()}`)).toBeFocused();
});

test("Activity says who added an AI agent, and not that the person joined again", async ({ page }) => {
  await createRoom(page, { roomName: `Agents ${mark()}`, displayName: "Ana" });
  await roomMenu(page, "tokens");
  const name = `Helper ${mark()}`;
  await openWay(page, "Private");
  await page.fill(".token-name-input", name);
  await page.click(".token-create");
  const file = process.env.KANISHED_E2E_SECRETS;
  const token = await page.locator(".token-value").inputValue();
  if (file !== undefined && file !== "") await appendFile(file, `${token}\n${b64u(parseToken(token).secret)}\n`);
  await page.click(".token-done");
  await page.locator(".tokens-back").click();
  await waitForStoredChanges(page);
  await roomMenu(page, "activity");
  const lines = page.locator(".activity-panel .activity-line");
  await expect(lines.filter({ hasText: `Ana added the AI agent “${name}”` })).toHaveCount(1);
  await expect(lines.filter({ hasText: "joined the room" })).toHaveCount(1);
});
