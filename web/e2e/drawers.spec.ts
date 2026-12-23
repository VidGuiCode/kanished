// drawers.spec.ts (P2-FIX-30, desktop project): every side panel and the card panel are modal
// drawers. jsdom does not act on `inert` and has no layout, so what a person meets is proven here,
// in a browser: a real click on the dimmed page closes the drawer and does not press what is under
// the pointer, real Tab presses never leave the drawer, and the focus goes back to the opener.
// Every wait is an expect on the final state; nothing sleeps. A check that something did NOT
// happen is read right after the input that would have caused it: the handlers are synchronous.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, createRoom, expectOnTop, mark, roomMenu, waitForStoredChanges } from "./helpers";

const T = 5000;

// The drawers the board opens for an owner: the item of the Room menu (P2-FIX-39), the drawer, and
// what has the focus once it is open (Labels starts in its name field, the others on their Close
// button).
const SIDE = [
  { name: "People", item: "people", panel: ".members-panel", focus: ".members-close" },
  { name: "Labels", item: "labels", panel: ".labels-panel", focus: ".label-name-input" },
  { name: "Archived", item: "archived", panel: ".archived-panel", focus: ".archived-close" },
  { name: "Activity", item: "activity", panel: ".activity-panel", focus: ".activity-close" },
] as const;

// A point on the dimmed page that is not under any drawer at 1280 px: the "Rooms" button at the
// left end of the header. A click there must close the drawer and must not leave the room.
async function allRoomsPoint(page: Page): Promise<{ x: number; y: number }> {
  return page.locator(".all-rooms-button").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
}

// hitAt names what a click at the point would hit.
async function hitAt(page: Page, at: { x: number; y: number }): Promise<string> {
  return page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className ?? "", at);
}

// focusInside reports whether the focus is on an element inside the drawer.
async function focusInside(page: Page, panel: string): Promise<boolean> {
  return page.evaluate((sel) => {
    const drawer = document.querySelector(sel);
    const active = document.activeElement;
    return drawer !== null && active !== null && active !== document.body && drawer.contains(active);
  }, panel);
}

// expectTabStaysInside presses Tab and Shift+Tab more often than the drawer has stops and checks
// after every press that the focus is still inside it. `first` is the drawer's first stop: the
// focus must come round to it again, which proves the wrap and not only a long drawer.
async function expectTabStaysInside(page: Page, panel: string, first: string, presses: number): Promise<void> {
  let atFirst = 0;
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Tab");
    expect(await focusInside(page, panel), `${panel}: Tab press ${i + 1}`).toBe(true);
    if (await page.locator(`${panel} ${first}`).evaluate((el) => el === document.activeElement)) atFirst++;
  }
  expect(atFirst, `${panel}: the focus came round to the first stop`).toBeGreaterThanOrEqual(2);
  let atFirstBack = 0;
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(await focusInside(page, panel), `${panel}: Shift+Tab press ${i + 1}`).toBe(true);
    if (await page.locator(`${panel} ${first}`).evaluate((el) => el === document.activeElement)) atFirstBack++;
  }
  expect(atFirstBack, `${panel}: backwards, the focus came round to the first stop`).toBeGreaterThanOrEqual(2);
}

// expectModal checks what every open drawer has: one backdrop under it, the app inert, and the
// header button under the pointer covered by the backdrop.
async function expectModal(page: Page, panel: string): Promise<void> {
  await expect(page.locator(panel)).toBeVisible({ timeout: T });
  await expect(page.locator(panel)).toHaveAttribute("aria-modal", "true");
  await expect(page.locator(".drawer-backdrop")).toHaveCount(1);
  await expect(page.locator("#app")).toHaveAttribute("inert", "");
  expect(await hitAt(page, await allRoomsPoint(page))).toBe("drawer-backdrop");
}

// expectClosed checks that nothing of a drawer is left and the page is usable again.
async function expectClosed(page: Page, panel: string): Promise<void> {
  await expect(page.locator(panel)).toHaveCount(0, { timeout: T });
  await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
  await expect(page.locator("#app")).not.toHaveAttribute("inert", "");
  // Still on the board: the click that closed the drawer did not press "Rooms" under it.
  await expect(page.locator("main.board")).toBeVisible();
  await expect(page.locator("#room-name")).toHaveCount(0);
}

function tile(page: Page, title: string): Locator {
  return page.locator(".card-open", { hasText: title }).first();
}

test.describe("modal drawers (P2-FIX-30)", () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("each side panel: a click on the dimmed page closes it, the header under the click is not pressed, the focus returns", async ({ page }) => {
    await createRoom(page);
    await waitForStoredChanges(page);

    for (const d of SIDE) {
      await roomMenu(page, d.item);
      await expectModal(page, d.panel);
      await expect(page.locator(`${d.panel} ${d.focus}`), d.name).toBeFocused({ timeout: T });

      // A real click where "Rooms" is: the backdrop takes it.
      const at = await allRoomsPoint(page);
      await page.mouse.click(at.x, at.y);
      await expectClosed(page, d.panel);
      // The focus is back on the button of the Room menu, which opened the drawer; the menu is closed.
      await expect(page.locator(".room-menu-button"), d.name).toBeFocused({ timeout: T });
      await expect(page.locator(".room-menu-button"), d.name).toHaveAttribute("aria-expanded", "false");
    }

    // The avatar stack opens People too, and gets the focus back.
    await page.click(".people-stack-button");
    await expectModal(page, ".members-panel");
    const at = await allRoomsPoint(page);
    await page.mouse.click(at.x, at.y);
    await expectClosed(page, ".members-panel");
    await expect(page.locator(".people-stack-button")).toBeFocused({ timeout: T });
  });

  test("the card panel: a click on the dimmed page closes it and the focus returns to the card", async ({ page }) => {
    await createRoom(page);
    const title = `Drawer ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    await tile(page, title).click();
    await expectModal(page, ".card-panel");
    await expect(page.locator(".card-panel-close")).toBeFocused({ timeout: T });

    const at = await allRoomsPoint(page);
    await page.mouse.click(at.x, at.y);
    await expectClosed(page, ".card-panel");
    await expect(tile(page, title)).toBeFocused({ timeout: T });
  });

  test("Tab never leaves a drawer: every side panel and the card panel", async ({ page }) => {
    await createRoom(page);
    const title = `Tab ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    for (const d of SIDE) {
      await roomMenu(page, d.item);
      await expect(page.locator(`${d.panel} ${d.focus}`), d.name).toBeFocused({ timeout: T });
      // The Labels panel has the most stops of the four (name, one colour stop, Create): 12
      // presses go round each of them at least twice.
      await expectTabStaysInside(page, d.panel, `button[aria-label="Close"]`, 12);
      await page.keyboard.press("Escape");
      await expect(page.locator(d.panel)).toHaveCount(0, { timeout: T });
    }

    // The card panel has many stops, and each date field is several presses long.
    await tile(page, title).click();
    await expect(page.locator(".card-panel-close")).toBeFocused({ timeout: T });
    await expectTabStaysInside(page, ".card-panel", ".card-panel-close", 100);
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
  });

  test("Archived, then a card: the click outside closes only the card, the next one closes Archived", async ({ page }) => {
    await createRoom(page);
    const title = `Stack ${mark()}`;
    await addCard(page, "To do", title);
    await tile(page, title).click();
    await page.click(".card-panel-archive");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await waitForStoredChanges(page);

    await roomMenu(page, "archived");
    const row = page.locator(".archived-card", { hasText: title });
    await row.click();
    await expectOnTop(page.locator(".card-panel-close"), T); // the P2-FIX-05 stacking stays
    // Two steps: Archived with its backdrop, the card with its own; Archived is inert under it.
    await expect(page.locator(".drawer-backdrop")).toHaveCount(2);
    await expect(page.locator(".archived-panel")).toHaveAttribute("inert", "");
    await expect(page.locator("#app")).toHaveAttribute("inert", "");
    // Tab stays in the card, not in Archived under it.
    await expectTabStaysInside(page, ".card-panel", ".card-panel-close", 100);

    const at = await allRoomsPoint(page);
    await page.mouse.click(at.x, at.y);
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".archived-panel")).toBeVisible();
    await expect(page.locator(".archived-panel")).not.toHaveAttribute("inert", "");
    await expect(page.locator(".drawer-backdrop")).toHaveCount(1);
    // The focus is back in Archived, on the row that opened the card.
    await expect(row).toBeFocused({ timeout: T });

    await page.mouse.click(at.x, at.y);
    await expectClosed(page, ".archived-panel");
    await expect(page.locator(".room-menu-button")).toBeFocused({ timeout: T });
  });

  test("a dialog opens on top of a drawer, works, and gives the focus back to the drawer", async ({ page }) => {
    await createRoom(page);
    await waitForStoredChanges(page);
    await roomMenu(page, "people");
    await expect(page.locator(".members-close")).toBeFocused({ timeout: T });

    await page.click(".member-rename");
    const input = page.locator(".dialog .dialog-input");
    await expect(input).toBeFocused({ timeout: T });
    await expectOnTop(input, T);
    await expectOnTop(page.locator(".dialog-cancel"), T);
    // Tab inside the dialog is the dialog's own: it never falls into the drawer under it.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.closest(".dialog") !== null), `Tab press ${i + 1}`).toBe(true);
    }
    // Escape closes the dialog only.
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0, { timeout: T });
    await expect(page.locator(".members-panel")).toBeVisible();
    await expect(page.locator(".member-rename")).toBeFocused({ timeout: T });

    await page.keyboard.press("Escape");
    await expectClosed(page, ".members-panel");
  });

  test("unsaved text: a click outside treats a title being edited like Close does, and a description like Escape does", async ({ page }) => {
    await createRoom(page);
    const title = `Text ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    const at = await allRoomsPoint(page);

    // The title field saves when the focus leaves it (the Close button does the same).
    await tile(page, title).click();
    await page.click(".card-panel-edit-title");
    const renamed = `${title} renamed`;
    await page.fill(".card-panel-title-input", renamed);
    await page.mouse.click(at.x, at.y);
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(tile(page, renamed)).toBeVisible({ timeout: T });
    await waitForStoredChanges(page);

    // A description that was typed and not saved is not saved by the click either, as Escape and
    // Close do not save it. Since P2-FIX-31 it is not dropped: the card opens again with the text
    // in its editor, and Cancel drops it.
    await tile(page, renamed).click();
    await page.click(".card-panel-add-desc");
    await page.fill(".card-panel-desc-input", "not saved");
    await page.mouse.click(at.x, at.y);
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await waitForStoredChanges(page);
    await tile(page, renamed).click();
    await expect(page.locator(".card-panel-desc-input")).toHaveValue("not saved", { timeout: T });
    await expect(page.locator(".card-panel .md")).toHaveCount(0);
    await page.click(".card-panel-cancel");
    await expect(page.locator(".card-panel-add-desc")).toBeVisible({ timeout: T });
    await expect(page.locator(".card-panel .md")).toHaveCount(0);
  });

  test("a double click on a card leaves its panel open, and a drag over the dimmed page closes nothing", async ({ page }) => {
    await createRoom(page);
    const title = `Press ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    // The second click of the double click lands on the backdrop that the first one put under the
    // pointer. The panel must still be there.
    await tile(page, title).dblclick();
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
    expect(await page.locator(".card-panel").count()).toBe(1);
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });

    // People is open; the card shows blurred beside it. Pressing on it and dragging is no click.
    await roomMenu(page, "people");
    await expect(page.locator(".members-close")).toBeFocused({ timeout: T });
    const box = await tile(page, title).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    expect(await hitAt(page, box)).toBe("drawer-backdrop"); // the card itself cannot be pressed
    await page.mouse.move(box.x, box.y);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 20, { steps: 4 });
    await page.mouse.move(box.x + 300, box.y + 40, { steps: 6 });
    await page.mouse.up();
    expect(await page.locator(".members-panel").count()).toBe(1);
    expect(await page.locator(".drag-ghost").count()).toBe(0); // and no card drag started under it
    // The card did not move.
    await expect(page.locator("section.column", { has: page.locator(".column-title", { hasText: "To do" }) }).locator(".card-open", { hasText: title })).toHaveCount(1);

    // A press that starts inside the drawer and ends on the dimmed page (selecting text and
    // letting go outside) closes nothing either.
    const inside = await page.locator(".members-panel .hint").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + 10, y: r.y + r.height / 2 };
    });
    await page.mouse.move(inside.x, inside.y);
    await page.mouse.down();
    await page.mouse.move(box.x, box.y, { steps: 6 });
    await page.mouse.up();
    expect(await page.locator(".members-panel").count()).toBe(1);

    // A plain click at the same place closes it.
    await page.mouse.click(box.x, box.y);
    await expectClosed(page, ".members-panel");
  });

  // P2-FIX-38, P2-FIX-49: the backdrop dims, the drawer slides in, and neither blurs what is behind it.
  test("the backdrop dims, the drawer slides in, in light and dark, and reduce-motion turns both off", async ({ page }) => {
    await createRoom(page);
    await waitForStoredChanges(page);

    // style reads the backdrop's computed background, blur and animation, and the drawer's.
    const style = async (): Promise<{ alpha: number; blur: string; panelBlur: string; animation: string; panelAnimation: string; layer: string; panelLayer: string }> => {
      await roomMenu(page, "people");
      await expect(page.locator(".members-close")).toBeFocused({ timeout: T });
      const s = await page.evaluate(() => {
        const backdrop = getComputedStyle(document.querySelector(".drawer-backdrop") as Element);
        const panel = getComputedStyle(document.querySelector(".members-panel") as Element);
        // The colour is the --scrim ink mixed with transparent: its alpha is the strength of the dim.
        const alpha = /\/\s*([\d.]+)\s*\)|,\s*([\d.]+)\s*\)$/.exec(backdrop.backgroundColor);
        return {
          alpha: Number(alpha?.[1] ?? alpha?.[2] ?? "1"),
          blur: backdrop.backdropFilter,
          panelBlur: panel.backdropFilter,
          animation: backdrop.animationName,
          panelAnimation: panel.animationName,
          layer: backdrop.zIndex,
          panelLayer: panel.zIndex,
        };
      });
      await page.keyboard.press("Escape");
      await expect(page.locator(".members-panel")).toHaveCount(0, { timeout: T });
      return s;
    };

    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "no-preference" });
      const s = await style();
      expect(s.blur, scheme).toBe("none");
      expect(s.panelBlur, scheme).toBe("none");
      // A dim, not a cover: the board stays visible behind it.
      expect(s.alpha, scheme).toBeGreaterThan(0.2);
      expect(s.alpha, scheme).toBeLessThan(0.6);
      expect(s.animation, scheme).toBe("drawer-fade-in");
      expect(s.panelAnimation, scheme).toBe("drawer-in");
      expect(s.layer, scheme).toBe(s.panelLayer); // the backdrop shares the panel layer
    }

    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await style();
    expect(still.animation).toBe("none");
    expect(still.blur).toBe("none");
    expect(still.panelAnimation).toBe("none");
  });
});
