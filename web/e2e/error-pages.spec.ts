// error-pages.spec.ts (P2-FIX-37): every page that cannot open what was asked for has one layout
// and a way on; the start page starts in "Room name"; the Share and Owner key dialogs. The real
// server gives the real refusals (a wrong key, an unknown room), and a layout, a focus and a
// colour exist only in a browser with the real stylesheet.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { baseUrl, boxOf, createRoom, mark, roomMenu, waitForStoredChanges } from "./helpers";

const T = 10_000;

// tokenColour resolves a theme token to the colour the browser computes.
function tokenColour(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    document.body.append(probe);
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, token);
}

test.describe("error pages, the start page and the Share dialog (P2-FIX-37)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  test("every page that cannot open a room has the same layout, one sentence and Back to start", async ({ page }) => {
    const { owner } = await createRoom(page, { roomName: `Errors ${mark()}` });
    await waitForStoredChanges(page);
    const url = new URL(owner);
    const frag = new URLSearchParams(url.hash.replace(/^#/, ""));
    const k = frag.get("k") ?? "";
    const t = frag.get("t") ?? "";
    const badK = (k[0] === "A" ? "B" : "A") + k.slice(1);
    const unknownRoom = "AAAAAAAAAAAAAAAAAAAAAA"; // a valid room id that was never created

    const cases = [
      {
        name: "a wrong key",
        open: `${url.origin}${url.pathname}#k=${badK}&t=${t}`,
        title: "This link's key does not match this room",
        text: "Ask for the link again and open all of it, including the part after #.",
      },
      {
        name: "an unknown room",
        open: `${baseUrl()}/r/${unknownRoom}#k=${k}&t=${t}`,
        title: "This room no longer exists",
        text: "It was burned by its owner, it expired after a time without activity, or the link has a mistake. Check that you have the whole link.",
      },
      {
        name: "a link cut short",
        open: `${url.origin}${url.pathname}#k=xyz`,
        title: "This link is incomplete",
        text: "Copy the whole link, including the part after #, and open it again.",
      },
      {
        name: "an unknown address",
        open: `${baseUrl()}/no-such-page`,
        title: "Page not found",
        text: "This address does not belong to a room or to a page of Kanished.",
      },
      {
        // Last: this browser must not know the room, so its record goes first.
        name: "a link without its key",
        open: `${url.origin}${url.pathname}`,
        title: "This link has no key",
        text: "Open this room with its whole link, including the part after #. Or enter your personal code, if this room is in your list. If it was burned or moved, no link opens it any more.",
        forget: true,
        // The list behind a personal code can have the room (P3-21).
        actions: ["Enter my code", "Back to start"],
      },
    ];

    const shapes: string[] = [];
    for (const c of cases) {
      if (c.forget === true) await page.evaluate(() => localStorage.clear());
      await page.goto(c.open);
      const box = page.locator(".problem-page");
      await expect(box.locator("h2"), c.name).toHaveText(c.title, { timeout: T });
      await expect(box, c.name).toHaveCount(1);
      await expect(box.locator(".problem-brand h1"), c.name).toHaveText("Kanished");
      await expect(box.locator(".problem-brand svg.brand-mark"), c.name).toBeVisible();
      await expect(box.locator("p"), c.name).toHaveText([c.text]); // one sentence, not two
      // None of these passes by itself: no "Try again", and never a dead end.
      const buttons = box.locator(".problem-actions button");
      await expect(buttons, c.name).toHaveText(c.actions ?? ["Back to start"]);
      await expect(buttons.first(), c.name).toBeFocused({ timeout: T });
      // Nothing of the old plain boxes is left beside it.
      await expect(page.locator(".state-error, .state-empty"), c.name).toHaveCount(0);
      // The same place and the same order on every page.
      const b = await boxOf(box);
      const brand = await boxOf(box.locator(".problem-brand"));
      const heading = await boxOf(box.locator("h2"));
      const action = await boxOf(buttons.first());
      expect(brand.y, c.name).toBeLessThan(heading.y);
      expect(heading.y, c.name).toBeLessThan(action.y);
      shapes.push([b.x, b.y, b.width, brand.x - b.x, brand.y - b.y, heading.y - b.y, action.x - b.x, action.height].map(Math.round).join(" "));
    }
    expect(new Set(shapes).size, shapes.join(" | ")).toBe(1);

    // The way back leads to the start page, with the cursor in "Room name".
    await page.locator(".problem-back").click();
    await expect(page.locator("#room-name")).toBeFocused({ timeout: T });
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.locator(".problem-page")).toHaveCount(0);
  });

  test("a failure that can pass offers Try again first, and it opens the room", async ({ page }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Retry ${mark()}` });
    await waitForStoredChanges(page);
    // The server cannot be reached while the room is opened again.
    await page.route("**/api/v1/**", (route) => route.abort());
    await page.goto(`${baseUrl()}/`);
    await page.goto(owner);
    const box = page.locator(".problem-page");
    await expect(box.locator("h2")).toHaveText("The room could not be opened", { timeout: T });
    await expect(box.locator(".problem-brand h1")).toHaveText("Kanished");
    await expect(box.locator("p")).toHaveText(["Cannot reach the server. Check your connection."]);
    const buttons = box.locator(".problem-actions button");
    await expect(buttons).toHaveText(["Try again", "Back to start"]);
    await expect(buttons.first()).toBeFocused({ timeout: T });
    // Both actions look the same and stand on one line.
    const retry = await boxOf(buttons.nth(0));
    const back = await boxOf(buttons.nth(1));
    expect(Math.round(retry.y)).toBe(Math.round(back.y));
    expect(Math.round(retry.height)).toBe(Math.round(back.height));

    await page.unroute("**/api/v1/**");
    await buttons.first().click();
    await expect(page.locator("main.board")).toBeVisible({ timeout: T });
    await expect(page.locator(".board-name")).toHaveText(roomName);
    await expect(page.locator(".problem-page")).toHaveCount(0);
  });

  test("the start page starts in Room name: a room is created with the keyboard alone", async ({ page }) => {
    await page.goto(`${baseUrl()}/`);
    await expect(page.locator("#room-name")).toBeFocused({ timeout: T });
    const roomName = `Typed ${mark()}`;
    await page.keyboard.type(roomName);
    await page.keyboard.press("Tab");
    await expect(page.locator("#display-name")).toBeFocused();
    await page.keyboard.type(`Ana ${mark()}`);
    await page.keyboard.press("Enter");
    await expect(page.locator("main.board")).toBeVisible({ timeout: T });
    await expect(page.locator(".board-name")).toHaveText(roomName);
    await waitForStoredChanges(page);
  });

  test("Share: the link fields have names, Reset link is quiet until it is pointed at, with a gap from Copy", async ({ page }) => {
    await createRoom(page, { roomName: `Share ${mark()}` });
    await waitForStoredChanges(page);
    await page.click(".share-button");
    const dialog = page.locator(".share-dialog");
    await expect(dialog.locator(".share-row")).toHaveCount(2, { timeout: T });
    await expect(dialog).toContainText("Anyone with a link can open this room.");

    // A screen reader hears which link a field holds.
    await expect(page.getByRole("textbox", { name: "Join link", exact: true })).toHaveValue(/#k=.+&t=.+/);
    await expect(page.getByRole("textbox", { name: "View link", exact: true })).toHaveValue(/#k=.+&t=.+/);

    const danger = await tokenColour(page, "--danger");
    for (const role of ["edit", "view"]) {
      const row = dialog.locator(`.share-row[data-role="${role}"]`);
      const reset = row.locator(".share-reset");
      const look = await reset.evaluate((el) => {
        const s = getComputedStyle(el);
        return { text: s.color, border: s.borderTopColor };
      });
      // The look of every small remove action (P2-FIX-54): grey without an outline, and red under the pointer.
      expect(look, role).toEqual({ text: await tokenColour(page, "--muted"), border: "rgba(0, 0, 0, 0)" });
      await reset.hover();
      await expect.poll(() => reset.evaluate((el) => getComputedStyle(el).color), role).toBe(danger);
      // A clear gap under Copy, so one is not pressed for the other.
      const copy = await boxOf(row.locator(".share-copy"));
      const resetBox = await boxOf(reset);
      expect(resetBox.y - (copy.y + copy.height), role).toBeGreaterThanOrEqual(16);
    }
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });
  });

  test("Owner key: the Scan line shows only while the QR code shows", async ({ page }) => {
    await createRoom(page, { roomName: `Key ${mark()}` });
    await waitForStoredChanges(page);
    await page.click(".share-button");
    await page.locator(".owner-key-button").click();
    const dialog = page.locator(".owner-key-dialog");
    await expect(dialog).toBeVisible({ timeout: T });
    const line = dialog.getByText("Scan to open this room as owner on your phone");
    await expect(line).toHaveCount(0);

    await dialog.locator(".owner-key-qr-toggle").click();
    await expect(dialog.locator(".share-qr svg")).toBeVisible();
    await expect(line).toBeVisible();
    // The line belongs to the code: right under it.
    const code = await boxOf(dialog.locator(".share-qr svg"));
    const lineBox = await boxOf(line);
    expect(lineBox.y).toBeGreaterThanOrEqual(code.y + code.height);
    expect(lineBox.y - (code.y + code.height)).toBeLessThan(24);

    await dialog.locator(".owner-key-qr-toggle").click();
    await expect(dialog.locator(".share-qr svg")).toBeHidden();
    await expect(line).toBeHidden();
  });

  test("what acts on the whole room says room: the rename dialog and the room's history", async ({ page }) => {
    await createRoom(page, { roomName: `Words ${mark()}`, displayName: "Ana" });
    await waitForStoredChanges(page);
    await roomMenu(page, "rename");
    const dialog = page.locator(".dialog");
    await expect(dialog.locator("h2")).toHaveText("Rename room", { timeout: T });
    await expect(dialog.locator(".dialog-label")).toHaveText("Room name");
    await expect(page.getByRole("textbox", { name: "Room name" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0, { timeout: T });

    await roomMenu(page, "activity");
    const lines = page.locator(".activity-panel .activity-line");
    await expect(lines.filter({ hasText: "Ana created the room" })).toHaveCount(1, { timeout: T });
    await expect(lines.filter({ hasText: "Ana joined the room" })).toHaveCount(1);
    await expect(page.locator(".activity-panel")).not.toContainText("the board");
  });
});
