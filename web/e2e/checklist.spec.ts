// checklist.spec.ts (P2-06, FR-CARD-02/FR-CARD-13): checklists in the card panel, live in two
// browsers within 3 s, the tile badge, inline Markdown (bold, link, no raw HTML), keyboard
// reorder, and the read-only checklist on a view link.
import { expect, test } from "@playwright/test";
import { addCard, checklistMenu, createRoom, joinRoom, linksOf, mark } from "./helpers";

// sec is the checklist section of the open card panel.
function sec(page: import("@playwright/test").Page): import("@playwright/test").Locator {
  return page.locator('.card-panel section[aria-labelledby="card-section-checklist"]');
}

// LIVE_MS is the window for a change to appear in the other browser. PRD §5.5 promises one second,
// but a machine that runs three browsers, the server and the rest of the suite can need more, and a
// live check that fails on a busy developer machine says nothing about the product. The strict
// one-second measurement happens on the deployment in P5-07 (P2-FIX-14).
const LIVE_MS = 3000;

// itemsAre asserts the visible item texts, in order, within the given timeout.
async function itemsAre(page: import("@playwright/test").Page, texts: string[], timeout = 5000): Promise<void> {
  await expect(sec(page).locator(".checklist-item .checklist-text")).toHaveText(texts, { timeout });
}

test.describe("card checklists (P2-06)", () => {
  test("live checklist in two browsers: add, tick, move, edit, delete; badge; keyboard; view link read-only", async ({ page, browser }) => {
    test.setTimeout(120_000); // three browser contexts live at once; the default 30 s is too tight
    const { owner } = await createRoom(page, { roomName: `Check ${mark()}` });
    const { edit, view } = await linksOf(owner);
    const cardTitle = `Checklist card ${mark()}`;
    await addCard(page, "To do", cardTitle);

    // A second browser joins with the edit link and opens the same card.
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await page2.goto(edit);
    await joinRoom(page2, `Bo ${mark()}`);
    for (const p of [page, page2]) {
      await p.locator(".card", { hasText: cardTitle }).first().click();
      await expect(sec(p)).toBeVisible();
    }

    // A adds three items, one at a time: each one reaches B within 3 s, in order. One change is
    // measured at a time on purpose — a burst would time the queue's drain as well, which is not
    // what PRD §5.5 promises and what made this spec fail on a loaded machine (P2-FIX-14). The
    // tile counts nothing as done yet.
    const added: string[] = [];
    for (const text of ["one", "two", "**three**"]) {
      await page.locator(".checklist-add-input").fill(text);
      await page.locator(".checklist-add-input").press("Enter");
      added.push(text.replaceAll("**", ""));
      await itemsAre(page2, added, LIVE_MS);
    }
    await expect(page2.locator(".card-checklist-badge")).toHaveText("0/3");

    // B ticks "one"; A shows it ticked within 3 s and the tile counts it.
    await page2.locator('.checklist-toggle[aria-label="one"]').check();
    await expect(page.locator('.checklist-toggle[aria-label="one"]')).toBeChecked({ timeout: LIVE_MS });
    await expect(page.locator(".card-checklist-badge")).toHaveText("1/3", { timeout: LIVE_MS });

    // A moves "two" up: first in both within 3 s.
    await checklistMenu(page, "two", "Move up");
    await itemsAre(page2, ["two", "one", "three"], LIVE_MS);
    await itemsAre(page, ["two", "one", "three"]);

    // A edits "two" into a Markdown link; B shows the link within 3 s.
    await checklistMenu(page, "two", "Edit");
    await page.locator(".checklist-edit-input").fill("two [link](https://example.com)");
    await page.locator(".checklist-edit-input").press("Enter");
    const linkB = sec(page2).locator('.checklist-text a[href="https://example.com/"]');
    await expect(linkB).toBeVisible({ timeout: LIVE_MS });

    // Keyboard only (P2-FIX-40): focus "three"'s checkbox, Tab to the item's one button, open its
    // menu with Enter, go down to "Move up" and press Enter. The focus is back on the item's
    // button, so the same keys move it again → first in both.
    await page.locator('.checklist-toggle[aria-label="**three**"]').focus();
    await page.keyboard.press("Tab"); // → the item's menu button, the next tab stop
    const more = page.getByRole("button", { name: "Actions for: **three**", exact: true });
    await expect(more).toBeFocused();
    const entry = (name: string) => page.getByRole("menu", { name: "Actions for: **three**", exact: true }).getByRole("menuitem", { name, exact: true });
    await page.keyboard.press("Enter");
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(entry("Edit")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(entry("Move up")).toBeFocused();
    await page.keyboard.press("Enter"); // one position up: [two, three, one]
    await itemsAre(page, ["two link", "three", "one"]);
    await expect(more).toBeFocused(); // the focus is back on the item's button
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter"); // to the top (after = null)
    await itemsAre(page, ["three", "two link", "one"]);
    await itemsAre(page2, ["three", "two link", "one"], LIVE_MS);
    await expect(more).toBeFocused();
    // At the top "Move up" is still in the menu, disabled, and the arrow keys pass it; "Move
    // down" is disabled on the last item. Escape closes the menu, not the card, and the focus is
    // on the button again.
    await page.keyboard.press("Enter");
    await expect(entry("Move up")).toBeDisabled();
    await expect(entry("Move down")).toBeEnabled();
    await page.keyboard.press("ArrowDown");
    await expect(entry("Move down")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(sec(page)).toBeVisible();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Actions for: one", exact: true }).click();
    const last = page.getByRole("menu", { name: "Actions for: one", exact: true });
    await expect(last.getByRole("menuitem", { name: "Move down", exact: true })).toBeDisabled();
    await expect(last.getByRole("menuitem", { name: "Move up", exact: true })).toBeEnabled();
    // The menu lists its entries in this order, and no item shows a button of its own for them.
    await expect(last.getByRole("menuitem")).toHaveText(["Edit", "Move up", "Move down", "Delete"]);
    await page.keyboard.press("Escape");
    await expect(sec(page).locator(".checklist-item button")).toHaveCount(3);

    // B deletes "one"; gone in A within 3 s.
    await checklistMenu(page2, "one", "Delete");
    await itemsAre(page, ["three", "two link"], LIVE_MS);

    // An HTML item renders as plain text; no img anywhere.
    await page.locator(".checklist-add-input").fill("<img src=x onerror=alert(1)>");
    await page.locator(".checklist-add-input").press("Enter");
    await itemsAre(page2, ["three", "two link", "<img src=x onerror=alert(1)>"], LIVE_MS);
    await expect(sec(page).locator("img")).toHaveCount(0);

    // Two more items, each reaching B within 3 s, then two ticks (the label of a box is its raw
    // text): every tick reaches B within 3 s too, and the tile then counts 2 of 5.
    const current = ["three", "two link", "<img src=x onerror=alert(1)>"];
    for (const text of ["four", "five"]) {
      await page.locator(".checklist-add-input").fill(text);
      await page.locator(".checklist-add-input").press("Enter");
      current.push(text);
      await itemsAre(page2, current, LIVE_MS);
    }
    await page.locator('.checklist-toggle[aria-label="**three**"]').check();
    await expect(page2.locator('.checklist-toggle[aria-label="**three**"]')).toBeChecked({ timeout: LIVE_MS });
    await page.locator('.checklist-toggle[aria-label="four"]').check();
    await expect(page2.locator(".card-checklist-badge")).toHaveText("2/5", { timeout: LIVE_MS });
    await expect(page2.locator(".card-checklist-badge")).toHaveAttribute("aria-label", "Checklist: 2 of 5 done");

    // A view link shows the checklist read-only: disabled boxes, no buttons, no add field.
    const ctx3 = await browser.newContext();
    const page3 = await ctx3.newPage();
    await page3.goto(view);
    await page3.waitForSelector("main.board"); // a view link asks no name (OQ-02)
    await expect(page3.locator(".role-badge")).toHaveText("View only");
    await page3.locator(".card", { hasText: cardTitle }).first().click();
    await expect(sec(page3).locator(".checklist-item")).toHaveCount(5);
    await expect(sec(page3).locator(".checklist-toggle")).toHaveCount(5);
    for (const box of await sec(page3).locator(".checklist-toggle").all()) {
      await expect(box).toBeDisabled();
    }
    await expect(sec(page3).locator("button")).toHaveCount(0);
    await expect(sec(page3).locator(".checklist-add-input")).toHaveCount(0);
    await expect(page3.locator(".card-checklist-badge")).toHaveText("2/5");

    await page3.close();
    await ctx3.close();
    await page2.close();
    await ctx2.close();
  });
});
