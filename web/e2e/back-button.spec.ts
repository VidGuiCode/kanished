// The browser's Back button closes what is on top (P3-FIX-12, D-038), on a phone and on the desktop. The history
// needs a real browser: every step here is one that the browser makes.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  addCard,
  back,
  backOverLayers,
  baseUrl,
  connectAiApp,
  createRoom,
  joinRoom,
  mark,
  onLayer,
  roomMenu,
  roomMenuButton,
  waitForStoredChanges,
} from "./helpers";

const T = 5000;

const start = (page: Page) => page.locator("#room-name");
const card = (page: Page) => page.locator(".card-panel");

for (const layout of [
  { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
  { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
]) {
  test.describe(`Back on the ${layout.name}`, () => {
    test.use(layout.use);

    test("goes from a new board to the start page, and Forward opens the board again", async ({ page }) => {
      await createRoom(page);
      const board = page.url();
      expect(board).not.toContain("#");
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
      await page.goForward();
      await expect(page.locator("main.board")).toBeVisible({ timeout: T });
      expect(page.url()).toBe(board);
    });

    test("closes a panel and a card one by one, and Forward after it opens nothing and leaves no step", async ({ page }) => {
      await createRoom(page);
      const title = `Back ${mark()}`;
      await addCard(page, "To do", title);
      await waitForStoredChanges(page);
      const board = page.url();
      const tile = page.locator("button.card-open", { hasText: title });
      await tile.click();
      await page.click(".label-edit");
      await page.click(".label-manage");
      await expect(page.locator(".labels-panel")).toBeVisible();
      await back(page, 2);
      await expect(page.locator(".labels-panel")).toHaveCount(0);
      await expect(card(page)).toBeVisible();
      await back(page, 1);
      await expect(card(page)).toHaveCount(0);
      await expect(tile).toBeFocused();
      expect(page.url()).toBe(board);

      await page.goForward();
      await onLayer(page, 0); // the page steps out of the entry that opens nothing
      await expect(card(page)).toHaveCount(0);
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
      await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
    });

    test("closes the panels of the Room menu, a menu, Share and the owner key", async ({ page }) => {
      await createRoom(page);
      const board = page.url();
      const menuButton = page.locator(roomMenuButton(page));
      for (const item of ["people", "labels", "archived", "activity", ...(layout.name === "phone" ? (["filters"] as const) : [])] as const) {
        await roomMenu(page, item); // the panel takes the place of the menu, also in the history
        await expect(page.locator(".drawer-backdrop")).toHaveCount(1);
        await back(page, 1);
        await expect(page.locator(".drawer-backdrop"), item).toHaveCount(0);
        await expect(menuButton).toBeFocused();
      }
      await menuButton.click();
      await back(page, 1);
      await expect(page.locator(".menu")).toHaveCount(0);
      await expect(menuButton).toBeFocused();

      await page.click(".share-button");
      await page.locator('.share-row[data-role="edit"] .share-reset').click();
      await expect(page.locator(".dialog")).toHaveCount(2);
      await back(page, 2);
      await expect(page.locator(".dialog")).toHaveCount(1); // the question said Cancel
      await page.locator(".dialog").getByRole("button", { name: /owner key/i }).click();
      await expect(page.locator(".owner-key-dialog")).toBeVisible();
      await back(page, await page.locator(".dialog").count());
      await expect(page.locator(".owner-key-dialog")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.locator(".dialog")).toHaveCount(0);
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
      expect(page.url()).not.toBe(board);
    });

    test("one Back is enough after Close, Escape and a press beside, and a link pressed right after Close works", async ({ page }) => {
      await createRoom(page);
      const title = `Close ${mark()}`;
      await addCard(page, "To do", title);
      await waitForStoredChanges(page);
      const tile = page.locator("button.card-open", { hasText: title });
      await tile.click();
      await onLayer(page, 1);
      await page.locator(".card-panel-close").click();
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });

      await page.goForward();
      await tile.click();
      await onLayer(page, 1);
      await page.keyboard.press("Escape");
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });

      // Close and Rooms in one moment: the browser is still on its way out of the card's entry.
      await page.goForward();
      await tile.click();
      await onLayer(page, 1);
      await page.evaluate(async () => {
        document.querySelector<HTMLElement>(".card-panel-close")?.click();
        await new Promise((resolve) => setTimeout(resolve, 1));
        document.querySelector<HTMLElement>(".all-rooms-button")?.click();
      });
      await expect(start(page)).toBeVisible({ timeout: T });
      expect(new URL(page.url()).pathname).toBe("/");
      await back(page, 0);
      await expect(tile).toBeVisible({ timeout: T });
      await expect(card(page)).toHaveCount(0);
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
    });

    test("a card that closes for another one, or with its page, leaves no step", async ({ page }) => {
      await createRoom(page);
      const [first, second] = [`First ${mark()}`, `Second ${mark()}`];
      await addCard(page, "To do", first);
      await addCard(page, "To do", second);
      await waitForStoredChanges(page);
      await page.locator("button.card-open", { hasText: first }).click();
      await onLayer(page, 1);
      await page.locator(".card-panel-archive").click();
      await expect(card(page)).toHaveCount(0);
      await onLayer(page, 0);

      // The menu's item goes to another page: its entry is not in between.
      await page.locator(roomMenuButton(page)).click();
      await onLayer(page, 1);
      await page.locator(".menu .menu-tokens").click();
      await expect(page.locator(".tokens-title")).toBeVisible();
      await back(page, 0);
      await expect(page.locator("main.board")).toBeVisible();
      await expect(page.locator(".tokens-title")).toHaveCount(0);
      await page.goForward();
      await expect(page.locator(".tokens-title")).toBeVisible();
      await page.getByRole("button", { name: "Back to board", exact: true }).click();
      await expect(page.locator("main.board")).toBeVisible();
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
    });

    test("a reload with a card open shows the board, and one Back leaves it", async ({ page }) => {
      await createRoom(page);
      const title = `Reload ${mark()}`;
      await addCard(page, "To do", title);
      await waitForStoredChanges(page);
      await page.locator("button.card-open", { hasText: title }).click();
      await onLayer(page, 1);
      await page.reload();
      await expect(page.locator("main.board")).toBeVisible({ timeout: T });
      await onLayer(page, 0);
      await expect(card(page)).toHaveCount(0);
      await page.locator("button.card-open", { hasText: title }).click();
      await back(page, 1);
      await expect(card(page)).toHaveCount(0);
      await back(page, 0);
      await expect(start(page)).toBeVisible({ timeout: T });
    });

    test("keeps typed text: the card closes, then the question about leaving comes", async ({ page }) => {
      await createRoom(page);
      const title = `Draft ${mark()}`;
      await addCard(page, "To do", title);
      await waitForStoredChanges(page);
      const text = `Typed ${mark()}`;
      const board = page.url();
      const tile = page.locator("button.card-open", { hasText: title });
      await tile.click();
      await page.locator(".card-panel-add-desc").click();
      await page.locator(".card-panel-desc-input").fill(text);
      await back(page, 1);
      await expect(card(page)).toHaveCount(0);
      await expect(page.locator(".dialog")).toHaveCount(0);

      const question = page.locator(".dialog", { hasText: "Leave this room?" });
      await back(page, 0);
      await expect(question).toContainText("You typed text that is not saved.", { timeout: T });
      expect(page.url()).toBe(board);
      await question.getByRole("button", { name: "Stay" }).click();
      await tile.click();
      await expect(page.locator(".card-panel-desc-input")).toHaveValue(text);

      // Whoever goes over the card to the start page is asked over the card. Leave goes there, Stay stays.
      for (const answer of ["Stay", "Leave"]) {
        await backOverLayers(page, 1);
        await question.getByRole("button", { name: answer }).click();
        await expect(question).toHaveCount(0);
        if (answer === "Leave") continue;
        await expect(card(page)).toBeVisible();
        expect(page.url()).toBe(board);
      }
      await expect(start(page)).toBeVisible({ timeout: T });
      await expect(card(page)).toHaveCount(0);
      await page.locator(".device-rooms-open").first().click();
      await tile.click();
      await page.locator(".card-panel-add-desc").click();
      await page.locator(".card-panel-desc-input").fill(text);

      // Back in a dialog with a field is Cancel.
      await page.keyboard.press("Escape"); // the editor
      await page.keyboard.press("Escape"); // the card
      await expect(card(page)).toHaveCount(0);
      await onLayer(page, 0);
      await roomMenu(page, "rename");
      await page.locator(".dialog input").fill(`Other ${mark()}`);
      await back(page, 1);
      await expect(page.locator(".dialog")).toHaveCount(0);
      await expect(page.locator(".board-name")).not.toContainText("Other");

      await back(page, 0);
      await question.getByRole("button", { name: "Leave" }).click();
      await expect(start(page)).toBeVisible({ timeout: T });
      expect(new URL(page.url()).pathname).toBe("/");
    });

    test("a card that someone else deletes takes its entry along", async ({ page, browser }) => {
      const { edit } = await createRoom(page);
      const title = `Gone ${mark()}`;
      await addCard(page, "To do", title);
      await waitForStoredChanges(page);
      const ctx = await browser.newContext();
      try {
        const other = await ctx.newPage();
        await other.goto(edit);
        await other.fill("#join-name", `Bo ${mark()}`);
        await other.click('button[type="submit"]');
        await page.locator("button.card-open", { hasText: title }).click();
        await onLayer(page, 1);
        await other.locator("button.card-open", { hasText: title }).click();
        await other.locator(".card-panel-delete").click();
        await other.locator(".dialog-confirm").click();
        await expect(card(page)).toHaveCount(0, { timeout: T });
        await back(page, 0);
        await expect(start(page)).toBeVisible({ timeout: T });
      } finally {
        await ctx.close();
      }
    });
  });
}

test("on the start page Back answers a question with Cancel", async ({ page }) => {
  await createRoom(page);
  await back(page, 0);
  await page.locator(".device-rooms-remove").click();
  await expect(page.locator(".dialog")).toBeVisible();
  await page.locator("#room-name").evaluate((el: HTMLInputElement) => (el.value = "typed"));
  await back(page, 1);
  await expect(page.locator(".dialog")).toHaveCount(0);
  await expect(page.locator(".device-rooms-open")).toHaveCount(1);
  await expect(start(page)).toHaveValue("typed"); // the page was not drawn again
});

test("a new token on screen is asked about, and no entry of a layer comes between", async ({ page }) => {
  await createRoom(page);
  const board = page.url();
  await roomMenu(page, "tokens");
  await connectAiApp(page, `Back ${mark()}`, { "This board": "read" });
  const question = page.locator(".dialog", { hasText: "Did you copy the token?" });
  await page.locator(".tokens-back").click();
  await expect(question).toBeVisible();
  await back(page, 1); // the question says "Go back to the token"
  await expect(question).toHaveCount(0);
  await expect(page.locator(".token-value")).toBeVisible();
  // The question that Back brings up has no entry, because nobody pressed anything since. A press gives it one.
  await back(page, 0);
  await expect(question).toBeVisible();
  await page.keyboard.press("Alt"); // the first half of Alt + Left, which the browser does not count as a press
  await onLayer(page, 0);
  await question.locator("p").first().click();
  await back(page, 1);
  await expect(question).toHaveCount(0);
  await expect(page.locator(".token-value")).toBeVisible();
  await back(page, 0);
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Leave" }).click();
  await expect(page.locator(".tokens-title")).toHaveCount(0);
  expect(page.url()).toBe(board);
  await back(page, 0);
  await expect(start(page)).toBeVisible({ timeout: T });
});

test("closing a menu leaves the page where it is scrolled to", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await createRoom(page);
  await roomMenu(page, "tokens");
  await expect(page.locator(".tokens-title")).toBeVisible();
  const top = (): Promise<number> => page.evaluate(() => Math.round(scrollY));
  await onLayer(page, 0);
  await page.locator(roomMenuButton(page)).click();
  await onLayer(page, 1);
  await page.evaluate(() => scrollTo(0, 120));
  await page.keyboard.press("Escape");
  await onLayer(page, 0);
  await expect.poll(top).toBe(120);
  await expect.poll(() => page.evaluate(() => history.scrollRestoration)).toBe("auto");
});

test("the entries of the layers hold a number and nothing else, and none is added while the address shows a key", async ({ page, browser }) => {
  const { view } = await createRoom(page);
  const title = `Mark ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const board = page.url();
  await page.locator("button.card-open", { hasText: title }).click();
  await onLayer(page, 1);
  expect(await page.evaluate(() => [history.state as unknown, location.href])).toEqual([{ kanishedLayer: 1 }, board]);

  // A browser that keeps nothing has the key in the address only.
  const ctx = await browser.newContext();
  try {
    await ctx.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("full", "QuotaExceededError");
      };
    });
    const other = await ctx.newPage();
    await other.goto(`${baseUrl()}/`);
    await other.goto(view);
    await other.locator("button.card-open", { hasText: title }).click();
    await expect(card(other)).toBeVisible();
    expect(other.url()).toBe(view);
    const before = await other.evaluate(() => history.length);
    await other.keyboard.press("Escape");
    await expect(card(other)).toHaveCount(0);
    expect(await other.evaluate(() => [history.length, history.state as unknown])).toEqual([before, null]);
  } finally {
    await ctx.close();
  }
});

test("a card that opened while the address still showed a key closes with Back once the key is gone", async ({ page, browser }) => {
  const { edit, view } = await createRoom(page);
  const title = `Late ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await other.goto(edit);
    await joinRoom(other, `Bo ${mark()}`);
    await other.goto(`${baseUrl()}/`);
    // The page asks the server whether the join link still works, and keeps the key in the address until it knows.
    const secret = new URLSearchParams(new URL(edit).hash.slice(1)).get("t") ?? "";
    expect(secret).not.toBe("");
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await ctx.route(/\/api\/v1\/rooms\/[^/]+$/, async (route) => {
      if (route.request().headers().authorization === `Bearer ${secret}`) await held;
      await route.continue();
    });
    await other.goto(view);
    await other.locator("button.card-open", { hasText: title }).click();
    await expect(card(other)).toBeVisible();
    expect(other.url()).toBe(view);
    await onLayer(other, 0);
    answer();
    await expect.poll(() => new URL(other.url()).hash).toBe("");
    await back(other, 1);
    await expect(card(other)).toHaveCount(0);
    await expect(other.locator("main.board")).toBeVisible();
    await back(other, 0);
    await expect(start(other)).toBeVisible({ timeout: T });
  } finally {
    await ctx.close();
  }
});
