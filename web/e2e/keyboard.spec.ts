// keyboard.spec.ts (P2-16, FR-BOARD-05): a card moves with the keyboard alone — Space picks it up,
// the arrow keys move the preview, Space drops it — the move survives a reload, and Escape cancels
// without sending anything. The announcements go to the polite live region. The last test goes from
// the start page to an export without a mouse. The focus is in sight at every step, and no bar that
// stays in view covers it, also in small windows and with very large text (P5-06).
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, baseUrl, card, createRoom, createToken, mark, openWay, roomMenu, roomMenuButton, waitForStoredChanges, withConnectorNote } from "./helpers";

// focusSeen says what a person sees of the control that has the focus: its "ring", or what is wrong. A control that is
// covered shows at none of the points measured. No control of the page has the focus: "nothing".
const focusSeen = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(":focus-visible");
    if (el === null) return "nothing";
    const { outlineStyle, outlineWidth } = getComputedStyle(el);
    const { left, top, width, height } = el.getBoundingClientRect();
    const shows = (x: number, y: number): boolean => el.contains(document.elementFromPoint(left + width * x, top + height * y));
    const parts = [0.02, 0.1, 0.3, 0.5, 0.7, 0.9, 0.98];
    const problem = outlineStyle === "none" || parseFloat(outlineWidth) < 2 ? "no ring" : parts.some((x) => parts.some((y) => shows(x, y))) ? "" : "covered";
    return problem ? `${problem}: ${el.outerHTML.slice(0, 200)}` : "ring";
  });

// tabTo presses Tab until the control has the focus, and looks after every press whether a person sees where the focus is.
async function tabTo(page: Page, control: Locator): Promise<void> {
  await expect(control).toBeVisible();
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    // From the last control the focus leaves the page, and the next Tab brings it back.
    expect(await focusSeen(page)).toMatch(/^(ring|nothing)$/);
    if (await control.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab does not reach ${control.toString()}`);
}

// walk goes round the page once in each direction, and returns the controls that the focus reached and nobody sees.
async function walk(page: Page): Promise<string[]> {
  const hidden = new Set<string>();
  for (const key of ["Tab", "Shift+Tab"]) {
    await page.evaluate(() => document.querySelector("[data-walked]")?.removeAttribute("data-walked"));
    for (let i = 0; ; i++) {
      expect(i, "one round").toBeLessThan(150);
      await page.keyboard.press(key);
      const seen = await focusSeen(page);
      if (seen !== "ring" && seen !== "nothing") hidden.add(`${key}, ${seen}`);
      // The round ends where it began.
      const isBack = await page.evaluate(() => {
        if (document.querySelector("[data-walked]")) return document.activeElement?.hasAttribute("data-walked");
        if (document.activeElement !== document.body) document.activeElement?.setAttribute("data-walked", "");
        return false;
      });
      if (isBack) break;
    }
  }
  return [...hidden];
}

test.describe("keyboard moves (P2-16)", () => {
  test("Space, arrows, Space move a card into Doing and keep it there; Escape cancels", async ({ page }) => {
    await createRoom(page);
    const cardTitle = `Keyboard card ${mark()}`;
    await addCard(page, "To do", cardTitle);
    const todo = page.locator("section.column", { hasText: "To do" }).first();
    const doing = page.locator("section.column", { hasText: "Doing" }).first();
    const tile = todo.locator(".card-open", { hasText: cardTitle }).first();
    const live = page.locator('[aria-live="polite"]');

    // Pick up: the tile is marked and the announcement names the card.
    await tile.focus();
    await page.keyboard.press("Space");
    await expect(page.locator(".card.is-picked")).toHaveCount(1);
    await expect(live).toContainText(`Picked up “${cardTitle}”.`);

    // One column right: the preview shows the card in Doing before the drop, and the announcement
    // names the whole position (the column is empty at this point: 1 of 1).
    await page.keyboard.press("ArrowRight");
    await expect(doing.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await expect(live).toHaveText(`“${cardTitle}”, “Doing”, position 1 of 1.`);

    // Drop: the tile stays in Doing and nothing is picked any more.
    await page.keyboard.press("Space");
    await expect(page.locator(".card.is-picked")).toHaveCount(0);
    await expect(doing.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await expect(live).toHaveText(`Dropped “${cardTitle}” in “Doing”, position 1 of 1.`);

    // The move is stored: after a reload the card is still in Doing. Waiting for the confirmation
    // keeps the reload from reading the board before the move reached the server (P2-FIX-14).
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    const doingAfter = page.locator("section.column", { hasText: "Doing" }).first();
    await expect(doingAfter.locator(".card-open", { hasText: cardTitle })).toBeVisible();

    // Escape cancels a pick-up: the card does not move.
    const tileAgain = doingAfter.locator(".card-open", { hasText: cardTitle }).first();
    await tileAgain.focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator('section.column', { hasText: "To do" }).first().locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(live).toContainText("Move cancelled.");
    await expect(doingAfter.locator(".card-open", { hasText: cardTitle })).toBeVisible();
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator('section.column', { hasText: "Doing" }).first().locator(".card-open", { hasText: cardTitle })).toBeVisible();
  });

  test("after a column is deleted the focus is on the menu button of its neighbour (P2-FIX-50)", async ({ page }) => {
    await createRoom(page);
    const menus = page.locator("section.column .column-menu");
    await expect(menus).toHaveCount(3);
    await menus.nth(1).focus();
    await page.keyboard.press("Enter");
    await page.locator(".menu .menu-item", { hasText: "Delete" }).press("Enter");
    await expect(menus).toHaveCount(2);
    await expect(menus.nth(1)).toBeFocused();
  });

  test("from an empty start page to an export without a mouse, with the focus in sight at every step (P5-06)", async ({ page }) => {
    test.setTimeout(60_000);
    const { keyboard } = page;
    const named = (name: string): Locator => page.getByRole("button", { name, exact: true });
    const open = async (control: Locator): Promise<void> => {
      await tabTo(page, control);
      await keyboard.press("Enter");
    };
    const roomMenu = async (item: string): Promise<void> => {
      await open(page.locator(".room-menu-button"));
      const entry = page.locator(".menu .menu-item", { hasText: item });
      for (let i = 0; i < 15 && !(await entry.evaluate((el) => el === document.activeElement)); i++) await keyboard.press("ArrowDown");
      await expect(entry).toBeFocused();
      await keyboard.press("Enter");
    };

    await page.goto(baseUrl());
    await expect(page.locator("#room-name")).toBeFocused();
    await keyboard.type(`Project ${mark()}`);
    await tabTo(page, page.locator("#display-name"));
    await keyboard.type(`Ana ${mark()}`);
    await keyboard.press("Enter");
    await expect(page.locator("main.board")).toBeVisible();

    await open(page.locator(".share-button"));
    await expect(page.getByRole("dialog", { name: /^Share/ })).toBeVisible();
    await keyboard.press("Escape");
    await expect(page.locator(".share-button")).toBeFocused();

    await open(page.locator(".add-column-button"));
    await keyboard.type(`Later ${mark()}`);
    await keyboard.press("Enter");
    await expect(page.locator(".column-title", { hasText: "Later" })).toBeVisible();

    const title = `Write ${mark()}`;
    const inColumn = (name: string): Locator => page.locator("section.column", { hasText: name }).first();
    await open(inColumn("To do").locator(".add-card"));
    await keyboard.type(title);
    await keyboard.press("Enter");
    const tile = page.locator(".card-open", { hasText: title });
    await expect(tile).toBeVisible();
    await keyboard.press("Escape");

    await open(tile);
    const panel = page.locator(".card-panel");
    await tabTo(page, panel.locator(".checklist-add-input"));
    await keyboard.type(`First step ${mark()}`);
    await keyboard.press("Enter");
    await expect(panel.locator(".checklist-item")).toHaveCount(1);
    await tabTo(page, panel.locator(".comment-add-input"));
    await keyboard.type(`Done soon ${mark()}`);
    await open(panel.locator(".comment-add-button"));
    await expect(panel.locator(".comment")).toHaveCount(1);
    await keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    await expect(tile).toBeFocused();
    await expect(tile).toHaveAccessibleDescription("Press Space to move this card.");
    await keyboard.press("Space");
    await keyboard.press("ArrowRight");
    await keyboard.press("Space");
    await expect(inColumn("Doing").locator(".card-open", { hasText: title })).toBeFocused();
    await waitForStoredChanges(page);

    await roomMenu("API tokens");
    await expect(page.locator(".tokens-page")).toBeVisible();
    await open(named("Back to board"));
    await expect(tile).toBeVisible();

    await roomMenu("Export");
    await expect(page.getByRole("dialog", { name: "Export this room" })).toBeVisible();
    await keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0);
    await expect(page.locator(".room-menu-button")).toBeFocused();
  });

  // Back through a page is where a bar at the top covers what comes next. 640 x 400 is a window of 1280 x 800 with the page at 200 %.
  for (const [what, viewport, standard] of [
    ["a phone", { width: 360, height: 740 }, 16],
    ["a phone with text at 200 %", { width: 360, height: 740 }, 32],
    ["a tablet", { width: 768, height: 1024 }, 16],
    ["a page at 200 %", { width: 640, height: 400 }, 16],
    ["a desktop with text at 200 %", { width: 1280, height: 800 }, 32],
  ] as const) {
    test(`no bar covers what has the focus on the board, in a card and on the API tokens page: ${what} (P5-06)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(viewport);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Page.setFontSizes", { fontSizes: { standard } });
      await withConnectorNote(page); // the bar is at its highest
      await createRoom(page);
      for (let i = 0; i < 8; i++) await addCard(page, "To do", `Card ${i} ${mark()}`);
      await page.locator(".add-card-cancel").click();
      await waitForStoredChanges(page);
      await expect(page.locator(".badge-ai-used")).toBeVisible();
      expect(await walk(page), "board").toEqual([]);

      await card(page, "Card 0").click();
      for (let i = 0; i < 5; i++) {
        await page.locator(".checklist-add-input").fill(`Step ${i} ${mark()}`);
        await page.keyboard.press("Enter");
        await expect(page.locator(".checklist-item")).toHaveCount(i + 1);
      }
      expect(await walk(page), "card").toEqual([]);
      // The controls of the bar are in view already: the card does not move when they take the focus.
      const panel = page.locator(".card-panel");
      await panel.evaluate((el) => (el.scrollTop = 150));
      await panel.locator(".card-panel-close").focus();
      expect(await panel.evaluate((el) => el.scrollTop)).toBe(150);
      await page.locator(".card-panel-close").click();

      await roomMenu(page, "tokens");
      await openWay(page, "Private");
      await createToken(page, `Laptop ${mark()}`);
      await page.click(".token-done");
      await expect(page.locator(".token-row")).toHaveCount(1);
      expect(await walk(page), "API tokens").toEqual([]);
      await page.evaluate(() => scrollTo(0, 120));
      await page.locator(roomMenuButton(page)).focus();
      expect(await page.evaluate(() => scrollY)).toBe(120);
    });
  }
});
