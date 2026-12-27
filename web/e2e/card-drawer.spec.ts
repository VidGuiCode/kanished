// card-drawer.spec.ts (P2-FIX-40): the card drawer on the desktop layout. It floats inside the
// window, "Priority and dates" is one row of three fields, the card's own actions stay at its
// lower edge while the card scrolls, and a checklist item shows its tick box, its text and one
// button whose menu holds Edit, Move up, Move down and Delete. Only a browser applies the
// stylesheet, so the places and the colours are read here. The keyboard path of the menu is in
// checklist.spec.ts, the phone sheet in phone.spec.ts.
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { addCard, boxOf, checklistMenu, createRoom, expectOnTop, mark, waitForStoredChanges } from "./helpers";

// tokenColour resolves a theme token to the colour the browser computes.
async function tokenColour(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    document.body.append(probe);
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, token);
}

async function openCard(page: Page, items: string[]): Promise<Locator> {
  await page.setViewportSize({ width: 1280, height: 720 });
  await createRoom(page, { roomName: `Drawer ${mark()}` });
  const title = `Drawer card ${mark()}`;
  await addCard(page, "To do", title);
  await page.locator(".card", { hasText: title }).first().click();
  const panel = page.locator(".card-panel");
  await expect(panel).toBeVisible();
  for (const text of items) {
    await panel.locator(".checklist-add-input").fill(text);
    await panel.locator(".checklist-add-input").press("Enter");
    await expect(panel.locator(".checklist-text", { hasText: text })).toBeVisible();
  }
  await waitForStoredChanges(page);
  return panel;
}

test.describe("the card drawer (P2-FIX-40)", () => {
  test("the drawer floats in the window, the three fields of “Priority and dates” share a row, and the card's actions stay at its lower edge", async ({ page }) => {
    const panel = await openCard(page, ["one", "two", "three"]);

    // A sheet of glass 12 px inside the window, with round corners.
    const box = await boxOf(panel);
    expect(Math.round(box.y)).toBe(12);
    expect(Math.round(1280 - (box.x + box.width))).toBe(12);
    expect(Math.round(720 - (box.y + box.height))).toBe(12);
    expect(await panel.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("18px");

    // Priority, Start date and Due date: one row, the same width, each label above its field.
    const fields = ["#card-priority", "#card-start-date", "#card-due-date"];
    const boxes = [];
    for (const sel of fields) boxes.push(await boxOf(panel.locator(sel)));
    const [prio, start, due] = boxes;
    if (prio === undefined || start === undefined || due === undefined) throw new Error("a field is missing");
    expect(Math.abs(prio.y - start.y)).toBeLessThan(1.5);
    expect(Math.abs(start.y - due.y)).toBeLessThan(1.5);
    expect(prio.x + prio.width).toBeLessThan(start.x);
    expect(start.x + start.width).toBeLessThan(due.x);
    expect(Math.abs(prio.width - start.width)).toBeLessThan(1.5);
    expect(Math.abs(start.width - due.width)).toBeLessThan(1.5);
    expect(due.x + due.width).toBeLessThanOrEqual(box.x + box.width);
    for (const [i, name] of ["Priority", "Start date", "Due date"].entries()) {
      const label = await boxOf(panel.locator("label.date-label", { hasText: name }));
      const field = boxes[i];
      if (field === undefined) throw new Error("a field is missing");
      expect(label.y + label.height, name).toBeLessThanOrEqual(field.y + 0.5);
      expect(Math.abs(label.x - field.x), name).toBeLessThan(1.5);
    }
    // A date shows whole in its field, and "Clear" stands at the end of its label's line: the
    // field keeps its width and the row does not move.
    await panel.locator("#card-due-date").fill("2026-12-16");
    await expect(panel.locator(".date-clear:visible")).toHaveCount(1);
    await waitForStoredChanges(page);
    const dueField = panel.locator("#card-due-date");
    expect(await dueField.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const after = await boxOf(dueField);
    expect(Math.abs(after.y - due.y)).toBeLessThan(1.5);
    expect(Math.abs(after.width - due.width)).toBeLessThan(1.5);
    const clear = await boxOf(panel.locator(".date-clear:visible"));
    expect(clear.y + clear.height).toBeLessThanOrEqual(after.y + 0.5);
    expect(Math.abs(clear.x + clear.width - (after.x + after.width))).toBeLessThan(1.5);
    // A refused date says why under its own field.
    await panel.locator("#card-start-date").fill("2026-12-20");
    const error = panel.locator(".date-row:has(#card-start-date) + .field-error");
    await expect(error).toHaveText("The start date is after the due date.");
    const errorBox = await boxOf(error);
    const startNow = await boxOf(panel.locator("#card-start-date"));
    expect(errorBox.y).toBeGreaterThanOrEqual(startNow.y + startNow.height - 0.5);
    expect(Math.abs(errorBox.x - startNow.x)).toBeLessThan(1.5);
    expect(errorBox.x + errorBox.width).toBeLessThanOrEqual(startNow.x + startNow.width + 0.5);

    // "Checklist", its count and its bar share one line.
    const heading = await boxOf(panel.locator("#card-section-checklist"));
    const progress = await boxOf(panel.locator(".checklist-progress"));
    expect(progress.x).toBeGreaterThan(heading.x + heading.width);
    expect(Math.abs(progress.y + progress.height / 2 - (heading.y + heading.height / 2))).toBeLessThan(4);
    await expect(panel.locator(".checklist-progress")).toContainText("0 of 3 done");

    // Move to…, Archive and Delete card: one row at the lower edge of the drawer, whether the
    // card is scrolled to its start or to its end, and nothing of the card shows through it.
    const footer = panel.locator(".card-panel-footer");
    await expect(footer.locator("button")).toHaveText(["Move to…", "Archive", "Delete card"]);
    expect(await panel.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    for (const to of ["start", "end"] as const) {
      await panel.evaluate((el, where) => el.scrollTo(0, where === "start" ? 0 : el.scrollHeight), to);
      const foot = await boxOf(footer);
      const now = await boxOf(panel);
      expect(Math.abs(foot.y + foot.height - (now.y + now.height)), to).toBeLessThan(2.5);
      expect(Math.abs(foot.width - now.width), to).toBeLessThan(2.5);
      await expectOnTop(panel.locator(".card-panel-delete"));
      await expect(panel.locator(".card-panel-move"), to).toBeInViewport();
    }
    expect(await footer.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(await tokenColour(page, "--glass"));
    // A field that takes the focus by keyboard is not left under the row.
    await panel.evaluate((el) => el.scrollTo(0, 0));
    await panel.locator(".comment-add-input").focus();
    const comment = await boxOf(panel.locator(".comment-add-input"));
    expect(comment.y + comment.height).toBeLessThanOrEqual((await boxOf(footer)).y + 0.5);
  });

  test("Tab and Shift+Tab leave no control behind the bar at the top or the row at the lower edge", async ({ page }) => {
    const panel = await openCard(page, ["one", "two", "three", "four", "five", "six"]);
    for (const [key, from] of [["Tab", ".card-panel-close"], ["Shift+Tab", ".card-panel-delete"]] as const) {
      await panel.locator(from).focus();
      const covered: string[] = [];
      for (let steps = 1; ; steps++) {
        await page.keyboard.press(key);
        // Two frames: Safari scrolls one frame after the focus.
        const at = await page.evaluate(async () => {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          const el = document.activeElement as HTMLElement;
          const box = el.getBoundingClientRect();
          const bar = document.querySelector(".card-panel-top")!.getBoundingClientRect();
          const row = document.querySelector(".card-panel-footer")!.getBoundingClientRect();
          const free = el.closest(".card-panel-top, .card-panel-footer") !== null || (box.top >= bar.bottom - 0.5 && box.bottom <= row.top + 0.5);
          return { name: el.getAttribute("data-focus-key") ?? el.className, free, end: el.closest(".card-panel-top, .card-panel-footer") !== null };
        });
        if (!at.free) covered.push(at.name);
        // The buttons of the bar and of the row stand at both ends: the way between them is over at the next one.
        if (at.end && steps > 15) break;
        expect(steps).toBeLessThan(80);
      }
      expect(covered, key).toEqual([]);
    }
  });

  test("a checklist item is its tick box, its text and one button; the menu is a solid surface over the drawer and works with the mouse", async ({ page }) => {
    const panel = await openCard(page, ["one", "two", "three"]);
    const rows = panel.locator(".checklist-item");
    await expect(rows).toHaveCount(3);
    // One row each: the box, the text, the button at the right; no other button.
    for (let i = 0; i < 3; i++) {
      const row = rows.nth(i);
      await expect(row.locator("button")).toHaveCount(1);
      const tick = await boxOf(row.locator(".checklist-toggle"));
      const text = await boxOf(row.locator(".checklist-text"));
      const more = await boxOf(row.locator(".checklist-item-menu"));
      expect(tick.x + tick.width).toBeLessThanOrEqual(text.x);
      expect(text.x + text.width).toBeLessThanOrEqual(more.x + 0.5);
      expect(Math.abs(more.y + more.height / 2 - (text.y + text.height / 2))).toBeLessThan(6);
    }

    // The menu of the middle item: under its button, inside the window, on top of the drawer, and
    // solid (the drawer under it is glass already).
    const more = page.getByRole("button", { name: "Actions for: two", exact: true });
    await more.click();
    const menu = page.getByRole("menu", { name: "Actions for: two", exact: true });
    await expect(menu).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(menu.getByRole("menuitem")).toHaveText(["Edit", "Move up", "Move down", "Delete"]);
    await expect(menu.getByRole("separator")).toHaveCount(1);
    const menuBox = await boxOf(menu);
    const moreBox = await boxOf(more);
    // Low in the window there is no room under the button: the menu then stands above it.
    const under = menuBox.y >= moreBox.y + moreBox.height;
    const over = menuBox.y + menuBox.height <= moreBox.y;
    expect(under || over).toBe(true);
    expect(menuBox.y).toBeGreaterThanOrEqual(0);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(720);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(1280);
    expect(Math.abs(menuBox.x + menuBox.width - (moreBox.x + moreBox.width))).toBeLessThan(1.5);
    await expectOnTop(menu.getByRole("menuitem", { name: "Delete", exact: true }));
    expect(await menu.evaluate((el) => getComputedStyle(el).backdropFilter)).toBe("none");
    expect(await menu.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(await tokenColour(page, "--bg-raised"));
    expect(await menu.getByRole("menuitem", { name: "Delete", exact: true }).evaluate((el) => getComputedStyle(el).color)).toBe(
      await tokenColour(page, "--danger"),
    );
    // A click beside the menu closes it and nothing else: the card stays open.
    await page.mouse.click(menuBox.x - 40, menuBox.y + 10);
    await expect(menu).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "false");

    // Every entry does its work with the mouse.
    const texts = panel.locator(".checklist-text");
    await checklistMenu(page, "two", "Move up");
    await expect(texts).toHaveText(["two", "one", "three"]);
    await expect(more).toBeFocused();
    await waitForStoredChanges(page);
    await checklistMenu(page, "two", "Move down");
    await expect(texts).toHaveText(["one", "two", "three"]);
    await expect(more).toBeFocused();
    await waitForStoredChanges(page);
    await checklistMenu(page, "two", "Edit");
    await expect(panel.locator(".checklist-edit-input")).toBeFocused();
    await panel.locator(".checklist-edit-input").fill("two again");
    await panel.locator(".checklist-edit-save").click();
    await expect(texts).toHaveText(["one", "two again", "three"]);
    await expect(page.getByRole("button", { name: "Actions for: two again", exact: true })).toBeFocused();
    await waitForStoredChanges(page);
    await checklistMenu(page, "two again", "Delete");
    await expect(texts).toHaveText(["one", "three"]);
    // The item is gone: the focus is on the tick box of the item that took its place.
    await expect(panel.locator('.checklist-toggle[aria-label="three"]')).toBeFocused();
    await waitForStoredChanges(page);

    // A done item steps back: muted and struck through.
    await panel.locator('.checklist-toggle[aria-label="one"]').check();
    const done = rows.nth(0).locator(".checklist-text");
    await waitForStoredChanges(page);
    await expect.poll(() => done.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe("line-through");
    expect(await done.evaluate((el) => getComputedStyle(el).color)).toBe(await tokenColour(page, "--muted"));
    await waitForStoredChanges(page);
  });
});
