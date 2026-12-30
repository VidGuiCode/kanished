// share.spec.ts (P2-04): the board header (Rooms, name, role badge, Share, the Room menu with who
// you are), the Share dialog for owner/member/viewer, the owner-key dialog with room-key.json v2,
// the owner-key reminder (the "Key not saved" chip, P2-FIX-39), and rename with live propagation.
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  baseUrl,
  createRoom,
  joinRoom,
  linksOf,
  mark,
  onLayer,
  openRoomMenu,
  recordSecrets,
  roomMenu,
  roomMenuLabels,
  roomMenuYou,
  waitForStoredChanges,
} from "./helpers";

test.describe("header, share and owner key (P2-04)", () => {
  test("owner: header, Share with both derived links + QR, Owner key dialog, room-key.json v2, reminder gone after saving and after reload", async ({ page }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Share ${mark()}` });

    // Header: name, badge, Rooms, Share, the reminder (key not saved yet), and who you are in
    // the Room menu.
    await expect(page.locator(".board-name")).toContainText(roomName);
    await expect(page.locator(".role-badge")).toHaveText("Owner");
    expect(await roomMenuYou(page)).not.toBe("");
    const chip = page.locator(".key-chip");
    await expect(chip).toBeVisible();
    await expect(chip.locator(".key-chip-open")).toContainText("Key not saved");
    const menu = await openRoomMenu(page);
    await expect(menu.locator(".menu-owner-key .menu-meta")).toHaveText("Not saved");
    await page.keyboard.press("Escape");
    await page.click(".all-rooms-button");
    await expect(page.locator("h1")).toHaveText("Kanished"); // back on the start page
    await page.locator(".device-rooms-open").click();
    await expect(page.locator("main.board")).toBeVisible();

    // Share: join + view link, derived from the owner key, with QR.
    await page.click(".share-button");
    await expect(page.locator(".dialog h2")).toContainText("Share");
    const rows = page.locator(".share-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator(".share-copy")).toHaveAccessibleName("Copy edit link");
    await expect(rows.nth(1).locator(".share-copy")).toHaveAccessibleName("Copy view-only link");
    const { edit, view } = await linksOf(owner);
    await expect(rows.nth(0).locator("h3")).toHaveText("Join link — can edit");
    await expect(rows.nth(0).locator(".share-link")).toHaveValue(edit);
    await expect(rows.nth(1).locator("h3")).toHaveText("View link — view only");
    await expect(rows.nth(1).locator(".share-link")).toHaveValue(view);
    await rows.nth(0).locator(".share-qr-toggle").click();
    await expect(rows.nth(0).locator(".share-qr svg")).toBeVisible();

    // Owner key dialog: download room-key.json (v2) → the reminder is gone and stays gone.
    await page.click(".owner-key-button");
    await expect(page.locator(".dialog h2")).toHaveText("Owner key");
    await expect(page.locator(".dialog-warning")).toContainText("nobody can recover it");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click(".owner-key-download")]);
    expect(download.suggestedFilename()).toBe("room-key.json");
    const parsed = JSON.parse(await readFile(await download.path(), "utf-8")) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["host", "kanished", "owner", "roomId"]);
    expect(parsed.kanished).toBe(2);
    expect(parsed.owner).toBe(owner);
    await page.locator(".dialog .dialog-cancel").click();
    await expect(page.locator(".key-chip")).toBeHidden();
    // The page shows it first and stores it a moment later.
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]")[0]?.ownerKeySaved)).toBe(true);
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator(".key-chip")).toBeHidden();
    // "Save owner key" stays in the Room menu and no longer says "Not saved".
    const after = await openRoomMenu(page);
    await expect(after.locator(".menu-owner-key .menu-label")).toHaveText("Save owner key");
    await expect(after.locator(".menu-owner-key .menu-meta")).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("the × of the “Key not saved” chip hides it for good; the Room menu still says “Not saved” (OQ-34)", async ({ page }) => {
    await createRoom(page);
    const chip = page.locator(".key-chip");
    await expect(chip).toBeVisible();
    const dismiss = page.getByRole("button", { name: "Hide this reminder on this device" });
    await dismiss.click();
    await expect(chip).toBeHidden();
    // The focus does not stay on the hidden button.
    await expect(page.locator(".room-menu-button")).toBeFocused();
    // The page shows it first and stores it a moment later.
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]")[0]?.ownerKeyReminderOff)).toBe(true);
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(chip).toBeHidden();
    // The key is still not saved, and the menu says so and opens the owner-key dialog.
    const menu = await openRoomMenu(page);
    await expect(menu.locator(".menu-owner-key .menu-meta")).toHaveText("Not saved");
    await menu.locator(".menu-owner-key").click();
    await expect(page.locator(".dialog h2")).toHaveText("Owner key");
    await page.locator(".dialog .dialog-cancel").click();
  });

  test("the chip opens the owner-key dialog, by mouse and by keyboard", async ({ page }) => {
    await createRoom(page);
    const open = page.locator(".key-chip-open");
    await open.click();
    await expect(page.locator(".dialog h2")).toHaveText("Owner key");
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".dialog h2")).toHaveText("Owner key");
    await page.keyboard.press("Escape");
    await expect(page.locator(".key-chip")).toBeVisible(); // looking at the dialog saves nothing
  });

  test("member (join link): board as Can edit, no Rename, Share shows only the join link + the owner line", async ({ page, browser }) => {
    const { owner } = await createRoom(page);
    const { edit } = await linksOf(owner);
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(edit);
    await joinRoom(page2, `Mem ${mark()}`); // P2-05: the join prompt comes first
    await expect(page2.locator(".role-badge")).toHaveText("Can edit");
    expect(await roomMenuLabels(page2)).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]); // no Rename room
    await expect(page2.locator(".key-chip")).toHaveCount(0);
    await page2.click(".share-button");
    await expect(page2.locator(".share-row")).toHaveCount(1);
    await expect(page2.locator(".share-row .share-link")).toHaveValue(edit);
    await expect(page2.locator(".share-dialog")).toContainText("Only the owner can share a view-only link.");
    await expect(page2.locator(".owner-key-button")).toHaveCount(0);
    await page2.close();
    await ctx2.close();
  });

  test("viewer (view link): board as View only, Share shows only the view link", async ({ page, browser }) => {
    const { owner } = await createRoom(page);
    const { view } = await linksOf(owner);
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(view);
    await expect(page2.locator("main.board")).toBeVisible();
    await expect(page2.locator(".role-badge")).toHaveText("View only");
    await page2.click(".share-button");
    await expect(page2.locator(".share-row")).toHaveCount(1);
    await expect(page2.locator(".share-row")).toHaveAttribute("data-role", "view");
    await expect(page2.locator(".share-row .share-link")).toHaveValue(view);
    await page2.close();
    await ctx2.close();
  });

  test("owner link opened in another browser: board as Owner and Share shows the same two links", async ({ page, browser }) => {
    const { owner } = await createRoom(page);
    const { edit, view } = await linksOf(owner);
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(owner);
    await joinRoom(page2, `Owner2 ${mark()}`); // P2-05: even an owner joins in a new browser
    await expect(page2.locator(".role-badge")).toHaveText("Owner");
    expect(new URL(page2.url()).hash).toBe(""); // fragment stripped after the record was saved
    await page2.click(".share-button");
    const rows = page2.locator(".share-row");
    await expect(rows.nth(0).locator(".share-link")).toHaveValue(edit);
    await expect(rows.nth(1).locator(".share-link")).toHaveValue(view);
    await page2.close();
    await ctx2.close();
  });

  test("a server that does not answer: the known links show at once, and a late answer brings the newer one", async ({ page, browser }) => {
    const { owner, edit, view } = await createRoom(page);
    // Another owner device resets the join link; this page does not know it yet.
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(owner);
    await joinRoom(page2, `Owner2 ${mark()}`);
    await page2.click(".share-button");
    const otherRow = page2.locator('.share-row[data-role="edit"]');
    await otherRow.locator(".share-reset").click();
    await page2.locator(".dialog", { hasText: "Reset the join link?" }).locator(".dialog-confirm").click();
    await expect(otherRow.locator(".share-reset-note")).toBeVisible();
    const newEdit = await otherRow.locator(".share-link").inputValue();
    await recordSecrets(newEdit);
    await ctx2.close();

    let answer = (): void => {};
    const held = new Promise<void>((r) => (answer = r));
    await page.route(/\/api\/v1\/rooms\/[^/?]+$/, async (route) => {
      await held;
      await route.continue();
    });
    await page.click(".share-button");
    const rows = page.locator(".share-row");
    await expect(rows.nth(0).locator(".share-link")).toHaveValue(edit, { timeout: 2000 });
    await expect(rows.nth(1).locator(".share-link")).toHaveValue(view);
    await expect(page.locator(".share-check")).toHaveText("Checking whether these links are the current ones…");
    await expect(rows.nth(0).locator(".share-copy")).toBeFocused();
    answer();
    await expect(rows.nth(0).locator(".share-link")).toHaveValue(newEdit);
    await expect(rows.nth(1).locator(".share-link")).toHaveValue(view);
    await expect(page.locator(".share-check")).toHaveCount(0);
  });

  test("rename: owner renames; header, member browser (live) and the start-page list show the new name", async ({ page, browser }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Old ${mark()}` });
    const { edit } = await linksOf(owner);
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(edit);
    await joinRoom(page2, `Mem ${mark()}`);

    const newName = `New ${mark()}`;
    await roomMenu(page, "rename");
    await page.fill("#rename-input", newName);
    await page.click(".dialog-confirm");
    await expect(page.locator(".board-name")).toContainText(newName);
    // Live over SSE in the member's browser (within 3 s).
    await expect(page2.locator(".board-name")).toContainText(newName, { timeout: 3000 });
    // Persists after reload and shows in the start-page list.
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator(".board-name")).toContainText(newName);
    await page.goto(`${baseUrl()}/`);
    await expect(page.locator(".device-rooms-open")).toContainText(newName);
    expect(roomName).toContain(mark());
    await page2.close();
    await ctx2.close();
  });

  test("Share with both QR codes open fits a 1280x800 screen, scrolls inside and Close is clickable (P2-FIX-20)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRoom(page);
    await page.click(".share-button");
    const dialog = page.locator(".dialog");
    const rows = page.locator(".share-row");
    await expect(rows).toHaveCount(2);
    for (const i of [0, 1]) {
      await rows.nth(i).locator(".share-qr-toggle").click();
      await expect(rows.nth(i).locator(".share-qr svg")).toBeVisible();
    }
    for (const name of ["QR code of the join link", "QR code of the view link"]) await expect(page.getByRole("img", { name })).toBeVisible();

    // The dialog box lies inside the viewport, and its content is taller than the box, so the
    // dialog scrolls inside (without the cap it ran from y=-170 to 970).
    // Polled like every layout check in the e2e specs: on a busy machine a single read right after
    // the QR codes show can come before the page has settled (P2-FIX-26).
    await expect
      .poll(() =>
        dialog.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const problems: string[] = [];
          if (r.x < 0 || r.y < 0 || r.right > 1280 || r.bottom > 800) {
            problems.push(`box outside the viewport: ${r.x},${r.y} to ${r.right},${r.bottom}`);
          }
          if (el.scrollHeight <= el.clientHeight) problems.push(`no inner scroll: ${el.scrollHeight} <= ${el.clientHeight}`);
          return problems;
        }),
      )
      .toEqual([]);

    // The title is reachable at the top, and Close is clickable (Playwright scrolls it into view
    // inside the dialog and checks that nothing covers it).
    await dialog.evaluate((el) => el.scrollTo(0, 0));
    await expect(dialog.locator("h2")).toBeInViewport();
    await page.locator(".share-close").click();
    await expect(dialog).toHaveCount(0);
  });

  test("a refused clipboard shows the owner link selected, and the key still counts as not saved", async ({ page }) => {
    const { owner } = await createRoom(page);
    await page.locator(".key-chip-open").click();
    const field = page.locator(".owner-key-link");
    await expect(field).toBeHidden();
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    });
    await page.locator(".owner-key-copy").click();
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(owner);
    await page.keyboard.press("Escape");
    await expect(page.locator(".key-chip-open")).toBeVisible();
  });
});
