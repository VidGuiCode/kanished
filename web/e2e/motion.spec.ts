// Motion (P2-FIX-49, D-031) with animations on; every other spec runs with "reduce motion"
// (playwright.config.ts). An animation lasts a quarter of a second, too short to catch from here, so
// the page records every element.animate() call and the checks read that list and the final state.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, boxOf, card, createRoom, roomMenu, waitForStoredChanges } from "./helpers";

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

// settled waits until nothing on the page moves and the animations left nothing behind. The page hears of
// the end of an animation one frame later, and takes its copy away then.
async function settled(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length)).toBe(0);
  await expect(page.locator(".is-leaving, .has-flight, .in-flight")).toHaveCount(0);
}

async function moveTo(page: Page, title: string, column: string): Promise<void> {
  await page.locator(".card-item", { hasText: title }).hover();
  await page.locator(".card-item", { hasText: title }).locator(".card-actions").click();
  await page.locator(".menu-item", { hasText: "Move to…" }).click();
  await page.locator(".dialog-select").first().selectOption({ label: column });
  await page.locator(".dialog-confirm").click();
  await expect(page.locator("section.column", { hasText: column }).locator(".card", { hasText: title })).toBeVisible();
}

// slowEncryption lets every encryption end some frames late, as on a slow phone or a busy computer.
async function slowEncryption(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const real = SubtleCrypto.prototype.encrypt;
    SubtleCrypto.prototype.encrypt = async function (this: SubtleCrypto, ...args) {
      await new Promise((done) => setTimeout(done, 100));
      return real.apply(this, args);
    };
  });
}

test.describe("motion on (P2-FIX-49)", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" } });

  test("Undo in a column longer than the window: the card is back at its place and in sight (P3-FIX-13)", async ({ page }) => {
    await createRoom(page);
    await page.setViewportSize({ width: 1280, height: 480 });
    for (let n = 1; n <= 8; n++) await addCard(page, "To do", `Long ${n}`);
    await waitForStoredChanges(page);
    const list = page.locator("section.column", { hasText: "To do" }).locator(".cards");
    await list.evaluate((el) => (el.scrollTop = 0));
    const second = list.locator(".card-item").nth(1);
    await expect(second).toContainText("Long 2");
    await second.locator(".card-actions").click();
    await page.locator(".menu .menu-item", { hasText: "Archive" }).click();
    await expect(second).toContainText("Long 3");
    await page.locator(".toast-action").click();
    await expect(second).toContainText("Long 2");
    await expect(second.locator(".card-open")).toBeFocused();
    await waitForStoredChanges(page);
    await settled(page);
    await expect(second).toContainText("Long 2");
    await expect(second).toBeInViewport({ ratio: 1 });
    // The list is longer than the window: its last card is out of sight.
    await expect(list.locator(".card-item").last()).not.toBeInViewport();
  });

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
    await settled(page);
  });

  test("a card that is dropped above another one does not move it: the gap is there already (P3-FIX-13)", async ({ page }) => {
    await slowEncryption(page);
    await createRoom(page);
    await addCard(page, "To do", "Above");
    await addCard(page, "To do", "Below");
    await addCard(page, "Doing", "Mover");
    await page.keyboard.press("Escape");
    await waitForStoredChanges(page);
    await settled(page);
    const from = await boxOf(card(page, "Mover"));
    const below = await boxOf(card(page, "Below"));
    await page.mouse.move(from.x + 40, from.y + 20);
    await page.mouse.down();
    await page.mouse.move(below.x + 40, below.y + 2, { steps: 8 });
    await expect.poll(async () => (await boxOf(card(page, "Below"))).y).toBeGreaterThan(below.y + 20);
    // Every frame from before the drop until all is still.
    await page.evaluate(() => {
      const tops: number[] = [];
      Object.assign(window, { tops });
      const frame = (): void => {
        const el = Array.from(document.querySelectorAll("button.card-open")).find((b) => b.textContent?.includes("Below"));
        if (el !== undefined) tops.push(el.getBoundingClientRect().top);
        requestAnimationFrame(frame);
      };
      frame();
    });
    await page.mouse.up();
    await expect(page.locator("section.column").first().locator(".card-title")).toHaveText(["Above", "Mover", "Below"]);
    await waitForStoredChanges(page);
    await settled(page);
    const tops = await page.evaluate(() => (window as unknown as { tops: number[] }).tops);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(2);
  });

  test("a card that is dropped with the keyboard stays at its new place while its move is encrypted (P5-FIX-06)", async ({ page }) => {
    await slowEncryption(page);
    await createRoom(page);
    await addCard(page, "To do", "Mover");
    await page.keyboard.press("Escape");
    await card(page, "Mover").focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("section.column").nth(1).locator(".card-title")).toHaveText("Mover");
    // Every frame: the columns that show the card.
    await page.evaluate(() => {
      const seen = new Set<string>();
      Object.assign(window, { seen });
      const frame = (): void => {
        for (const el of document.querySelectorAll(".card-title")) seen.add(el.closest("section.column")?.querySelector(".column-title")?.textContent ?? "");
        requestAnimationFrame(frame);
      };
      frame();
    });
    await page.keyboard.press("Space");
    await waitForStoredChanges(page);
    await settled(page);
    expect(await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen])).toEqual(["Doing"]);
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
    await settled(page);
  });
});

test.describe("motion on, two keys at once (P2-FIX-50)", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" } });

  test("a second Escape closes the panel under a card that is still on its way out", async ({ page }) => {
    // The way out is held at its start, so the second key comes in the middle of it on every machine.
    await page.addInitScript(() => {
      const held: Animation[] = [];
      Object.assign(window, { letGo: () => held.splice(0).forEach((a) => a.finish()) });
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (this: Element, frames, options) {
        const animation = animate.call(this, frames, options);
        if (this.matches(".is-leaving:not(.toast)")) { // the message goes by its own clock
          animation.pause();
          held.push(animation);
        }
        return animation;
      };
    });
    const letGo = (): Promise<void> => page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
    await createRoom(page);
    await addCard(page, "To do", "Old card");
    await page.locator(".card", { hasText: "Old card" }).click();
    await page.locator(".card-panel-archive").click();
    await roomMenu(page, "archived");
    await page.locator(".archived-card").first().click();
    await expect(page.locator(".card-panel:not(.is-leaving)")).toBeVisible();
    await letGo(); // what left before the card opened
    await settled(page);
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel.is-leaving")).toHaveCount(1);
    await expect(page.locator(".archived-panel:not(.is-leaving)")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.locator(".archived-panel:not(.is-leaving)")).toHaveCount(0);
    await expect(page.locator(".card-panel.is-leaving")).toHaveCount(1); // still on its way
    await letGo();
    await settled(page);
  });
});

test.describe("motion on, on a phone (P2-FIX-50)", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" }, viewport: { width: 412, height: 830 }, hasTouch: true, isMobile: true });

  test("the actions belong to the tab that was tapped, also while the board slides past another column", async ({ page }) => {
    await createRoom(page);
    await page.locator(".column-tab").nth(2).tap();
    await page.waitForTimeout(140);
    await page.locator(".column-tabs-menu").tap();
    await expect(page.locator(".menu-head-name")).toHaveText("Done");
    await page.waitForTimeout(800); // the board has arrived
    await expect(page.locator(".column-tab[aria-current]")).toContainText("Done");
    await page.locator(".menu-scrim").tap({ position: { x: 20, y: 20 } });

    // A finger that swipes back is followed again.
    await page.locator("main.board").evaluate((el) => {
      el.dispatchEvent(new PointerEvent("pointerdown"));
      el.scrollTo({ left: 0, behavior: "smooth" });
    });
    await expect(page.locator(".column-tab[aria-current]")).toContainText("To do");
  });

  test("a change that arrives while the board slides does not stop it between two columns", async ({ page }) => {
    // The answer to a save comes late, so it builds the board again in the middle of the slide.
    await createRoom(page);
    let late = 0;
    await page.route("**/events", async (route) => {
      if (route.request().method() === "POST") await new Promise((done) => setTimeout(done, late));
      await route.continue();
    });
    await page.locator("section.column").first().locator(".add-card").tap();
    // With the longer waits the column is in view already, and the board still moves (P5-FIX-06).
    for (const ms of [220, 220, 320, 400, 470]) {
      late = ms;
      await page.locator(".add-card-input").fill(`Late by ${ms}`);
      await page.locator(".add-card-submit").tap();
      await page.waitForTimeout(60);
      await page.locator(".column-tab").nth(2).tap();
      await page.waitForTimeout(1400);
      const place = await page.locator("main.board").evaluate((el) => {
        const column = el.querySelectorAll("section.column")[2];
        return Math.round((column?.getBoundingClientRect().left ?? 0) - el.getBoundingClientRect().left);
      });
      expect(Math.abs(place), `${ms} ms`).toBeLessThanOrEqual(1);
      await expect(page.locator(".column-tab[aria-current]")).toContainText("Done");
      await page.locator(".column-tab").first().tap();
      await page.waitForTimeout(900);
    }
  });

  test("Undo right after a tap on another column shows the card that came back (P5-FIX-06)", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", "Comes back");
    const board = page.locator("main.board");
    await page.locator(".card-actions").tap();
    await page.locator(".menu .menu-item", { hasText: "Archive" }).tap();
    const undo = page.locator(".toast").getByRole("button", { name: "Undo" });
    await expect(undo).toBeVisible();
    await expect(page.locator(".menu")).toHaveCount(0);
    await waitForStoredChanges(page);
    // In one go: the press comes when the board has just come to rest, well within the time a slide can take.
    await board.evaluate((el) => {
      el.addEventListener("scrollend", () => setTimeout(() => [...document.querySelectorAll<HTMLElement>(".toast button")].find((b) => b.textContent === "Undo")?.click(), 50), { once: true });
      document.querySelectorAll<HTMLElement>(".column-tab")[2]!.click();
    });
    await expect(page.locator(".card-open", { hasText: "Comes back" })).toBeFocused();
    await page.waitForTimeout(1300); // longer than the board could be taken away
    await expect(page.locator(".card-open", { hasText: "Comes back" })).toBeInViewport({ ratio: 0.9 });
    await expect(page.locator(".column-tab[aria-current]")).toContainText("To do");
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
  await waitForStoredChanges(page);
  expect(await played(page)).toEqual([]);
});
