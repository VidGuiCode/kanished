// card-consistency.spec.ts (P2-FIX-35): the card panel looks and behaves the same in every
// section. Sizes, list marks, the dim of the backdrop and the scroll position exist only in a
// browser with the real stylesheet, so they are read here.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, boxOf, card, createRoom, mark, roomMenu, waitForStoredChanges } from "./helpers";

function column(page: Page, title: string): Locator {
  return page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) }).first();
}

// look reads what makes up the look of a button.
function look(loc: Locator): Promise<string> {
  return loc.first().evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.color, s.backgroundColor, s.borderTopColor, s.borderTopStyle, s.borderTopWidth, s.fontSize, s.fontWeight, s.paddingLeft].join(" | ");
  });
}

function px(loc: Locator, property: string): Promise<number> {
  return loc.first().evaluate((el, p) => parseFloat(getComputedStyle(el).getPropertyValue(p)), property);
}

test.describe("card panel consistency (P2-FIX-35)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 640 });
    await createRoom(page, { roomName: `Card ${mark()}`, displayName: `Ana ${mark()}` });
  });

  test("headings, lists, links and remove buttons have one look; dates say what is wrong where it is wrong", async ({ page }) => {
    const title = `Look ${mark()}`;
    await addCard(page, "To do", title);
    await card(page, title).click();
    const panel = page.locator(".card-panel");

    await panel.locator(".card-panel-add-desc").click();
    await panel.locator(".card-panel-desc-input").fill(`# Goal ${mark()}\n\n## Parts\n\n- one\n- two`);
    await panel.locator(".card-panel-save").click();
    await expect(panel.locator(":scope > .md h1")).toBeVisible();
    for (const item of ["first", "second"]) {
      await panel.locator(".checklist-add-input").fill(`${item} item`);
      await panel.locator(".checklist-add-button").click();
    }
    await panel.locator(".link-open").click();
    await panel.locator(".link-url-input").fill("https://example.com/a/long/address");
    await panel.locator(".link-add-button").click();
    await expect(panel.locator(".link-item")).toHaveCount(1);
    await panel.locator(".link-url-input").fill("https://docs.example.org/pricing");
    await panel.locator(".link-title-input").fill(`Pricing ${mark()}`);
    await panel.locator(".link-add-button").click();
    await expect(panel.locator(".link-item")).toHaveCount(2);
    await panel.locator(".comment-add-input").fill(`Options ${mark()}:\n\n- left\n- right`);
    await panel.locator(".comment-add-button").click();
    await expect(panel.locator(".comment .md li")).toHaveCount(2);
    await panel.locator("#card-due-date").fill("2026-12-01");
    await expect(panel.locator(".date-clear:visible")).toHaveCount(1);
    await waitForStoredChanges(page);

    // Every section heading has one size, "Description" included; a Markdown heading is smaller,
    // and the card title is the largest.
    const headings = await panel.locator("h3").evaluateAll((els) =>
      els.filter((el) => el.closest(".md") === null).map((el) => `${el.textContent}: ${getComputedStyle(el).fontSize}`),
    );
    expect(headings.length).toBeGreaterThan(6);
    expect(headings[0]).toMatch(/^Description: /);
    expect(new Set(headings.map((h) => h.split(": ")[1])).size).toBe(1);
    const section = await px(panel.locator("section.card-section h3"), "font-size");
    expect(await px(panel.locator(":scope > .md h1"), "font-size")).toBeLessThan(section);
    expect(await px(panel.locator(":scope > .md h2"), "font-size")).toBeLessThan(section);
    expect(await px(panel.locator(".card-panel-title"), "font-size")).toBeGreaterThan(section);

    // The same list mark in the description and in a comment.
    const mark1 = await panel.locator(":scope > .md ul").first().evaluate((el) => getComputedStyle(el).listStyleType);
    const mark2 = await panel.locator(".comment .md ul").first().evaluate((el) => getComputedStyle(el).listStyleType);
    expect(mark1).toBe("disc");
    expect(mark2).toBe("disc");

    // A link without a title shows its address once; a link with a title has its host after it.
    const links = panel.locator(".link-item");
    await expect(links.nth(0).locator(".link-anchor")).toHaveText("https://example.com/a/long/address");
    await expect(links.nth(0).locator(".link-host")).toHaveCount(0);
    await expect(links.nth(1).locator(".link-host")).toHaveText("docs.example.org");

    // One look for every small remove action.
    const looks = new Set<string>();
    // A checklist item has no remove button of its own: "Delete" is in the item's menu (P2-FIX-40).
    await expect(panel.locator(".checklist-item-delete")).toHaveCount(0);
    for (const selector of [".date-clear:visible", ".link-delete", ".comment-delete"]) {
      looks.add(await look(panel.locator(selector)));
    }
    expect([...looks]).toHaveLength(1);
    // The quiet look is not the look of a secondary button of the same card.
    expect(looks.has(await look(panel.locator(".card-panel-edit-title")))).toBe(false);

    // A click on the words of a label puts the cursor in its field.
    await panel.locator("label.date-label", { hasText: "Start date" }).click();
    await expect(panel.locator("#card-start-date")).toBeFocused();
    await panel.locator("label.date-label", { hasText: "Priority" }).click();
    await expect(panel.locator("#card-priority")).toBeFocused();

    // A start date after the due date: the date stays in the field, the message stands under
    // that field and no wider than it (the three fields share one row since P2-FIX-40, so Due date
    // stands beside it, not under it), and nothing is saved.
    await panel.locator("#card-start-date").fill("2026-12-05");
    const error = panel.locator(".date-row:has(#card-start-date) + .field-error");
    await expect(error).toHaveText("The start date is after the due date.");
    await expect(panel.locator("#card-start-date")).toHaveValue("2026-12-05");
    const errorBox = await boxOf(error);
    const startBox = await boxOf(panel.locator("#card-start-date"));
    const dueBox = await boxOf(panel.locator("#card-due-date"));
    expect(errorBox.y).toBeGreaterThanOrEqual(startBox.y + startBox.height - 0.5);
    expect(Math.abs(errorBox.x - startBox.x)).toBeLessThan(1.5);
    expect(errorBox.x + errorBox.width).toBeLessThanOrEqual(startBox.x + startBox.width + 0.5);
    expect(errorBox.x + errorBox.width).toBeLessThan(dueBox.x);
    // The empty start date had no Clear; the kept date has one, and it empties the field.
    await panel.locator('button[aria-label="Clear start date"]').click();
    await expect(panel.locator("#card-start-date")).toHaveValue("");
    await expect(error).toBeHidden();
    await expect(panel.locator('button[aria-label="Clear start date"]')).toBeHidden();
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await card(page, title).click();
    await expect(page.locator("#card-start-date")).toHaveValue("");
    await expect(page.locator("#card-due-date")).toHaveValue("2026-12-01");
  });

  test("a tick far down the card keeps the card where it is; a click on the title edits it", async ({ page }) => {
    const title = `Scroll ${mark()}`;
    await addCard(page, "To do", title);
    await card(page, title).click();
    const panel = page.locator(".card-panel");
    for (const item of ["one", "two", "three", "four", "five", "six"]) {
      await panel.locator(".checklist-add-input").fill(`${item} item`);
      await panel.locator(".checklist-add-button").click();
    }
    await expect(panel.locator(".checklist-toggle")).toHaveCount(6);
    await waitForStoredChanges(page);

    // The focus is in another field, the last box is in view, the panel is scrolled.
    await panel.locator(".comment-add-input").focus();
    // Safari brings the cursor into view one frame after the focus, and would undo the next scroll.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const last = panel.locator(".checklist-toggle").last();
    await last.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const before = await panel.evaluate((el) => el.scrollTop);
    expect(before).toBeGreaterThan(100);
    await last.click();
    await expect(last).toBeChecked();
    await waitForStoredChanges(page);
    expect(Math.abs((await panel.evaluate((el) => el.scrollTop)) - before)).toBeLessThanOrEqual(1);
    // A second tick, now with the focus on a box.
    await panel.locator(".checklist-toggle").nth(4).click();
    await waitForStoredChanges(page);
    expect(Math.abs((await panel.evaluate((el) => el.scrollTop)) - before)).toBeLessThanOrEqual(1);

    // The title: a click starts the edit with the name selected; Enter saves.
    await panel.evaluate((el) => {
      el.scrollTop = 0;
    });
    expect(await panel.locator(".card-panel-title").evaluate((el) => getComputedStyle(el).cursor)).toBe("text");
    await panel.locator(".card-panel-title").click();
    const input = panel.locator(".card-panel-title-input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(title);
    const renamed = `Renamed ${mark()}`;
    await input.fill(renamed);
    await input.press("Enter");
    await expect(panel.locator(".card-panel-title")).toHaveText(renamed);
    await expect(panel.locator(".card-panel-edit-title")).toBeFocused();
  });

  test("a click on a column name renames it; the error has its own line and the field keeps its width", async ({ page }) => {
    const doing = page.locator("section.column").nth(1);
    await expect(doing.locator(".column-title")).toHaveText("Doing");
    await doing.locator(".column-title").click();
    const input = doing.locator(".column-rename");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Doing");
    const width = (await boxOf(input)).width;
    await input.fill("");
    await input.press("Enter");
    const error = doing.locator(".column-header .field-error");
    await expect(error).toHaveText("Enter a column title.");
    const inputBox = await boxOf(input);
    const errorBox = await boxOf(error);
    expect(inputBox.width).toBeGreaterThanOrEqual(width - 1);
    expect(errorBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
    const name = `Review ${mark()}`;
    await input.fill(name);
    await input.press("Enter");
    await expect(doing.locator(".column-title")).toHaveText(name);
    await expect(column(page, name).locator(".column-menu")).toBeVisible(); // the menu is still there
  });

  test("a card opened from Archived says so first, and the dark theme has one dim", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const title = `Old ${mark()}`;
    await addCard(page, "To do", title);
    const item = column(page, "To do").locator(".card-item", { hasText: title });
    await item.locator(".card-actions").click();
    await page.locator(".menu .menu-item", { hasText: "Archive" }).click();
    await expect(item).toHaveCount(0);
    await roomMenu(page, "archived");
    await page.locator(".archived-panel .archived-card", { hasText: title }).click();
    const panel = page.locator(".card-panel");
    const banner = panel.locator(".archived-banner");
    await expect(banner).toContainText("This card is archived.");
    await expect(panel.locator(".card-panel-column")).toHaveText("Was in To do");
    // The notice is above the title and the Edit title button.
    await waitForStoredChanges(page);
    const bannerBox = await boxOf(banner);
    expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual((await boxOf(panel.locator(".card-panel-title"))).y + 1);
    expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual((await boxOf(panel.locator(".card-panel-edit-title"))).y + 1);

    // Two drawers, one dim: the backdrop under Archived is clear, the card's backdrop dims.
    const grounds = await page.locator(".drawer-backdrop").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
    expect(grounds).toHaveLength(2);
    expect(grounds[0]).toBe("rgba(0, 0, 0, 0)");
    expect(grounds[1]).not.toBe("rgba(0, 0, 0, 0)");

    // A room without labels: the picker says so and names the next step.
    await panel.locator(".label-edit").click();
    await expect(panel.locator(".label-picker-empty")).toHaveText("No labels yet.");
    await expect(panel.locator(".label-manage")).toHaveText("Create a label");
    await expect(panel.locator(".label-manage")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel.locator(".label-manage")).toHaveCount(0);
    await expect(panel).toBeVisible(); // Escape closed the picker, not the card

    // Restore: the notice goes, the card says where it is, and Close has the focus.
    await banner.locator(".archived-banner-restore").click();
    await expect(banner).toHaveCount(0);
    await expect(panel.locator(".card-panel-column")).toHaveText("In To do");
    await expect(panel.locator(".card-panel-close")).toBeFocused();
  });
});
