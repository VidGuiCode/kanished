// timer.spec.ts (P4-02): when a room is deleted (FR-TTL-02, -03, -05). The line in the header and in the Room menu,
// the owner's choice of the limit, which every open browser sees at once, and the banner when little time is left.
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { addCard, back, baseUrl, boxOf, createRoom, deliveryMs, joinRoom, mark, openRoomMenu, openViewer, roomMenu, waitForStoredChanges, withConnectorNote } from "./helpers";
import type { Accept } from "./helpers";

const ROOM_PATCH: Accept = { method: "PATCH", path: /^\/api\/v1\/rooms\/[^/]+$/ };
const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const DAY = 86_400_000;

// usedRoom makes a room with one card: from then on its limit counts.
async function usedRoom(page: Page): ReturnType<typeof createRoom> {
  const room = await createRoom(page, { roomName: `Timer ${mark()}` });
  await addCard(page, "To do", `First ${mark()}`);
  await waitForStoredChanges(page);
  return room;
}

// choose opens "Keep this room…" and saves another limit.
async function choose(page: Page, name: string): Promise<void> {
  await expect(await sendChoice(page, name)).toHaveCount(0);
}

// sendChoice does the same without waiting for the answer, and returns the dialog.
async function sendChoice(page: Page, name: string): Promise<Locator> {
  await roomMenu(page, "keep");
  const dialog = page.getByRole("dialog", { name: "Keep this room" });
  await dialog.getByRole("radio", { name }).check();
  await dialog.getByRole("button", { name: "Save" }).click();
  return dialog;
}

const isRoomInfo = /\/api\/v1\/rooms\/[^/]+$/;

// slowRoomInfo holds back the answers with the room info that the server gives to this page.
async function slowRoomInfo(page: Page, method: string, until: () => Promise<unknown>): Promise<void> {
  await page.route(isRoomInfo, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    const response = await route.fetch();
    await until();
    return route.fulfill({ response });
  });
}

test("a new room says 24 hours, a used one its 30 days, and nobody is warned", async ({ page }) => {
  await createRoom(page, { roomName: `Timer ${mark()}` });
  const line = page.locator(".room-timer");
  await expect(line).toHaveText("Deleted in 24 hours if unused");
  await expect(page.locator(".timer-banner")).toBeHidden(); // there is nothing to keep yet
  await addCard(page, "To do", `First ${mark()}`);
  await expect(line).toHaveText("Deleted in 30 days if unused");
  await expect(line).toHaveAttribute("title", /^\d+ [A-Z][a-z]+ \d{4}, \d\d:\d\d$/);
  await page.reload();
  await expect(line).toHaveText("Deleted in 30 days if unused");
});

test("the owner changes the limit, and another browser shows it within a second", async ({ page, browser }) => {
  const { edit, view } = await usedRoom(page);
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await other.goto(edit);
  await joinRoom(other, `Ben ${mark()}`);
  await expect(other.locator(".room-timer")).toHaveText("Deleted in 30 days if unused");
  const phoneCtx = await browser.newContext(PHONE);
  const phone = await phoneCtx.newPage();
  await openViewer(phone, view);

  await roomMenu(page, "keep");
  const dialog = page.getByRole("dialog", { name: "Keep this room" });
  await expect(dialog.getByRole("radio", { name: "30 days" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: "6 months" })).toBeChecked();
  const [ms] = await deliveryMs(page, ROOM_PATCH, () => dialog.getByRole("button", { name: "Save" }).click(), [
    { page: other, selector: ".room-timer", text: "Deleted in 180 days if unused" },
  ]);
  expect(ms).toBeLessThan(1000);
  await expect(page.locator(".room-timer")).toHaveText("Deleted in 180 days if unused");
  await expect(page.locator(".toast")).toHaveText("This room now stays for 6 months after the last activity.");
  await expect(page.locator(".room-menu-button")).toBeFocused();

  // The shortest limit counts at once too, and right after it there is no banner.
  await choose(page, "7 days");
  await expect(other.locator(".room-timer")).toHaveText("Deleted in 7 days if unused");
  await expect(other.locator(".timer-banner")).toBeHidden();

  // A phone has the line in the menu only, and only the owner has the choice.
  await expect(phone.locator(".room-timer")).toBeHidden();
  const menu = await openRoomMenu(phone);
  await expect(menu.locator(".menu-head-timer")).toHaveText("Deleted in 7 days if unused");
  await expect(menu.locator(".menu-keep")).toHaveCount(0);
  await expect((await openRoomMenu(other)).locator(".menu-keep")).toHaveCount(0);
  await ctx.close();
  await phoneCtx.close();
});

test("a page that was offline while the owner chose a shorter limit shows it when it is back", async ({ page, browser }) => {
  const { view } = await usedRoom(page);
  await choose(page, "6 months");
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await openViewer(other, view);
  const line = other.locator(".room-timer");
  await expect(line).toHaveText("Deleted in 180 days if unused");
  await ctx.setOffline(true);
  await expect(other.locator(".banner-offline")).toBeVisible();
  await choose(page, "7 days");
  await expect(line).toHaveText("Deleted in 180 days if unused");
  const asked: string[] = [];
  other.on("request", (r) => {
    if (isRoomInfo.test(r.url())) asked.push(r.url());
  });
  await ctx.setOffline(false);
  await expect(line).toHaveText("Deleted in 7 days if unused");
  expect(asked).toEqual([]); // the stream says it: a request for the room would keep the room
  await ctx.close();
});

test("a late answer to the own choice does not hide a newer one of another page", async ({ page, browser }) => {
  const { owner } = await usedRoom(page);
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await other.goto(owner);
  await joinRoom(other, `Ben ${mark()}`);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await slowRoomInfo(page, "PATCH", () => held);
  const dialog = await sendChoice(page, "6 months");
  await expect(other.locator(".room-timer")).toHaveText("Deleted in 180 days if unused");
  await choose(other, "7 days");
  await expect(page.locator(".room-timer")).toHaveText("Deleted in 7 days if unused");
  release();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".room-timer")).toHaveText("Deleted in 7 days if unused");
  await ctx.close();
});

test("a new room says 24 hours also after a choice, on a page with a slow line too", async ({ page, browser }) => {
  const { view } = await createRoom(page, { roomName: `Timer ${mark()}` });
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  // The page measures the clock of the server with this delay.
  await slowRoomInfo(other, "GET", () => new Promise((resolve) => setTimeout(resolve, 700)));
  await openViewer(other, view);
  await choose(page, "7 days");
  await choose(page, "90 days");
  await other.evaluate(() => new Promise(requestAnimationFrame));
  for (const p of [page, other]) await expect(p.locator(".room-timer")).toHaveText("Deleted in 24 hours if unused");
  await ctx.close();
});

test("the choice on a phone: big enough for a finger, and Back closes it without a change", async ({ browser }) => {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  await usedRoom(page);
  await roomMenu(page, "keep");
  const dialog = page.getByRole("dialog", { name: "Keep this room" });
  for (const row of await dialog.locator("label, button").all()) expect((await boxOf(row)).height).toBeGreaterThanOrEqual(44);
  await dialog.getByText("90 days").tap();
  await expect(dialog.getByRole("radio", { name: "90 days" })).toBeChecked();
  await back(page, 1);
  await expect(dialog).toHaveCount(0);
  await expect((await openRoomMenu(page)).locator(".menu-head-timer")).toHaveText("Deleted in 30 days if unused");
  await ctx.close();
});

for (const phone of [false, true]) {
  test(`an unused week before the end the banner warns, and Extend takes it away (${phone ? "phone" : "desktop"})`, async ({ browser }) => {
    const ctx = await browser.newContext(phone ? PHONE : {});
    const page = await ctx.newPage();
    await page.clock.install();
    await usedRoom(page);
    const asked: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "GET" && /\/rooms\/[^/]+$/.test(new URL(r.url()).pathname) && r.url().startsWith(baseUrl())) asked.push(r.url());
    });
    await page.clock.fastForward(23 * DAY);
    const banner = page.locator(".timer-banner");
    await expect(banner).toBeHidden(); // 7 days are left
    await page.clock.fastForward(2 * DAY);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("This room will be deleted in 5 days without activity. Export it to keep a copy.");
    expect(asked).toEqual([]); // a tab that is only open does not keep the room
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 360 : 1280);
    await banner.getByRole("button", { name: "Extend" }).focus();
    await page.keyboard.press("Enter");
    // The server's clock did not move, so its answer counts from now again.
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(banner).toBeHidden();
    await expect(page.locator(phone ? ".header-menu-button" : ".room-menu-button")).toBeFocused();
    await ctx.close();
  });
}

// barSizes measures the bar with the line of the timer and without it, and how much of its words can be seen, 0 to 1.
const barSizes = (page: Page) =>
  page.evaluate(() => {
    const line = document.querySelector<HTMLElement>(".room-timer")!;
    const sizes = () => ({
      height: document.querySelector<HTMLElement>(".board-header")!.offsetHeight,
      name: document.querySelector(".board-name")!.getBoundingClientRect().width,
    });
    const range = document.createRange();
    range.selectNodeContents(line);
    const words = range.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    const across = Math.max(0, Math.min(words.right, box.right) - Math.max(words.left, box.left));
    const down = Math.max(0, Math.min(words.bottom, box.bottom) - Math.max(words.top, box.top));
    const seen = words.width === 0 ? 0 : Math.round((100 * across * down) / (words.width * words.height)) / 100;
    const withLine = sizes();
    line.style.display = "none";
    const without = sizes();
    line.style.display = "";
    return { withLine, without, seen };
  });

for (const note of [false, true]) {
  test(`the line stands only where it fits whole, and takes nothing from the name (${note ? "with" : "without"} the note about AI apps)`, async ({ page }) => {
    await usedRoom(page);
    if (note) {
      await withConnectorNote(page);
      await page.reload();
      await expect(page.locator(".badge-ai-used")).toBeVisible();
    }
    const seen: number[] = [];
    for (const name of ["Garden", "Website relaunch 2027 with the whole team", "A long name for a room that takes the whole width of the bar and more"]) {
      await roomMenu(page, "rename");
      await page.fill("#rename-input", name);
      await page.click(".dialog-confirm");
      await waitForStoredChanges(page);
      for (const width of [1600, 1440, 1366, 1280, 1200, 1152, 1100, 900]) {
        await page.setViewportSize({ width, height: 800 });
        const bar = await barSizes(page);
        expect(bar.withLine.height, `${name}, ${width} px`).toBe(bar.without.height);
        expect(Math.abs(bar.withLine.name - bar.without.name), `${name}, ${width} px`).toBeLessThan(0.5);
        expect([0, 1], `${name}, ${width} px`).toContain(bar.seen);
        seen.push(bar.seen);
      }
    }
    expect([seen[0], seen[7], seen[21]]).toEqual([1, 0, 0]); // Garden at 1600 and at 900 px, the long name at 1152 px
    await expect(page.locator(".badge-ai-used")).toHaveCount(note ? 1 : 0);
    await expect((await openRoomMenu(page)).locator(".menu-head-timer")).toBeVisible();
  });
}

test("without the server the limit is not changed, and the choice can be sent again", async ({ page }) => {
  await usedRoom(page);
  await roomMenu(page, "keep");
  const dialog = page.getByRole("dialog", { name: "Keep this room" });
  await dialog.getByRole("radio", { name: "90 days" }).check();
  await page.context().setOffline(true);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(/^(You are offline\.|Cannot reach the server\.)/);
  await page.context().setOffline(false);
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".room-timer")).toHaveText("Deleted in 90 days if unused");
});
