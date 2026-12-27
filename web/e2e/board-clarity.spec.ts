// board-clarity.spec.ts (P2-FIX-34): what only a browser with the real stylesheet can show — the
// tick of a chosen menu option, the size of the tile's small text, the header that does not move
// while "Saved" shows, and the way back after an archive.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, boxOf, card, createRoom, mark, openRoomMenu, waitForStoredChanges } from "./helpers";

function column(page: Page, title: string): Locator {
  return page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) }).first();
}

// tickOf reads the mark a menu option draws before its text: the width of its right border. A
// chosen option has a 2 px tick; an option that is not chosen has no border at all.
async function tickOf(option: Locator): Promise<string> {
  return option.evaluate((el) => getComputedStyle(el, "::before").borderRightWidth);
}

test.describe("board clarity (P2-FIX-34)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRoom(page, { roomName: `Clarity ${mark()}`, displayName: `Ana ${mark()}` });
  });

  test("a chosen filter option and the Done column show a tick; a filter without a match has one Clear filters", async ({ page }) => {
    const title = `Tick ${mark()}`;
    await addCard(page, "To do", title);

    await page.locator(".filter-menu-button", { hasText: "Priority" }).click();
    const urgent = page.locator(".filter-menu .menu-item", { hasText: "Urgent" });
    const low = page.locator(".filter-menu .menu-item", { hasText: "Low" });
    expect(await tickOf(urgent)).toBe("0px");
    await urgent.click();
    await expect(urgent).toHaveAttribute("aria-checked", "true");
    expect(await tickOf(urgent)).toBe("2px");
    expect(await tickOf(low)).toBe("0px");
    // The texts of the options stay in one line: the tick has its own column.
    expect(Math.abs((await boxOf(urgent.locator(":scope > *").first())).x - (await boxOf(low.locator(":scope > *").first())).x)).toBeLessThan(1);
    await page.keyboard.press("Escape");

    // No card is urgent: the board says so once, and the only Clear filters is the bar's.
    await expect(page.locator(".filter-status")).toHaveText("No cards match");
    await expect(page.getByText(/match/)).toHaveCount(1);
    await expect(page.locator(".filter-clear")).toHaveCount(1);
    await page.locator(".filter-bar .filter-clear").click();
    await expect(page.locator(".filter-status")).toBeEmpty();
    await expect(card(page, title)).toBeVisible();

    // The column menu: "Done column" is ticked on the done column and not on another.
    await column(page, "Done").locator(".column-menu").click();
    const flag = page.locator(".menu .menu-item", { hasText: "Done column" });
    await expect(flag).toHaveAttribute("aria-checked", "true");
    expect(await tickOf(flag)).toBe("2px");
    await page.keyboard.press("Escape");
    await column(page, "To do").locator(".column-menu").click();
    await expect(flag).toHaveAttribute("aria-checked", "false");
    expect(await tickOf(flag)).toBe("0px");
    await page.keyboard.press("Escape");
  });

  test("Archive from the tile menu offers Undo; the header does not move while Saved shows", async ({ page }) => {
    const title = `Undo ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    await expect(page.locator(".save-line")).toHaveText("", { timeout: 10_000 }); // "Saved" has left

    const lefts = (): Promise<number[]> =>
      page.evaluate(() =>
        [".people-stack-button", ".share-button", ".room-menu-button", ".board-name"].map(
          (s) => document.querySelector(s)?.getBoundingClientRect().left ?? -1,
        ),
      );
    const before = await lefts();
    expect(before.every((x) => x >= 0)).toBe(true);

    // A second card is saved: "Saved" shows in its own slot and no header item moves.
    await addCard(page, "To do", `Other ${mark()}`);
    await expect(page.locator(".save-line")).toHaveText("Saved");
    expect(await lefts()).toEqual(before);

    // The archive changes a number in the Room menu ("Archived 1"), not in the bar (P2-FIX-39), so
    // the items still stay where they are.
    const item = column(page, "To do").locator(".card-item", { hasText: title });
    await item.locator(".card-actions").click();
    await page.locator(".menu .menu-item", { hasText: "Archive" }).click();
    await expect(item).toHaveCount(0); // the menu counts what is archived when it opens
    const menu = await openRoomMenu(page);
    await expect(menu.locator(".menu-archived .menu-meta")).toHaveText("1");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await waitForStoredChanges(page);
    expect(await lefts()).toEqual(before);

    const toast = page.locator(".toast");
    await expect(toast.locator(".toast-text")).toHaveText("Card archived");
    await expect(item).toHaveCount(0);
    await toast.locator(".toast-action").click();
    await expect(toast).toHaveCount(0);
    await expect(item).toBeVisible();
    // It stands above the other card again (P3-FIX-13), here and for everyone.
    await expect(column(page, "To do").locator(".card-open").first()).toContainText(title);
    // Undo brings the focus back to the card, and the card is no longer in Archived.
    await expect(item.locator(".card-open")).toBeFocused();
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(card(page, title)).toBeVisible();
  });

  test("the tile's small text is readable, an empty title says what is missing, and “No cards yet” leaves with the add-card box", async ({ page }) => {
    const doing = column(page, "Doing");
    await expect(doing.locator(".empty-note")).toHaveText("No cards yet");
    await doing.locator(".add-card").click();
    await expect(doing.locator(".add-card-input")).toBeFocused();
    await expect(doing.locator(".empty-note")).toHaveCount(0);
    await doing.locator(".add-card-submit").click();
    await expect(doing.locator(".field-error")).toHaveText("Enter a card title.");
    await page.keyboard.press("Escape");
    await expect(doing.locator(".empty-note")).toHaveText("No cards yet");

    const title = `Badge ${mark()}`;
    await addCard(page, "To do", title);
    await card(page, title).click();
    await page.locator(".comment-add-input").fill(`Note ${mark()}`);
    await page.locator(".comment-add-button").click();
    await expect(page.locator(".card-panel .comment")).toHaveCount(1);
    await page.click(".card-panel-close");

    const badge = column(page, "To do").locator(".card-comment-badge");
    await expect(badge).toHaveText("1");
    await expect(badge).toHaveAttribute("aria-label", "1 comment");
    await expect(badge.locator("svg.icon")).toBeVisible();
    await waitForStoredChanges(page);
    const sizes = await page.evaluate(() =>
      [".card-comment-badge", ".column-count", ".filter-status"].map((s) => {
        const el = document.querySelector(s);
        return el === null ? 0 : parseFloat(getComputedStyle(el).fontSize);
      }),
    );
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(12);
    // The icon is as tall as the number next to it.
    expect((await boxOf(badge.locator("svg.icon"))).height).toBeCloseTo(12, 0);
  });
});
