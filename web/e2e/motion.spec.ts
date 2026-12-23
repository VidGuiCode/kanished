// Motion (P2-FIX-49, D-031) with animations on; every other spec runs with "reduce motion"
// (playwright.config.ts). An animation lasts a quarter of a second, too short to catch from here, so
// the page records every element.animate() call and the checks read that list and the final state.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, createRoom } from "./helpers";

type Played = { cls: string; from: string; opacity: string; inert: boolean };

async function record(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { played: Played[] };
    w.played = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames, options) {
      const first = Array.isArray(frames) ? (frames[0] as Keyframe) : {};
      w.played.push({
        cls: this.className.toString(),
        from: String(first.transform ?? ""),
        opacity: String(first.opacity ?? ""),
        inert: this.hasAttribute("inert"),
      });
      return animate.call(this, frames, options);
    };
  });
}

const played = (page: Page): Promise<Played[]> => page.evaluate(() => (window as unknown as { played: Played[] }).played);
const forget = (page: Page): Promise<void> =>
  page.evaluate(() => {
    (window as unknown as { played: Played[] }).played = [];
  });

// settled waits until nothing on the page moves, and says what the animations left behind.
async function settled(page: Page): Promise<number> {
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length)).toBe(0);
  return page.locator(".is-leaving, .has-flight, .in-flight").count();
}

async function moveTo(page: Page, title: string, column: string): Promise<void> {
  await page.locator(".card-item", { hasText: title }).hover();
  await page.locator(".card-item", { hasText: title }).locator(".card-actions").click();
  await page.locator(".menu-item", { hasText: "Move to…" }).click();
  await page.locator(".dialog-select").first().selectOption({ label: column });
  await page.locator(".dialog-confirm").click();
  await expect(page.locator("section.column", { hasText: column }).locator(".card", { hasText: title })).toBeVisible();
}

test.describe("motion on (P2-FIX-49)", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" } });

  test("a card glides to its new column, the cards under it close the gap, and nothing is left over", async ({ page }) => {
    await record(page);
    await createRoom(page);
    await addCard(page, "To do", "First card");
    await addCard(page, "To do", "Second card");
    await settled(page);
    await forget(page);

    await moveTo(page, "First card", "Doing");
    const cards = (await played(page)).filter((p) => p.cls.includes("card-item"));
    // One comes from the column on the left, the other one from further down.
    expect(cards.some((p) => /^translate\(-\d/.test(p.from))).toBe(true);
    expect(cards.some((p) => /^translate\(0px, \d/.test(p.from))).toBe(true);
    expect(await settled(page)).toBe(0);
  });

  test("a drawer that closes is gone for the page at once; its copy on the way out is dead", async ({ page }) => {
    await record(page);
    await createRoom(page);
    await addCard(page, "To do", "A card");
    await page.locator(".card", { hasText: "A card" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await settled(page);
    await forget(page);

    await page.keyboard.press("Escape");
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await expect(page.locator(".card", { hasText: "A card" })).toBeFocused();
    const copies = (await played(page)).filter((p) => p.cls.includes("is-leaving"));
    expect(copies.map((p) => p.cls.split(" ")[0]).sort()).toEqual(["card-panel", "drawer-backdrop"]);
    expect(copies.every((p) => p.inert)).toBe(true);
    // The board under the copy takes a click right away.
    await page.locator(".card", { hasText: "A card" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    expect(await settled(page)).toBe(0);
  });
});

test("reduce motion: a move and a closed drawer play nothing", async ({ page }) => {
  await record(page);
  await createRoom(page);
  await addCard(page, "To do", "Still card");
  await moveTo(page, "Still card", "Doing");
  await page.locator(".card", { hasText: "Still card" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".card-panel")).toHaveCount(0);
  expect(await played(page)).toEqual([]);
});
