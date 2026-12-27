// board.spec.ts (P1-13): columns and cards through the real UI — add / rename / move / delete, the
// card panel with safe Markdown, confirms, and persistence across a reload.
import { expect, test, type Page } from "@playwright/test";
import { addCard, card, createRoom, mark, onLayer, openBoard, waitForStoredChanges } from "./helpers";

async function setup(page: Page): Promise<void> {
  await createRoom(page);
  await openBoard(page);
}

async function columnTitles(page: Page): Promise<string[]> {
  return page.locator("section.column .column-title").allTextContents();
}

async function addColumn(page: Page, title: string): Promise<void> {
  await page.click(".add-column-button");
  await page.fill(".add-column-input", title);
  await page.click(".add-column-submit");
  await expect(page.locator("section.column .column-title").last()).toHaveText(title);
}

function columnByTitle(page: Page, title: string) {
  return page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) }).first();
}

test.describe("board", () => {
  test("columns and cards: add / rename / move / delete, safe markdown panel, confirms, reload keeps state", async ({ page }) => {
    await setup(page);
    expect(await columnTitles(page)).toEqual(["To do", "Doing", "Done"]);

    // Add a column.
    const extra = `Extra ${mark()}`;
    await addColumn(page, extra);
    expect(await columnTitles(page)).toEqual(["To do", "Doing", "Done", extra]);

    // Rename the first column via the menu (inline form, Enter commits).
    const backlog = `Backlog ${mark()}`;
    const first = page.locator("section.column").first();
    await first.locator(".column-menu").click();
    await page.locator('[role="menuitem"]', { hasText: "Rename" }).click();
    await first.locator(".column-rename").fill(backlog);
    await first.locator(".column-rename").press("Enter");
    await expect(first.locator(".column-title")).toHaveText(backlog);

    // Move it right: Doing becomes the first column.
    await first.locator(".column-menu").click();
    await page.locator('[role="menuitem"]', { hasText: "Move right" }).click();
    await expect(page.locator("section.column .column-title").first()).toHaveText("Doing");

    // Delete the empty extra column (no confirm when it has no cards).
    await columnByTitle(page, extra).locator(".column-menu").click();
    await page.locator('[role="menuitem"]', { hasText: "Delete" }).click();
    await expect(page.locator("section.column")).toHaveCount(3);

    // Add 3 cards to the (now first) Doing column.
    const cardTitles = [`Card one ${mark()}`, `Card two ${mark()}`, `Card three ${mark()}`];
    for (const t of cardTitles) await addCard(page, "Doing", t);
    const doing = page.locator("section.column").first();
    await expect(doing.locator(".card")).toHaveCount(3);

    // Card panel: safe Markdown description (bold, list, link, and a dropped <img onerror>).
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await doing.locator(".card").first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click(".card-panel-add-desc");
    const desc = `**bold ${mark()}**\n\n- item one\n\n[example](https://example.com)\n\n<img src=x onerror=alert(1)>`;
    await page.fill(".card-panel-desc-input", desc);
    await page.click(".card-panel-save");
    const md = page.locator(".card-panel .md");
    await expect(md.locator("strong")).toHaveText(`bold ${mark()}`);
    const link = md.locator("a");
    await expect(link).toHaveAttribute("href", "https://example.com/");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
    await expect(md.locator("img")).toHaveCount(0);
    await expect(md.locator("li")).toHaveText("item one");
    expect(dialogs).toEqual([]); // the onerror never fired

    // Delete the card via the panel (confirm dialog).
    await page.click(".card-panel-delete");
    await page.locator(".dialog-confirm", { hasText: "Delete card" }).click();
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await expect(doing.locator(".card")).toHaveCount(2);

    // Delete the Doing column with its 2 cards: the confirm shows the count.
    await doing.locator(".column-menu").click();
    await page.locator('[role="menuitem"]', { hasText: "Delete" }).click();
    await expect(page.locator(".dialog")).toContainText("2 cards");
    await page.locator(".dialog-confirm", { hasText: "Delete column" }).click();
    // Wait until the server has every change before the checks and the reload: "Saved" stays for
    // two seconds only and can hide a newer queued change, so it does not say this. With a change
    // still unsent the board asks before the page unloads (P2-FIX-03b), and the dialog listener
    // above never answers that question, so the reload would hang (P2-FIX-14).
    await expect(page.locator("section.column")).toHaveCount(2);
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    expect(await columnTitles(page)).toEqual([backlog, "Done"]);

    // Reload: the columns come back in the same order.
    await page.reload();
    await page.waitForSelector("main.board");
    expect(await columnTitles(page)).toEqual([backlog, "Done"]);
  });

  test("cards that are added one after another, before the server has answered, all stay and keep their order (P5-FIX-06)", async ({ page }) => {
    await createRoom(page);
    // No answer comes before every card is there, so each one is typed while the ones before are still on their way.
    let answer = (): void => {};
    const allTyped = new Promise<void>((done) => (answer = done));
    await page.route("**/api/v1/rooms/*/events", async (route) => {
      if (route.request().method() === "POST") await allTyped;
      await route.continue();
    });
    const titles = ["One", "Two", "Three", "Four"];
    for (const title of titles) await addCard(page, "To do", title, "without waiting");
    await expect(page.locator("main.board")).toHaveAttribute("data-pending", "4");
    answer();
    await waitForStoredChanges(page);
    for (const title of titles) await expect(card(page, title)).toHaveCount(1);
    const order = page.locator("section.column").first().locator(".card-open .card-title");
    await expect(order).toHaveText(titles);
    await page.reload();
    await expect(order).toHaveText(titles);
  });
});
