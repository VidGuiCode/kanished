// top-bar.spec.ts (P2-FIX-39): the board's top bar on the desktop layout and its Room menu. The
// bar holds Rooms, the room name, the role, the "Key not saved" chip, the save status, the avatar
// stack, Share and Room on one line; every other action of the old header is an item of the Room
// menu, which the keyboard works. The phone bar is in phone.spec.ts, the avatar stack with three
// people in multi-user.spec.ts and the chip's × in share.spec.ts.
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { addCard, backToBoard, boxOf, createRoom, mark, waitForStoredChanges } from "./helpers";

const OWNER_ITEMS = ["People", "Labels", "Archived", "Activity", "AI connections", "Rename room", "Save owner key", "Keep this room…", "Export…", "Move to a fresh room…", "Burn room…"];

// openWithKeyboard puts the focus on the Room button and opens its menu with Enter.
async function openWithKeyboard(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Room", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Room" })).toBeVisible();
}

test.describe("the top bar and the Room menu (P2-FIX-39)", () => {
  test("the bar is one line in the mockup's order and stays at the top of the window", async ({ page }) => {
    await createRoom(page, { roomName: `Bar ${mark()}`, displayName: "Ana" });
    await addCard(page, "To do", `Bar card ${mark()}`);
    await waitForStoredChanges(page);
    const parts = [
      ".all-rooms-button",
      ".board-name",
      ".board-header .role-badge",
      ".key-chip",
      ".header-save",
      ".people-stack-button",
      ".share-button",
      ".room-menu-button",
    ];
    const boxes = [];
    for (const sel of parts) {
      await expect(page.locator(sel), sel).toBeVisible();
      boxes.push(await boxOf(page.locator(sel)));
    }
    const bar = await boxOf(page.locator(".board-header"));
    for (const [i, b] of boxes.entries()) {
      // Left to right, none over the one before it, each inside the bar, all on one line.
      if (i > 0) expect(b.x, parts[i]).toBeGreaterThanOrEqual((boxes[i - 1]?.x ?? 0) + (boxes[i - 1]?.width ?? 0) - 0.5);
      expect(b.y, parts[i]).toBeGreaterThanOrEqual(bar.y);
      expect(b.y + b.height, parts[i]).toBeLessThanOrEqual(bar.y + bar.height);
      expect(Math.abs(b.y + b.height / 2 - (bar.y + bar.height / 2)), parts[i]).toBeLessThan(4);
    }
    await expect(page.locator(".all-rooms-button")).toHaveText("Rooms");
    await expect(page.locator(".board-header .role-badge")).toHaveText("Owner");
    await expect(page.locator(".key-chip-open")).toContainText("Key not saved");
    await expect(page.locator(".share-button")).toHaveText("Share");
    // The phone's menu button is not on this layout, and the old row of buttons is gone.
    await expect(page.locator(".header-menu-button")).toBeHidden();
    await expect(page.locator(".owner-key-reminder, .you-line, .online-button, .connect-agent")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);

    // The bar is sticky: in a window too low for the page it stays at the top of the window, at
    // its `top` distance, when the page scrolls.
    await page.setViewportSize({ width: 1280, height: 320 });
    const sticky = await page.locator(".board-header").evaluate((el) => {
      const cs = getComputedStyle(el);
      return { position: cs.position, top: parseFloat(cs.top) };
    });
    expect(sticky.position).toBe("sticky");
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(async () => Math.round((await boxOf(page.locator(".board-header"))).y)).toBe(Math.round(sticky.top));
    await expect(page.locator(".room-menu-button")).toBeInViewport();
  });

  test("the Room menu has a name, says who you are, and the arrow keys, Home, End and Escape work it", async ({ page }) => {
    await createRoom(page, { roomName: `Menu ${mark()}`, displayName: "Ana" });
    const room = page.getByRole("button", { name: "Room", exact: true });
    await expect(room).toHaveAttribute("aria-haspopup", "menu");
    await expect(room).toHaveAttribute("aria-expanded", "false");

    await openWithKeyboard(page);
    const menu = page.getByRole("menu", { name: "Room" });
    await expect(room).toHaveAttribute("aria-expanded", "true");
    // The head line says who you are (it replaces "You: Ana" of the old bar). It is no item.
    await expect(menu.locator(".menu-head-name")).toHaveText("Ana");
    await expect(menu.locator(".menu-head-you")).toHaveText("You");
    await expect(menu.locator(".menu-item .menu-label")).toHaveText(OWNER_ITEMS);
    await expect(menu.getByRole("menuitem")).toHaveCount(OWNER_ITEMS.length);
    // The counts and the state of the key stand at the right of their items.
    await expect(menu.locator(".menu-people .menu-meta")).toHaveText("1");
    await expect(menu.locator(".menu-labels .menu-meta")).toHaveText("0");
    await expect(menu.locator(".menu-archived .menu-meta")).toHaveText("0");
    await expect(menu.locator(".menu-owner-key .menu-meta")).toHaveText("Not saved");
    // The menu hangs under its button, inside the window, above the board.
    const box = await boxOf(menu);
    const opener = await boxOf(room);
    expect(box.y).toBeGreaterThanOrEqual(opener.y + opener.height);
    expect(box.x + box.width).toBeLessThanOrEqual(1280);

    // The first item has the focus; the arrow keys go round, Home and End jump.
    await expect(menu.locator(".menu-people")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator(".menu-labels")).toBeFocused();
    await page.keyboard.press("End");
    await expect(menu.locator(".menu-burn")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator(".menu-people")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(menu.locator(".menu-burn")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(menu.locator(".menu-people")).toBeFocused();

    // Escape closes the menu and gives the focus back to its button.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(room).toBeFocused();
    await expect(room).toHaveAttribute("aria-expanded", "false");

    // A click beside the open menu closes it too.
    await room.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(300, 500);
    await expect(menu).toHaveCount(0);
  });

  test("every action of the old header is reachable from the keyboard through the Room menu", async ({ page }) => {
    const roomName = `Reach ${mark()}`;
    await createRoom(page, { roomName, displayName: "Ana" });
    await waitForStoredChanges(page);
    const room = page.getByRole("button", { name: "Room", exact: true });
    // pick opens the menu and presses the item at index with Enter.
    const pick = async (index: number): Promise<void> => {
      await openWithKeyboard(page);
      for (let i = 0; i < index; i++) await page.keyboard.press("ArrowDown");
      await expect(page.locator(".menu.room-menu .menu-item").nth(index)).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator(".menu.room-menu")).toHaveCount(0);
    };

    // People, Labels, Archived and Activity open their panel; Escape closes it and the focus is
    // back on the Room button.
    const panels = [".members-panel", ".labels-panel", ".archived-panel", ".activity-panel"];
    for (const [i, panel] of panels.entries()) {
      await pick(i);
      await expect(page.locator(panel), panel).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(panel), panel).toHaveCount(0);
      await expect(room, panel).toBeFocused();
    }

    // Rename room: the dialog, a new name, and the bar shows it.
    await pick(5);
    await expect(page.locator(".dialog h2")).toHaveText("Rename room");
    const renamed = `${roomName} two`;
    await page.fill("#rename-input", renamed);
    await page.keyboard.press("Enter");
    await expect(page.locator(".dialog")).toHaveCount(0);
    await expect(page.locator(".board-name")).toHaveText(renamed);
    await waitForStoredChanges(page);

    // Save owner key: the owner-key dialog.
    await pick(6);
    await expect(page.locator(".dialog h2")).toHaveText("Owner key");
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0);

    // API tokens: the API tokens page at its own address; the item is marked as the page you are on.
    await pick(4);
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}\/tokens$/);
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app");
    await openWithKeyboard(page);
    await expect(page.locator(".menu.room-menu .menu-tokens")).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Escape");

    // Share and Rooms are buttons of the bar; the avatar stack opens People.
    await backToBoard(page);
    await expect(page.locator("main.board")).toBeVisible();
    await page.getByRole("button", { name: /^People: 1 member, 1 online: / }).click();
    await expect(page.locator(".members-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await expect(page.locator(".share-dialog .share-row")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.locator(".share-dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Rooms", exact: true }).click();
    await expect(page.locator(".device-rooms-item")).toBeVisible();
  });
});
