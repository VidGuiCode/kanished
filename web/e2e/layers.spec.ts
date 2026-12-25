// layers.spec.ts (P2-FIX-05, desktop project): every dialog, panel and menu shows on top of what
// opened it. The check is real: isOnTop asks the browser which element a click at the centre would
// hit, so a panel or a dialog that sits under another one fails the test instead of looking fine.
// expectOnTop polls that check until it holds, so a re-render under load cannot fail it (P2-FIX-26).
import { expect, test } from "@playwright/test";
import { addCard, boxOf, createRoom, expectOneSidePanelPerPair, expectOnTop, mark, roomMenu, waitForStoredChanges } from "./helpers";

const T = 5000; // every wait is an expect with a timeout of 5 s or less

test.describe("layers: dialogs and panels (P2-FIX-05)", () => {
  test.describe.configure({ timeout: 60_000 });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
  });

  test("delete-card confirm is on top of the card panel", async ({ page }) => {
    await createRoom(page);
    const title = `Layer ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });

    await page.click(".card-panel-delete");
    const confirm = page.locator(".dialog-confirm");
    await expect(confirm).toBeVisible({ timeout: T });
    await expectOnTop(confirm, T);

    await confirm.click();
    await expect(page.locator(".card", { hasText: title })).toHaveCount(0, { timeout: T });
  });

  test("card opened from Archived is on top of the Archived panel", async ({ page }) => {
    await createRoom(page);
    const title = `Archived ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await page.click(".card-panel-archive");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });

    await roomMenu(page, "archived");
    const archived = page.locator(".archived-card", { hasText: title });
    await expect(archived).toBeVisible({ timeout: T });
    await archived.click();

    const close = page.locator(".card-panel-close");
    await expect(close).toBeVisible({ timeout: T });
    await expectOnTop(close, T); // the card panel is above the panel that opened it

    // Escape closes the card panel; the Archived panel stays open.
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".archived-panel")).toBeVisible({ timeout: T });
  });

  test("leaving the room closes the card panel and gives the page back", async ({ page }) => {
    await createRoom(page);
    const title = `Closes ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    // Since P2-FIX-30 the header is inert under the open panel, so "Rooms" cannot be pressed
    // while the panel is open. The browser's Back button still leaves the room: the room is
    // opened from the start page's list first, so that Back has the start page to go to (creating
    // a room replaces the start page in the history).
    await page.click(".all-rooms-button");
    await page.click(".device-rooms-open");
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
    await expect(page.locator("#app")).toHaveAttribute("inert", "");
    await page.goBack();
    // The start page's create form exists only there; the board's h1 is .board-name, so a bare "h1"
    // matches the board as well.
    await expect(page.locator("#room-name")).toBeVisible({ timeout: T });
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    // Nothing of the drawer stays over the start page: no backdrop, and the page takes input.
    await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
    await expect(page.locator("#app")).not.toHaveAttribute("inert", "");
    await page.fill("#room-name", "usable");
    await expect(page.locator("#room-name")).toHaveValue("usable");
  });
});

// One side panel at a time (P2-FIX-29). The owner saw Labels and People open together on the API
// tokens page, one lying over half of the other. The frame every side panel uses closes the open
// one now, and since P2-FIX-30 an open panel is a modal drawer, so the second panel's button is
// out of reach until the first is closed. The pairs are gone through on the board and on that page.
test.describe("layers: one side panel at a time (P2-FIX-29)", () => {
  test.describe.configure({ timeout: 120_000 });

  test("every pair of side panels at 1280 px leaves one panel, on the board and on the API tokens page", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRoom(page);
    await waitForStoredChanges(page);
    await expectOneSidePanelPerPair(page, false);

    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toBeVisible({ timeout: T });
    await expectOneSidePanelPerPair(page, false);
    // The page is still there under the panels.
    await expect(page.locator(".tokens-title")).toBeVisible({ timeout: T });
  });

  test("with the mouse on a wide screen: Labels, then People, on the API tokens page", async ({ page }) => {
    // The owner's case. At 1920 px the open Labels panel leaves the left part of the header in
    // view. Since P2-FIX-30 the page under a drawer is dimmed and inert, so a real click on the
    // header lands on the backdrop: it closes Labels, and the next click opens People.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await createRoom(page);
    await waitForStoredChanges(page);
    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toBeVisible({ timeout: T });

    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible({ timeout: T });
    const name = await boxOf(page.locator(".board-name"));
    await page.mouse.click(name.x + name.width / 2, name.y + name.height / 2);
    await expect(page.locator(".side-panel")).toHaveCount(0, { timeout: T });
    // Labels was opened from the Room menu: its button has the focus again.
    await expect(page.locator(".room-menu-button")).toBeFocused({ timeout: T });
    await expect(page.locator(".tokens-title")).toBeVisible({ timeout: T }); // still on the page

    // People, with a real click on the avatar stack.
    await page.click(".people-stack-button");
    await expect(page.locator(".members-panel")).toBeVisible({ timeout: T });
    await expect(page.locator(".side-panel")).toHaveCount(1, { timeout: T });
    await expect(page.locator(".members-panel .members-close")).toBeFocused({ timeout: T });
    await expectOnTop(page.locator(".members-panel .members-close"), T);

    // Close gives the focus back to the avatar stack, which opened People.
    await page.click(".members-close");
    await expect(page.locator(".side-panel")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".people-stack-button")).toBeFocused({ timeout: T });
  });

  test("a card opened from Archived still sits on top of the Archived panel, and Labels then replaces Archived", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRoom(page);
    const title = `Stack ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await page.click(".card-panel-archive");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await waitForStoredChanges(page);

    await roomMenu(page, "archived");
    await page.locator(".archived-card", { hasText: title }).click();
    await expectOnTop(page.locator(".card-panel-close"), T); // the P2-FIX-05 stacking stays
    await expect(page.locator(".archived-panel")).toBeVisible({ timeout: T });

    // "Manage labels" in the card opens the Labels panel: Archived closes, the card stays, and
    // Labels is the one side panel, on top.
    await page.click(".card-panel .label-edit");
    await page.click(".card-panel .label-manage");
    await expect(page.locator(".labels-panel")).toBeVisible({ timeout: T });
    await expect(page.locator(".side-panel")).toHaveCount(1, { timeout: T });
    await expect(page.locator(".card-panel")).toHaveCount(1, { timeout: T });
    await expectOnTop(page.locator(".labels-panel .labels-close"), T);

    // Escape closes the panel on top, then what is open in the card, then the card. The focus is
    // back on "Manage labels", inside the open label picker: Escape there closes the picker, as it
    // does from a tick box of the picker (P2-FIX-35).
    await page.keyboard.press("Escape");
    await expect(page.locator(".side-panel")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
    await expect(page.locator(".card-panel .label-manage")).toBeFocused({ timeout: T });
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel .label-manage")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".card-panel .label-edit")).toBeFocused({ timeout: T });
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
  });
});

// P2-FIX-53: a layer that closes takes nothing with it, and the focus lands on what is in view.
test.describe("layers and the layout, pickers and clicks (P2-FIX-53)", () => {
  test("a click beside an open Labels or Assign picker does what it was meant for", async ({ page }) => {
    await createRoom(page);
    const title = `Picker ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await page.fill(".checklist-add-input", "Item");
    await page.click(".checklist-add-button");
    await waitForStoredChanges(page);
    const tick = page.locator(".checklist-toggle");
    let ticked = false;
    for (const [button, open] of [
      [".label-edit", ".label-manage"],
      [".assignee-assign", ".assignee-picker"],
    ] as const) {
      await page.click(button);
      await expect(page.locator(open)).toBeVisible();
      await tick.click();
      ticked = !ticked;
      await expect(page.locator(open)).toHaveCount(0);
      await expect(tick).toBeChecked({ checked: ticked });

      await page.click(button);
      await expect(page.locator(open)).toBeVisible();
      await page.locator(".comment-add-input").first().click();
      await page.keyboard.type("typed");
      await expect(page.locator(open)).toHaveCount(0);
      await expect(page.locator(".comment-add-input").first()).toHaveValue("typed");
      await page.locator(".comment-add-input").first().fill("");
    }
    await waitForStoredChanges(page);
  });

  test("the label picker of a card is still open after a label was created in the Labels panel", async ({ page }) => {
    await createRoom(page);
    const title = `Create ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await page.click(".label-edit");
    await page.click(".label-manage");
    await page.click(".labels-panel .label-new .label-name-input");
    await page.keyboard.type("Bug");
    await page.click(".labels-panel .label-create");
    await expect(page.locator(".labels-panel")).toContainText("Bug");
    await page.click(".labels-close");
    await expect(page.locator(".labels-panel")).toHaveCount(0);
    await expect(page.locator(".label-manage")).toBeFocused();
    // The new label is on the card already (P3-FIX-11).
    await expect(page.locator(".label-option", { hasText: "Bug" }).locator("input")).toBeChecked();
    await expect(page.locator(".card-panel .label-chips")).toHaveText("Bug");
    await waitForStoredChanges(page);
  });

  test("a resize into the other layout closes the Room menu, and the focus goes to the menu button in view", async ({ page }) => {
    const wide = { width: 1280, height: 840 };
    const narrow = { width: 360, height: 800 };
    await page.setViewportSize(wide);
    await createRoom(page);
    await page.click(".room-menu-button");
    await expect(page.locator(".room-menu")).toBeVisible();
    await page.setViewportSize(narrow);
    await expect(page.locator(".room-menu")).toHaveCount(0);
    await expect(page.locator(".header-menu-button")).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

    // A side panel that was opened from the phone's menu.
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    await page.setViewportSize(wide);
    await page.keyboard.press("Escape");
    await expect(page.locator(".labels-panel")).toHaveCount(0);
    await expect(page.locator(".room-menu-button")).toBeFocused();

    // People from the avatar stack, which a phone does not have.
    await page.click(".people-stack-button");
    await expect(page.locator(".members-panel")).toBeVisible();
    await page.setViewportSize(narrow);
    await page.keyboard.press("Escape");
    await expect(page.locator(".header-menu-button")).toBeFocused();

    // The phone's filter sheet has no place on a wide window.
    await roomMenu(page, "filters");
    await expect(page.locator(".filter-sheet")).toBeVisible();
    await page.setViewportSize(wide);
    await expect(page.locator(".filter-sheet")).toHaveCount(0);
    await expect(page.locator(".room-menu-button")).toBeFocused();
  });
});
