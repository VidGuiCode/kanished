// unsaved-changes.spec.ts: a change that is still waiting and text that is still in its field are
// not lost by a step away: "Rooms", the browser's Back button and a reload ask first, and a link
// that is reset meanwhile leaves the text on the page, to be copied.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, baseUrl, createRoom, joinRoom, linksOf, mark, waitForStoredChanges } from "./helpers";

const T = 5000;

const question = (page: Page) => page.locator(".dialog", { hasText: "Leave this room?" });

async function typeDescription(page: Page, title: string, text: string): Promise<void> {
  await page.locator(".card", { hasText: title }).first().click();
  await page.locator(".card-panel-add-desc").click();
  await page.locator(".card-panel-desc-input").fill(text);
}

test("“Rooms” and Back ask while a change is waiting, and Stay keeps the change", async ({ page }) => {
  await createRoom(page, { roomName: `Waiting ${mark()}` });
  await waitForStoredChanges(page);
  const room = page.url();
  // The room opened without a step in the history: go to it from the start page, as a person does.
  await page.goto(`${baseUrl()}/`);
  await page.locator(".device-rooms-open").first().click();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });

  await page.route("**/api/v1/rooms/*/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 429,
      headers: { "Retry-After": "30" },
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }),
    });
  });
  const title = `Waiting card ${mark()}`;
  await addCard(page, "To do", title);
  await expect(page.locator(".banner-sync")).toBeVisible({ timeout: T });

  await page.locator(".all-rooms-button").click();
  await expect(question(page)).toBeVisible({ timeout: T });
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".card", { hasText: title })).toBeVisible();

  await page.goBack();
  await expect(question(page)).toBeVisible({ timeout: T });
  expect(page.url()).toBe(room);
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".card", { hasText: title })).toBeVisible();
  await expect(page.locator("main.board")).toHaveAttribute("data-pending", "1");

  await page.goBack();
  await question(page).getByRole("button", { name: "Leave" }).click();
  await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
  expect(new URL(page.url()).pathname).toBe("/");
});

test("a reload asks while a description is not saved, and asks nothing without one", async ({ page }) => {
  await createRoom(page, { roomName: `Reload ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.type());
    void d.accept();
  });
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
  expect(asked).toEqual([]);
  await typeDescription(page, title, `Typed ${mark()}`);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
  expect(asked).toEqual(["beforeunload"]);
});

test("a link reset while someone writes leaves the text on the page with a Copy button", async ({ page, browser }) => {
  const { owner } = await createRoom(page, { roomName: `Writer ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const { edit } = await linksOf(owner);
  const ctx = await browser.newContext();
  try {
    const writer = await ctx.newPage();
    await writer.goto(edit);
    await joinRoom(writer, `Bob ${mark()}`);
    const text = `Long text ${mark()}`;
    await typeDescription(writer, title, text);

    await page.click(".share-button");
    await page.locator('.share-row[data-role="edit"] .share-reset').click();
    await page.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();

    await expect(writer.locator(".link-replaced")).toBeVisible({ timeout: T });
    await expect(writer.locator(".unsaved-text-value")).toHaveValue(text);
    await expect(writer.locator(".unsaved-text-copy")).toBeVisible();
  } finally {
    await ctx.close();
  }
});
