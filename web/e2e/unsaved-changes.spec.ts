// unsaved-changes.spec.ts: a change that is still waiting and text that is still in its field are
// not lost by a step away: "Rooms", the browser's Back button and a reload ask first, and a link
// that is reset meanwhile leaves the text on the page, to be copied.
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { addCard, back, backOverLayers, baseUrl, createRoom, joinRoom, linksOf, mark, onLayer, typeDate, waitForStoredChanges } from "./helpers";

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
  await addCard(page, "To do", title, "without waiting");
  await expect(page.locator(".banner-sync")).toBeVisible({ timeout: T });

  await page.locator(".all-rooms-button").click();
  await expect(question(page)).toBeVisible({ timeout: T });
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".card", { hasText: title })).toBeVisible();

  await back(page, 0);
  await expect(question(page)).toBeVisible({ timeout: T });
  expect(page.url()).toBe(room);
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".card", { hasText: title })).toBeVisible();
  await expect(page.locator("main.board")).toHaveAttribute("data-pending", "1");

  await back(page, 0);
  await question(page).getByRole("button", { name: "Leave" }).click();
  await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
  expect(new URL(page.url()).pathname).toBe("/");
});

test("a save that is refused after the click on “Rooms” or Back: the room stays, asks, and the text is there", async ({ page }) => {
  await createRoom(page, { roomName: `Refused ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const room = page.url();
  await page.goto(`${baseUrl()}/`);
  await page.locator(".device-rooms-open").first().click();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
  // The server refuses every change, each one only after the person has stepped away.
  let arrived = (): void => {};
  let refuse = (): void => {};
  await page.route("**/api/v1/rooms/*/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const stepped = new Promise<void>((resolve) => (refuse = resolve));
    arrived();
    await stepped;
    await route.fulfill({
      status: 507,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "room_full", message: "This room is full (50 MB)." } }),
    });
  });
  const nextPost = (): Promise<void> => new Promise((resolve) => (arrived = resolve));

  let posted = nextPost();
  const refused = `Refused card ${mark()}`;
  await addCard(page, "To do", refused, "without waiting");
  await posted;
  await page.locator(".all-rooms-button").click();
  refuse();
  await expect(question(page)).toContainText("You typed text that is not saved.", { timeout: T });
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".add-card-input")).toHaveValue(refused);
  await page.locator(".add-card-cancel").click();

  const desc = `Refused description ${mark()}`;
  await typeDescription(page, title, desc);
  posted = nextPost();
  await page.locator(".card-panel-save").click();
  await posted;
  await backOverLayers(page, 1);
  refuse();
  await expect(question(page)).toContainText("You typed text that is not saved.", { timeout: T });
  expect(page.url()).toBe(room);
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(page.locator(".toast-alert")).toContainText("This room is full");
  await page.locator(".toast-alert").getByRole("button", { name: "Show text" }).click();
  await expect(page.locator(".card-panel-desc-input")).toHaveValue(desc);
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
  await onLayer(page, 1);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
  expect(asked).toEqual(["beforeunload"]);
});

test("a link reset while someone writes: the text stays, holds the focus, and every way out asks (P3-FIX-13)", async ({ page, browser }) => {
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
    await waitForStoredChanges(writer);
    await fromStart(writer);
    const text = `Long text ${mark()}`;
    await typeDescription(writer, title, text);

    await page.click(".share-button");
    await page.locator('.share-row[data-role="edit"] .share-reset').click();
    await page.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();

    await expect(writer.locator(".link-replaced")).toBeVisible({ timeout: T });
    await expect(writer.locator(".unsaved-text-value")).toHaveValue(text);
    await expect(writer.locator(".unsaved-text-copy")).toBeVisible();
    // Who writes goes on writing: that presses no button.
    await expect(writer.locator(".unsaved-text-value")).toBeFocused();
    await writer.keyboard.press("Space");
    await writer.keyboard.press("Enter");
    await expect(writer.locator(".unsaved-text-value")).toHaveValue(text);

    const asked: string[] = [];
    writer.on("dialog", (d) => {
      asked.push(d.type());
      void d.dismiss();
    });
    await onLayer(writer, 0);
    await writer.reload({ timeout: 2000 }).catch(() => undefined); // kept by the question
    await expect.poll(() => asked).toEqual(["beforeunload"]);
    for (const leave of [() => back(writer, 0), () => writer.locator(".problem-back").click()]) {
      await leave();
      await expect(question(writer)).toContainText("You typed text that is not saved.");
      await question(writer).getByRole("button", { name: "Stay" }).click();
      await expect(writer.locator(".unsaved-text-value")).toHaveValue(text);
    }
    // "Stay" keeps the room too: it is removed only after the person agreed to leave.
    const kept = (): Promise<number> => writer.evaluate(() => (JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as unknown[]).length);
    await writer.locator(".link-replaced-remove").click();
    await question(writer).getByRole("button", { name: "Stay" }).click();
    await expect(question(writer)).toHaveCount(0);
    expect(await kept()).toBe(1);
    await writer.locator(".link-replaced-remove").click();
    await question(writer).getByRole("button", { name: "Leave" }).click();
    await expect(writer.locator("#room-name")).toBeVisible({ timeout: T });
    expect(await kept()).toBe(0);
    await writer.reload(); // nothing asks here any more
    await expect(writer.locator("#room-name")).toBeVisible({ timeout: T });
    expect(asked).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});

// fromStart leaves the room and opens it again from the start page, so that Back leaves it.
async function fromStart(page: Page): Promise<void> {
  await page.goto(`${baseUrl()}/`);
  await page.locator(".device-rooms-open").first().click();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
}

async function watcher(browser: Browser, owner: string) {
  const { edit } = await linksOf(owner);
  const ctx = await browser.newContext();
  const bo = await ctx.newPage();
  await bo.goto(edit);
  await joinRoom(bo, `Bo ${mark()}`);
  return { bo, done: () => ctx.close() };
}

test("the question about leaving saves no half-typed card title and no half-typed column name", async ({ page, browser }) => {
  const { owner } = await createRoom(page, { roomName: `Half ${mark()}` });
  const title = `Old name ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const { bo, done } = await watcher(browser, owner);
  try {
    const half = `Half ty ${mark()}`;
    const openers = [
      // layers: the open card has an entry of its own in the history.
      { layers: 1, open: async () => {
        await page.locator(".card", { hasText: title }).first().click();
        await page.locator(".card-panel-edit-title").click();
        return page.locator(".card-panel-title-input");
      } },
      { layers: 0, open: async () => {
        await page.locator(".column-title", { hasText: "Doing" }).click();
        return page.locator(".column-rename");
      } },
    ];
    for (const { layers, open } of openers) {
      await fromStart(page);
      const field = await open();
      await field.fill(half);
      await backOverLayers(page, layers);
      await expect(question(page)).toContainText("It is lost when you leave.", { timeout: T });
      await question(page).getByRole("button", { name: "Stay" }).click();
      await expect(field).toBeFocused();
      await expect(field).toHaveValue(half);
      await backOverLayers(page, layers);
      await question(page).getByRole("button", { name: "Leave" }).click();
      await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
    }
    // A later change that the other page shows proves that nothing was sent before it.
    await fromStart(page);
    const ping = `Ping ${mark()}`;
    await addCard(page, "To do", ping);
    await expect(bo.locator(".card", { hasText: ping })).toBeVisible({ timeout: T });
    await expect(bo.locator(".card", { hasText: title })).toBeVisible();
    await expect(bo.getByText(half)).toHaveCount(0);
    await expect(bo.locator(".column-title", { hasText: "Doing" })).toBeVisible();
  } finally {
    await done();
  }
});

test("a typed date asks before a reload and before Back, and Stay keeps it", async ({ page }) => {
  await createRoom(page, { roomName: `Date ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  await fromStart(page);
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.type());
    void d.accept();
  });
  const due = page.locator('input[aria-label="Due date"]');
  const type = async (...parts: string[]): Promise<void> => {
    await page.locator(".card", { hasText: title }).first().click();
    await due.focus();
    await typeDate(page, ...parts);
  };
  await type("12", "25", "2027");
  await expect(due).toHaveValue("2027-12-25");
  await onLayer(page, 1);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible({ timeout: T });
  expect(asked).toEqual(["beforeunload"]);
  await onLayer(page, 0); // the card was open before the reload: the page leaves its entry

  await type("12", "25"); // half a date
  await backOverLayers(page, 1);
  await expect(question(page)).toContainText("You typed text that is not saved.", { timeout: T });
  await question(page).getByRole("button", { name: "Stay" }).click();
  await expect(due).toBeFocused();
  await typeDate(page, "12", "25", "2027");
  await expect(due).toHaveValue("2027-12-25");
  await page.locator(".card-panel-close").click(); // leaving the field saves it
  await expect(page.locator(".card", { hasText: title }).first()).toContainText("25 Dec 2027", { timeout: T });
  await waitForStoredChanges(page);
  await back(page, 0);
  await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
  expect(asked).toHaveLength(1);
});

test("a column that someone deletes takes its open forms along: typed text is shown, and nothing else asks", async ({ page, browser }) => {
  const { owner } = await createRoom(page, { roomName: `Deleted column ${mark()}` });
  await waitForStoredChanges(page);
  const { bo, done } = await watcher(browser, owner);
  try {
    const remove = async (name: string): Promise<void> => {
      await bo.locator("section.column", { hasText: name }).locator(".column-menu").click();
      await bo.locator(".menu").getByRole("menuitem", { name: "Delete" }).click();
      await expect(page.locator("section.column")).toHaveCount(await bo.locator("section.column").count(), { timeout: T });
    };
    const text = `My typed card title ${mark()}`;
    const doing = page.locator("section.column", { hasText: "Doing" });
    await doing.locator(".add-card").click();
    await doing.locator(".add-card-input").fill(text);
    await remove("Doing");
    await expect(page.locator(".msg-bar")).toContainText("The column was deleted.");
    await expect(page.locator(".unsaved-text-value")).toHaveValue(text);
    await page.locator(".msg-bar [aria-label='Dismiss']").click();
    await page.locator(".dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.locator(".msg-bar")).toHaveCount(0);

    await page.locator(".column-title", { hasText: "Done" }).click();
    await expect(page.locator(".column-rename")).toBeVisible();
    await remove("Done");
    await expect(page.locator(".column-rename")).toHaveCount(0);
    await page.locator(".all-rooms-button").click();
    await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
  } finally {
    await done();
  }
});
