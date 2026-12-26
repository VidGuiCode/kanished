// join.spec.ts (P2-05, FR-LINK-04/FR-LINK-01): opening a join link asks once for a display name,
// the member's first change reaches the owner live, and reloading skips the prompt; a view link
// opens the board read-only with no edit control anywhere.
import { expect, test } from "@playwright/test";
import { addCard, createRoom, joinRoom, linksOf, mark, roomMenuLabels, roomMenuYou, waitForStoredChanges } from "./helpers";

test.describe("join flow (P2-05)", () => {
  test("join link: prompt → board; the owner sees the member's card live; reload skips the prompt", async ({ page, browser }) => {
    const { owner, roomName } = await createRoom(page, { roomName: `Join ${mark()}` });
    const { edit } = await linksOf(owner);
    // A fresh context: a member is a different browser, with its own device records.
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(edit);
    await expect(page2.locator("h1")).toContainText(`Join “${roomName}”`);
    await expect(page2.locator("#join-name")).toBeFocused();

    // Empty submit shows the plain-words error, nothing is sent.
    await page2.click('button[type="submit"]');
    await expect(page2.locator("#join-name-error")).toHaveText("Enter your name.");
    await expect(page2.locator("main.board")).toHaveCount(0);

    const name = `Bo ${mark()}`;
    const start = Date.now();
    await joinRoom(page2, name);
    await expect(page2.locator(".role-badge")).toHaveText("Can edit");

    // The member's first change (PRD §5.1: under 30 s from link to edit) reaches the owner.
    const card = `Member card ${mark()}`;
    await addCard(page2, "To do", card);
    await expect(page.locator(".card", { hasText: card }).first()).toBeVisible();
    expect((Date.now() - start) / 1000).toBeLessThan(30);

    // Reloading the joined window opens the board directly, without the prompt. The member's card
    // and join are stored first, or the reload reads the board before them (P2-FIX-14).
    await waitForStoredChanges(page2);
    await page2.reload();
    await expect(page2.locator("main.board")).toBeVisible();
    await expect(page2.locator("#join-name")).toHaveCount(0);
    // The device record remembers the member's name (the head line of the Room menu).
    expect(await roomMenuYou(page2)).toBe(name);
    await page2.close();
    await ctx2.close();
  });

  test("view link: board read-only — View only badge, no edit control anywhere, card panel is text", async ({ page, context }) => {
    const { owner } = await createRoom(page);
    const { view } = await linksOf(owner);
    const page2 = await context.newPage();
    await page2.goto(view);
    await expect(page2.locator("main.board")).toBeVisible();
    await expect(page2.locator("#join-name")).toHaveCount(0); // a view link asks no name (OQ-02)
    await expect(page2.locator(".role-badge")).toHaveText("View only");
    for (const sel of [".add-column-button", ".column-menu", ".add-card"]) {
      await expect(page2.locator(sel)).toHaveCount(0);
    }
    // No Rename room, no API tokens and no Activity in a view link's Room menu.
    expect(await roomMenuLabels(page2)).toEqual(["People", "Labels", "Archived", "Export…"]);
    // The owner's card is visible; opening it shows text only, no input, no delete.
    await addCard(page, "To do", `Owner card ${mark()}`);
    await expect(page2.locator(".card", { hasText: "Owner card" }).first()).toBeVisible();
    await page2.locator(".card").first().click();
    await expect(page2.locator(".card-panel")).toBeVisible();
    await expect(
      page2.locator(".card-panel input, .card-panel textarea, .card-panel-edit-title, .card-panel-edit-desc, .card-panel-delete"),
    ).toHaveCount(0);
    await page2.close();
  });
});
