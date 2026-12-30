// phone.spec.ts (P2-03, phone project only): at 360 px the start page with the device list and the
// freshly created board fit without horizontal page scroll, the board scrolls horizontally, and
// the card panel covers the viewport. The last block checks the dark theme at this size (P2-19a).
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { newId } from "../src/crypto/secrets";
import {
  addCard,
  back,
  backOverLayers,
  baseUrl,
  boxOf,
  connectAiApp,
  createRoom,
  expectOneSidePanelPerPair,
  expectOnTop,
  labelMenu,
  largeText,
  mark,
  movedByFocus,
  onLayer,
  openAndJoin,
  openBoard,
  openRoomMenu,
  openWay,
  openViewer,
  posterOf,
  ringOutside,
  roomMenu,
  roomMenuLabels,
  waitForStoredChanges,
  withConnectorNote,
} from "./helpers";

// styleOf reads a computed style property of the first element that matches the selector.
async function styleOf(page: Page, selector: string, property: string): Promise<string> {
  const value = await page.evaluate(
    ([sel, prop]) => {
      const el = document.querySelector(sel);
      return el === null ? null : getComputedStyle(el).getPropertyValue(prop);
    },
    [selector, property] as [string, string],
  );
  if (value === null) throw new Error(`no ${selector} on the page`);
  return value;
}

// tokenColour resolves a theme token to the colour the browser computes, so the hex values in
// theme.css can be compared with the rgb() a computed style reports.
async function tokenColour(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    document.body.append(probe);
    const root = getComputedStyle(document.documentElement);
    probe.style.color = root.getPropertyValue(name).trim();
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }, token);
}

test.describe("phone layout", () => {
  test("start page and board fit, board scrolls horizontally, card panel covers the viewport", async ({ page }) => {
    await createRoom(page);
    // The board opened at once (no key card) and fits in 360 px (no horizontal page scroll).
    await expect(page.locator("main.board")).toBeVisible();
    const pageScroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(pageScroll).toBeLessThanOrEqual(360);

    // The start page lists the room and fits too.
    await page.goto(`${baseUrl()}/`);
    await expect(page.locator(".device-rooms-item")).toBeVisible();
    const startScroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(startScroll).toBeLessThanOrEqual(360);
    await page.locator(".device-rooms-open").click();
    await expect(page.locator("main.board")).toBeVisible();

    // The board itself is wider than the viewport and scrolls horizontally (overflow-x on .board).
    const boardScroll = await page.evaluate(() => {
      const b = document.querySelector("main.board");
      return b === null ? 0 : b.scrollWidth;
    });
    expect(boardScroll).toBeGreaterThan(360);

    // Add a card and open its panel: the panel covers the viewport, then closes.
    await addCard(page, "To do", `Phone card ${mark()}`);
    const col = page.locator("section.column").first();
    const card = col.locator(".card", { hasText: mark() }).first();
    await expect(card).toBeVisible();
    await card.click();
    const panel = page.locator(".card-panel");
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await panel.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(340);
    await page.click(".card-panel-close");
    await expect(panel).toHaveCount(0);
  });

  test("header, owner-key reminder and the Share dialog fit at 360 px without horizontal scroll", async ({ page }) => {
    await createRoom(page);
    await expect(page.locator(".board-header")).toBeVisible();
    await expect(page.getByRole("button", { name: "Rooms", exact: true })).toBeVisible();
    // The reminder takes no room in the header on a phone (P2-FIX-39): the bar has no "Key not
    // saved" chip here, the ember dot on the menu button stands for it, the button's name says it
    // in words, and the first card is that much higher.
    await expect(page.locator(".key-chip")).toBeHidden();
    const menuButton = page.locator(".header-menu-button");
    await expect(menuButton).toBeVisible();
    await expect(menuButton.locator(".header-menu-dot")).toBeVisible();
    await expect(menuButton).toHaveAttribute("aria-label", "Menu. Owner key not saved.");
    // P2-FIX-17 regression: the desktop's Room button is hidden in computed styles too.
    await expect(page.locator(".room-menu-button")).toBeHidden();
    expect(await styleOf(page, ".room-menu-button", "display")).toBe("none");

    let scroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scroll).toBeLessThanOrEqual(360);

    // The menu's "Save owner key" says "Not saved", with "Not now" beside it on the same line,
    // inside the screen (OQ-34).
    const sheet = await openRoomMenu(page);
    const save = sheet.locator(".menu-owner-key");
    await expect(save.locator(".menu-label")).toHaveText("Save owner key");
    await expect(save.locator(".menu-meta")).toHaveText("Not saved");
    const later = sheet.locator(".menu-owner-key-dismiss");
    await expect(later).toHaveText("Not now");
    const saveBox = await boxOf(save);
    const laterBox = await boxOf(later);
    expect(Math.abs(saveBox.y + saveBox.height / 2 - (laterBox.y + laterBox.height / 2))).toBeLessThan(2);
    expect(laterBox.x).toBeGreaterThanOrEqual(saveBox.x + saveBox.width - 1);
    expect(laterBox.x + laterBox.width).toBeLessThanOrEqual(360.5);
    expect(laterBox.height).toBeGreaterThanOrEqual(44);
    expect(laterBox.width).toBeGreaterThanOrEqual(44);
    scroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scroll).toBeLessThanOrEqual(360);

    // "Not now" hides the reminder on this device for good: the dot is gone and stays gone after a
    // reload, and the menu still says "Not saved", without "Not now".
    await later.click();
    await expect(sheet).toHaveCount(0);
    await expect(menuButton.locator(".header-menu-dot")).toBeHidden();
    await expect(menuButton).toHaveAttribute("aria-label", "Menu");
    // The page shows it first and stores it a moment later.
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]")[0]?.ownerKeyReminderOff)).toBe(true);
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(menuButton.locator(".header-menu-dot")).toBeHidden();
    const again = await openRoomMenu(page);
    await expect(again.locator(".menu-owner-key .menu-meta")).toHaveText("Not saved");
    await expect(again.locator(".menu-owner-key-dismiss")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(again).toHaveCount(0);

    await page.click(".share-button");
    await expect(page.locator(".dialog")).toBeVisible();
    await expect(page.locator(".share-row")).toHaveCount(2);
    scroll = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scroll).toBeLessThanOrEqual(360);
  });

  test("layers at 360 px: the delete confirm and a card from Archived are on top (P2-FIX-05)", async ({ page }) => {
    await createRoom(page);
    const title = `Phone layer ${mark()}`;
    await addCard(page, "To do", title);

    // Deleting the card from its panel: the confirm must sit above the panel and be clickable.
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click(".card-panel-delete");
    const confirm = page.locator(".dialog-confirm");
    await expect(confirm).toBeVisible();
    await expectOnTop(confirm);
    await page.click(".dialog-cancel");
    await expect(page.locator(".card-panel")).toBeVisible();

    // Archive it, then open it again from Archived via the phone Menu: the card panel is above that panel.
    await page.click(".card-panel-archive");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await roomMenu(page, "archived");
    await page.locator(".archived-card", { hasText: title }).click();
    const close = page.locator(".card-panel-close");
    await expect(close).toBeVisible();
    await expectOnTop(close);
  });
});

test.describe("dark theme", () => {
  test.use({ colorScheme: "dark" });

  test("the board is dark and a default button reads the dark accent text (P2-19a)", async ({ page }) => {
    await createRoom(page);

    // The theme follows the system setting: the same token gives another colour under the light
    // scheme, so the dark block is what this page uses.
    const darkBg = await tokenColour(page, "--bg");
    await page.emulateMedia({ colorScheme: "light" });
    const lightBg = await tokenColour(page, "--bg");
    await page.emulateMedia({ colorScheme: "dark" });
    expect(darkBg).not.toBe(lightBg);

    // No light-only element: the page background is the dark --bg.
    expect(await styleOf(page, "body", "background-color")).toBe(darkBg);

    // A default button (the base button rule; .add-card-submit adds no colour of its own) uses
    // --accent-fg on --accent, which is the pair that failed at 2.57:1 before P2-19a.
    await addCard(page, "To do", `Dark card ${mark()}`);
    expect(await styleOf(page, ".add-card-submit", "color")).toBe(
      await tokenColour(page, "--accent-fg"),
    );
  });
});

test.describe("phone touch layout (P2-19b)", () => {
  test("one column at a time with a column switcher, a full-screen card sheet and 44 px targets", async ({ page }) => {
    await createRoom(page);
    const title = `Phone tabs ${mark()}`;
    await addCard(page, "To do", title);
    await addCard(page, "To do", `Phone tabs two ${mark()}`);

    // No horizontal page scroll: the board scrolls inside itself, one column at a time.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

    // The bar and its row of column tabs are all that stands above the cards (P2-FIX-39): the
    // first card starts above 130 px.
    const firstCard = await boxOf(page.locator(".card").first());
    expect(firstCard.y).toBeGreaterThan(0);
    expect(firstCard.y).toBeLessThan(130);

    // The column switcher: one tab per column, its count, the first one in view.
    const tabs = page.locator(".column-tabs .column-tab");
    await expect(tabs).toHaveCount(3);
    await expect(tabs.first()).toHaveText("To do (2)");
    await expect(tabs.first()).toHaveAttribute("aria-current", "true");

    // Tapping "Done" brings that column fully into view (one column per screen) and the tab follows.
    const doneTab = page.locator(".column-tab", { hasText: "Done" });
    await doneTab.click();
    const done = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Done" }) });
    await expect
      .poll(async () => {
        const box = await done.boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= 360.5;
      })
      .toBe(true);
    await expect(doneTab).toHaveAttribute("aria-current", "true");

    // A card opens as a full-screen sheet whose own top bar holds the close button; the page behind
    // it does not scroll.
    await page.locator(".card", { hasText: title }).first().click();
    const panel = page.locator(".card-panel");
    await expect(panel).toBeVisible();
    await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(360);
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe("hidden");
    await expect(page.locator(".card-panel .card-panel-top .card-panel-close")).toBeVisible();
    await page.click(".card-panel-close");
    await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => document.body.classList.contains("sheet-open"))).toBe(false);

    // Every visible control is at least 44 × 44 px (PRD §7, P2-19b): buttons, menu items, column
    // tabs, and the label / assignee / checklist checkbox rows (P2-REVIEW — the rule used to name
    // `.swatch` while the radios are `.label-swatch`, and this check measured buttons only).
    const measure = async (): Promise<string[]> =>
      page.evaluate(() => {
        const sel =
          "button, .menu-item, .column-tab, label.label-swatch, label.label-option, label.assignee-option, .checklist-item label";
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.width < 44 || r.height < 44) out.push(`${el.className}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        return out;
      });
    expect(await measure()).toEqual([]);

    // The header's Menu holds the actions in order instead of a row of buttons (P2-FIX-39: the
    // Room menu's items, then Filters and Sort, then what only the owner has; Share is a
    // button of the bar). Its rows and "Not now" are touch targets too.
    const sheet = await openRoomMenu(page);
    expect(await sheet.locator(".menu-item .menu-label").allTextContents()).toEqual([
      "People",
      "Labels",
      "Archived",
      "Activity",
      "AI connections",
      "Filters",
      "Sort",
      "Rename room",
      "Save owner key",
      "Keep this room…",
      "Export…",
      "Move to a fresh room…",
      "Burn room…",
    ]);
    await expect(sheet).toHaveAttribute("aria-label", "Room");
    expect(await measure()).toEqual([]);

    // The Labels panel holds the colour radios — the smallest controls in the app at 1.4 rem wide
    // before P2-REVIEW. Creating a label here also gives the card panel a row to measure.
    await sheet.locator(".menu-labels").click();
    await expect(page.locator(".labels-panel")).toBeVisible();
    const touchLabel = `Touch ${mark()}`;
    await page.fill(".labels-panel .label-name-input", touchLabel);
    await page.click(".labels-panel .label-create");
    await expect(page.locator(".labels-panel .label-chip", { hasText: touchLabel })).toBeVisible();
    await waitForStoredChanges(page);
    expect(await measure()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator(".labels-panel")).toHaveCount(0);

    // The card panel's label rows are checkbox label rows too.
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click('[data-focus-key="labels:toggle"]');
    await expect(page.locator(".label-option").first()).toBeVisible();
    await waitForStoredChanges(page);
    expect(await measure()).toEqual([]);
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);
  });

  test("the card sheet and the Labels panel cover the column tabs bar (P2-FIX-18)", async ({ page }) => {
    await createRoom(page);
    const title = `Tabs under ${mark()}`;
    await addCard(page, "To do", title);

    // The centre of the tabs bar, measured while nothing covers it: polled until a tap there
    // reaches the bar, so the board still re-rendering after the add cannot fail it (P2-FIX-26).
    let centre = { x: 0, y: 0 };
    await expect
      .poll(async () => {
        const bar = await boxOf(page.locator(".column-tabs"));
        centre = { x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 };
        return page.evaluate((p) => document.elementFromPoint(p.x, p.y)?.closest(".column-tabs") !== null, centre);
      })
      .toBe(true);

    // hitAt names what a tap at the tabs bar's centre reaches: inside the open layer, or a tab.
    const hitAt = (layer: string): Promise<{ inLayer: boolean; onTab: boolean }> =>
      page.evaluate(
        ([p, sel]) => {
          const hit = document.elementFromPoint(p.x, p.y);
          return { inLayer: hit?.closest(sel) != null, onTab: hit?.closest(".column-tab") != null };
        },
        [centre, layer] as [{ x: number; y: number }, string],
      );

    // The full-screen card sheet covers the tabs bar.
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await expect.poll(() => hitAt(".card-panel")).toEqual({ inLayer: true, onTab: false });
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    // The Labels side panel, opened from the phone Menu, covers it too.
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    await expect.poll(() => hitAt(".labels-panel")).toEqual({ inLayer: true, onTab: false });
  });

  test("2-line card title and badges never clip or overlap the 44 px card actions button (P2-FIX-17)", async ({ page }) => {
    await createRoom(page);
    const longTitle = `Audit SSE reconnect backoff on mobile Safari and flaky Wi-Fi networks ${mark()}`;
    await addCard(page, "To do", longTitle);

    // Populate priority, due date and a checklist item so badges sit below the 2-line title.
    await page.locator(".card", { hasText: mark() }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.selectOption(".priority-select", "high");
    await page.fill('input[aria-label="Due date"]', "2026-12-01");
    await page.fill(".checklist-add-input", "Verify reconnect");
    await page.click(".checklist-add-button");
    await expect(page.locator(".checklist-item")).toHaveCount(1);
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    const cardItem = page.locator("li.card-item", { hasText: mark() }).first();
    await expect(cardItem.locator(".card-title")).toBeVisible();
    await expect(cardItem.locator(".card-priority")).toBeVisible();
    await expect(cardItem.locator(".card-due")).toBeVisible();
    await expect(cardItem.locator(".card-checklist-badge")).toBeVisible();

    // Polled: the tile is rebuilt on every change the server confirms, and on a busy machine a
    // single read can come before the last rebuild (P2-FIX-26).
    const geometry = (): Promise<{ ok: boolean; reason: string }> =>
      cardItem.evaluate((li) => {
        const card = li.querySelector<HTMLElement>(".card");
        const title = li.querySelector<HTMLElement>(".card-title");
        const meta = li.querySelector<HTMLElement>(".card-meta");
        const actions = li.querySelector<HTMLElement>(".card-actions");
        if (!card || !title || !meta || !actions) return { ok: false, reason: "missing node" };
        const c = card.getBoundingClientRect();
        const t = title.getBoundingClientRect();
        const m = meta.getBoundingClientRect();
        const a = actions.getBoundingClientRect();
        const overlaps = (r1: DOMRect, r2: DOMRect): boolean =>
          r1.left < r2.right - 0.5 && r1.right > r2.left + 0.5 && r1.top < r2.bottom - 0.5 && r1.bottom > r2.top + 0.5;
        if (card.scrollHeight > card.clientHeight + 2) {
          return { ok: false, reason: `card clipped vertically: ${card.scrollHeight} > ${card.clientHeight}` };
        }
        if (m.bottom > c.bottom + 1) {
          return { ok: false, reason: `meta below card: ${m.bottom} > ${c.bottom}` };
        }
        if (overlaps(t, a)) {
          return { ok: false, reason: `title overlaps actions: title.right=${t.right}, actions.left=${a.left}` };
        }
        if (overlaps(m, a)) {
          return { ok: false, reason: `meta overlaps actions: meta.right=${m.right}, actions.left=${a.left}` };
        }
        if (a.width < 44 || a.height < 44) {
          return { ok: false, reason: `actions smaller than 44px: ${a.width}x${a.height}` };
        }
        return { ok: true, reason: "" };
      });
    await expect.poll(geometry).toEqual({ ok: true, reason: "" });
  });
});

// A finger. In Chromium it goes through the DevTools protocol (P2-FIX-19) and the browser's real touch pipeline, so
// the page sees touch events and pointer events with pointerType "touch", the 300 ms long press and the non-passive
// touchmove listener included. WebKit has no such way: the page gets the pointer events that it would send. They
// scroll nothing, so there these tests say nothing about a scroll that comes in the way.
type Point = { x: number; y: number };
type Touch = "pointerdown" | "pointermove" | "pointerup";
type Finger = (type: Touch, p: Point) => Promise<void>;

async function finger(page: Page): Promise<Finger> {
  if (page.context().browser()?.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    const names = { pointerdown: "touchStart", pointermove: "touchMove", pointerup: "touchEnd" } as const;
    return async (type, p) => {
      await cdp.send("Input.dispatchTouchEvent", {
        type: names[type],
        touchPoints: type === "pointerup" ? [] : [{ x: Math.round(p.x), y: Math.round(p.y), id: 1 }],
      });
    };
  }
  return (type, p) =>
    page.evaluate(([name, { x, y }]) => {
      const w = window as unknown as { touched?: Element | null };
      if (name === "pointerdown" || !w.touched?.isConnected) w.touched = document.elementFromPoint(x, y);
      w.touched?.dispatchEvent(new PointerEvent(name, {
        bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y,
        pointerId: 7, pointerType: "touch", isPrimary: true, button: name === "pointermove" ? -1 : 0, buttons: name === "pointerup" ? 0 : 1,
      }));
    }, [type, p] as const);
}

// longPressTo presses the centre of `from` for 500 ms (the drag starts after 300 ms), then moves the
// finger to `to` in small steps, like a finger does. The finger stays down.
async function longPressTo(page: Page, touch: Finger, from: Locator, to: Point): Promise<void> {
  const box = await boxOf(from);
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch("pointerdown", start);
  await page.waitForTimeout(500);
  await expect(from).toHaveClass(/dragging/);
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await touch("pointermove", {
      x: start.x + ((to.x - start.x) * i) / steps,
      y: start.y + ((to.y - start.y) * i) / steps,
    });
    await page.waitForTimeout(16);
  }
}

// columnTitleAt names the column under a point of the viewport ("" for none).
function columnTitleAt(page: Page, p: Point): Promise<string> {
  return page.evaluate(
    (q) => document.elementFromPoint(q.x, q.y)?.closest("section.column")?.querySelector(".column-title")?.textContent ?? "",
    p,
  );
}

test.describe("phone long-press drag (P2-FIX-19)", () => {
  test("a card reaches Doing by holding it at the screen edge and by dropping it on the Doing tab", async ({ page }) => {
    await createRoom(page);
    const edge = `Edge drag ${mark()}`;
    const viaTab = `Tab drag ${mark()}`;
    await addCard(page, "To do", edge);
    await addCard(page, "To do", viaTab);
    await waitForStoredChanges(page);
    const board = page.locator("main.board");
    const column = (title: string): Locator =>
      page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) });
    const snapType = (): Promise<string> => board.evaluate((b) => getComputedStyle(b).scrollSnapType);
    expect(await snapType()).toContain("mandatory");
    const touch = await finger(page);

    // 1. Hold the card near the right edge without moving: the board scrolls (snapping is off while
    //    the drag runs) one column to Doing and waits there; the card drops into Doing.
    const edgeCard = column("To do").locator(".card", { hasText: edge });
    const cardBox = await boxOf(edgeCard);
    const hold = { x: 340, y: cardBox.y + cardBox.height / 2 }; // inside the board's right 40 px
    await longPressTo(page, touch, edgeCard, hold);
    expect(await snapType()).toBe("none");
    await expect.poll(() => columnTitleAt(page, hold), { timeout: 5000 }).toBe("Doing");
    expect(await board.evaluate((b) => b.scrollLeft)).toBeGreaterThan(0);
    await touch("pointerup", hold);
    await expect(column("Doing").locator(".card", { hasText: edge })).toHaveCount(1);
    await expect(column("To do").locator(".card", { hasText: edge })).toHaveCount(0);
    await waitForStoredChanges(page);
    expect(await snapType()).toContain("mandatory"); // snapping is back after the drop
    // The screen shows Doing, the column that took the card, and its tab is the current one.
    await expect
      .poll(async () => {
        const box = await column("Doing").boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= 360.5;
      })
      .toBe(true);
    await expect(page.locator(".column-tab", { hasText: "Doing" })).toHaveAttribute("aria-current", "true");
    await waitForStoredChanges(page);

    // 2. Back on To do, drag the other card onto the "Doing" tab: it goes to the end of Doing.
    await page.locator(".column-tab", { hasText: "To do" }).click();
    await expect.poll(() => board.evaluate((b) => b.scrollLeft)).toBe(0);
    const tabCard = column("To do").locator(".card", { hasText: viaTab });
    const doingTab = page.locator(".column-tab", { hasText: "Doing" });
    const tabBox = await boxOf(doingTab);
    const onTab = { x: tabBox.x + tabBox.width / 2, y: tabBox.y + tabBox.height / 2 };
    await longPressTo(page, touch, tabCard, onTab);
    await expect(doingTab).toHaveClass(/drop-target/);
    // The card lies over the tabs: their names are to be seen through it, and only there (P3-FIX-13).
    const seeThrough = (): Promise<number> => page.locator(".drag-ghost").evaluate((el) => Number(getComputedStyle(el).opacity));
    expect(await seeThrough()).toBeLessThan(0.5);
    await touch("pointermove", { x: onTab.x, y: onTab.y + 200 });
    await expect(doingTab).not.toHaveClass(/drop-target/);
    expect(await seeThrough()).toBeGreaterThan(0.9);
    await touch("pointermove", onTab);
    await expect(doingTab).toHaveClass(/drop-target/);
    await touch("pointerup", onTab);
    await expect(column("Doing").locator(".card", { hasText: viaTab })).toHaveCount(1);
    await expect(page.locator(".card-panel")).toHaveCount(0); // the drop opened no card sheet

    // After a reload both cards are in Doing, the tab-dropped one last.
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(column("Doing").locator(".card .card-title")).toHaveText([edge, viaTab]);
    await expect(column("To do").locator(".card")).toHaveCount(0);

    // The next tap on a card still opens it: the drops left no swallowed click behind.
    await column("Doing").locator(".card", { hasText: edge }).tap();
    await expect(page.locator(".card-panel")).toBeVisible();
  });

  test("a press on a card becomes a drag, also when somebody else changes the board in that moment (P3-FIX-13)", async ({ page, browser }) => {
    // What the server sends waits until the finger is down.
    await page.addInitScript(() => {
      const w = window as unknown as { gate?: Promise<void> };
      const real = window.fetch;
      window.fetch = async (...args) => {
        const res = await real(...args);
        const url = args[0] instanceof Request ? args[0].url : String(args[0]);
        if (!url.includes("/stream") || res.body === null) return res;
        const body = res.body.pipeThrough(new TransformStream({
          transform: async (chunk, out) => {
            await w.gate;
            out.enqueue(chunk);
          },
        }));
        return new Response(body, { status: res.status, headers: res.headers });
      };
    });
    const { owner } = await createRoom(page);
    await addCard(page, "To do", "Mover");
    await waitForStoredChanges(page);
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, owner, `Bo ${mark()}`);
    await waitForStoredChanges(second);
    await expect(page.locator(".people-stack-button")).toContainText(/2 members/); // hidden on a phone
    await page.evaluate(() => {
      const w = window as unknown as { gate?: Promise<void>; open?: () => void };
      w.gate = new Promise((resolve) => (w.open = resolve));
    });
    await addCard(second, "To do", "Hers");
    await roomMenu(second, "rename");
    await second.fill("#rename-input", "Second");
    await second.click(".dialog-confirm");
    await waitForStoredChanges(second);

    const touch = await finger(page);
    const mover = page.locator("section.column .card", { hasText: "Mover" });
    const box = await boxOf(mover);
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await touch("pointerdown", at);
    await page.evaluate(() => (window as unknown as { open: () => void }).open());
    await expect(page.locator(".board-name")).toContainText("Second"); // the header does not wait
    await expect(mover).toHaveClass(/dragging/);
    await expect(page.locator(".card", { hasText: "Hers" })).toHaveCount(0);
    await touch("pointerup", at);
    await expect(page.locator(".card", { hasText: "Hers" })).toHaveCount(1);
    await other.close();
  });

  // Nothing is drawn from the press on (the test above), so Bo can join in any moment.
  test("a card dropped on the tab of a column that someone deleted meanwhile stays, and the page says why (P2-FIX-58)", async ({ page, browser }) => {
    const { owner } = await createRoom(page);
    await addCard(page, "To do", "Mover");
    await waitForStoredChanges(page);
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, owner, `Bo ${mark()}`);
    const tab = await boxOf(page.locator(".column-tab", { hasText: "Doing" }));
    const onTab = { x: tab.x + tab.width / 2, y: tab.y + tab.height / 2 };
    const touch = await finger(page);
    await longPressTo(page, touch, page.locator("section.column .card", { hasText: "Mover" }), onTab);
    await second.locator("section.column").nth(1).locator(".column-menu").click();
    await second.locator(".menu-item", { hasText: "Delete" }).click();
    await expect(second.locator("section.column")).toHaveCount(2);
    // The header is not held back by the drag: the new name of the room tells that the change is there.
    await roomMenu(second, "rename");
    await second.fill("#rename-input", "Second");
    await second.click(".dialog-confirm");
    await expect(page.locator(".board-name")).toContainText("Second");
    await touch("pointerup", onTab);
    await expect(page.locator(".toast")).toContainText("That column was deleted.");
    await expect(page.locator("section.column").first().locator(".card", { hasText: "Mover" })).toHaveCount(1);
    await other.close();
  });

  test("“Move to…” says where the card went, and “Show” goes to that column (P2-FIX-52)", async ({ page }) => {
    await createRoom(page);
    const title = `Moved ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card-actions").tap();
    await page.getByRole("menuitem", { name: "Move to…" }).tap();
    await page.locator(".dialog-select").first().selectOption({ label: "Doing" });
    await expect(page.locator(".dialog-select").nth(1).locator("option")).toHaveText(["Top"]);
    await page.locator(".dialog-confirm").tap();
    const toast = page.locator(".toast");
    await expect(toast.locator(".toast-text")).toHaveText("Moved to Doing");
    await waitForStoredChanges(page);
    expect((await boxOf(toast.locator(".toast-action"))).height).toBeGreaterThanOrEqual(44);
    await toast.locator(".toast-action").tap();
    await expect(page.locator(".column-tab", { hasText: "Doing" })).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".card-open", { hasText: title })).toBeInViewport();
    await expect(page.locator(".card-open", { hasText: title })).toBeFocused();
  });

  test("a message in an open card is not under the card's footer and does not cover it (P2-FIX-52)", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Footer ${mark()}`);
    await page.locator(".card-open").tap();
    const footer = page.locator(".card-panel-footer");
    // The add field stands right above the footer: its error must not go under it.
    const input = page.locator(".checklist-add-input");
    await input.fill("x".repeat(501));
    await page.locator(".card-panel").evaluate((panel) => {
      const row = panel.querySelector(".checklist-add-row")!.getBoundingClientRect();
      panel.scrollTop += row.bottom - panel.querySelector(".card-panel-footer")!.getBoundingClientRect().top;
    });
    await page.locator(".checklist-add-button").tap();
    const error = page.locator(".checklist-add-row + .field-error");
    await expect(error).toHaveText("Use at most 500 characters.");
    const line = await boxOf(error);
    expect(line.y + line.height).toBeLessThanOrEqual((await boxOf(footer)).y + 1);

    await page.locator(".card-panel-move").tap();
    await page.locator(".dialog-select").first().selectOption({ label: "Doing" });
    await page.locator(".dialog-confirm").tap();
    await expect(page.locator(".toast-text")).toHaveText("Moved to Doing");
    await waitForStoredChanges(page);
    const toast = await boxOf(page.locator(".toast"));
    expect(toast.y + toast.height).toBeLessThanOrEqual((await boxOf(footer)).y);
  });
});

// Layout polish at 360 px (P2-FIX-24): a two-row header, fields that are touch targets, the card
// limit on a column tab and label rows that wrap as a group. Every number is read in the browser.
test.describe("phone layout polish (P2-FIX-24)", () => {
  // centres reads the vertical centre of each element, rounded: elements on one line share it.
  async function centres(page: Page, selectors: string[]): Promise<number[]> {
    return page.evaluate((sels) => {
      return sels.map((sel) => {
        const el = document.querySelector(sel);
        if (el === null) return -1;
        const r = el.getBoundingClientRect();
        return Math.round(r.y + r.height / 2);
      });
    }, selectors);
  }

  test("the header is two rows: Rooms, the name, Share and Menu, then the column tabs with the column menu", async ({ page }) => {
    await createRoom(page, { roomName: `Polish ${mark()}`, displayName: "Ana" });
    await expect(page.locator(".board-header")).toBeVisible();

    // Row one: Rooms, the name, Share, Menu. Row two: the column tabs and the menu of the column
    // in view (P2-FIX-39).
    await expect
      .poll(async () => {
        const [rooms, share, menu, tab, tabMenu] = await centres(page, [
          ".all-rooms-button",
          ".share-button",
          ".header-menu-button",
          ".column-tab",
          ".column-tabs-menu",
        ]);
        const near = (a: number | undefined, b: number | undefined): boolean => Math.abs((a ?? -99) - (b ?? 99)) <= 2;
        return near(rooms, share) && near(share, menu) && near(tab, tabMenu) && (tab ?? 0) > (rooms ?? 0);
      })
      .toBe(true);

    // Two rows of 44 px targets with the bar's padding. Before P2-FIX-24 the header was 143 px
    // (three rows).
    const header = await boxOf(page.locator(".board-header"));
    expect(Math.round(header.height)).toBeLessThanOrEqual(106);

    // The name stands between Rooms and Share, inside their row, with "Saved" under it. A long
    // name is cut with "…" and still keeps a third of the screen (120 px of 360).
    const name = await boxOf(page.locator(".board-name"));
    const rooms = await boxOf(page.locator(".all-rooms-button"));
    const share = await boxOf(page.locator(".share-button"));
    expect(name.x).toBeGreaterThanOrEqual(rooms.x + rooms.width);
    expect(name.x + name.width).toBeLessThanOrEqual(share.x);
    expect(name.y).toBeGreaterThanOrEqual(rooms.y - 1);
    expect(name.y + name.height).toBeLessThanOrEqual(rooms.y + rooms.height + 1);
    expect(name.width).toBeGreaterThanOrEqual(120);
    expect(await page.locator(".board-name").evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
    // The owner's role is not in the bar on a phone; a view-only link keeps its badge (below).
    await expect(page.locator(".board-header .role-badge")).toBeHidden();

    // On this narrow screen the Rooms button shows its arrow only and keeps its name.
    const words = await boxOf(page.locator(".all-rooms-text"));
    expect(Math.round(words.width)).toBeLessThanOrEqual(1);
    await expect(page.getByRole("button", { name: "Rooms", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

    // The menu says who you are and how many people are online, which the bar has no room for.
    const sheet = await openRoomMenu(page);
    await expect(sheet.locator(".menu-head-name")).toHaveText("Ana");
    await expect(sheet.locator(".menu-people .menu-meta")).toHaveText("1 online");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(page.locator(".header-menu-button")).toBeFocused();
  });

  test("a view-only link keeps its badge under the room name", async ({ page, browser }) => {
    const { view } = await createRoom(page, { roomName: `View ${mark()}` });
    await waitForStoredChanges(page);
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true });
    const viewer = await ctx.newPage();
    try {
      await openViewer(viewer, view);
      const badge = viewer.locator(".board-header .role-badge");
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText("View only");
      const name = await boxOf(viewer.locator(".board-name"));
      const box = await boxOf(badge);
      expect(box.y).toBeGreaterThanOrEqual(name.y + name.height - 1);
      expect(Math.abs(box.x - name.x)).toBeLessThan(2);
      expect(await viewer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      // Its menu has no editing item, and no column menu stands beside the tabs.
      expect(await roomMenuLabels(viewer)).toEqual(["People", "Labels", "Archived", "Filters", "Sort", "Export…"]);
      await expect(viewer.locator(".column-tabs-menu")).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });

  test("every text field and select in the card sheet and the board bar is at least 44 px high", async ({ page }) => {
    await createRoom(page);
    const title = `Fields ${mark()}`;
    await addCard(page, "To do", title);

    // fieldsIn lists the visible text fields and selects under root as "class:height".
    const fieldsIn = async (root: string): Promise<string[]> =>
      page.evaluate((sel) => {
        const fields = 'input:not([type="checkbox"]):not([type="radio"]), select, textarea';
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel)).flatMap((r) => Array.from(r.querySelectorAll<HTMLElement>(fields)))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          out.push(`${el.classList[0] ?? el.tagName}:${Math.round(r.height) >= 44 ? "ok" : Math.round(r.height)}`);
        }
        return out;
      }, root);

    // The board bar has no row of its own on a phone (P2-FIX-39): Sort is a sheet of the menu,
    // and the search field is inside the filter sheet.
    expect(await fieldsIn(".filter-bar")).toEqual([]);
    await roomMenu(page, "filters");
    await expect(page.locator(".filter-sheet .filter-search")).toBeVisible();
    expect(await fieldsIn(".filter-sheet")).toEqual(["filter-search:ok"]);
    await page.click(".filter-sheet-done");

    // The card sheet with its editors and pickers open.
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click(".card-panel-add-desc");
    await page.click(".link-open");
    await page.click(".dep-add");
    await expect(page.locator(".card-panel .dep-filter")).toBeVisible();
    await expect(page.locator(".card-panel .card-panel-desc-input")).toBeVisible();
    await expect
      .poll(() => fieldsIn(".card-panel"))
      .toEqual([
        "card-panel-desc-input:ok",
        "priority-select:ok",
        "date-input:ok",
        "date-input:ok",
        "checklist-add-input:ok",
        "link-url-input:ok",
        "link-title-input:ok",
        "dep-filter:ok",
        "comment-add-input:ok",
      ]);
  });

  test("a column tab shows “n / limit” when its column has a card limit", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Limit one ${mark()}`);
    const tab = page.locator(".column-tab", { hasText: "To do" });
    await expect(tab).toHaveText("To do (1)");

    // The menu of the column in view is at the end of the tab row (P2-FIX-39).
    await expect(tab).toHaveAttribute("aria-current", "true");
    await page.click(".column-tabs-menu");
    await page.locator(".menu-item", { hasText: "Set card limit" }).click();
    await page.fill(".dialog-input", "2");
    await page.click(".dialog-confirm");
    await expect(tab).toHaveText("To do (1 / 2)");
    await expect(tab).toHaveAttribute("aria-label", "To do, 1 of 2 cards");

    await addCard(page, "To do", `Limit two ${mark()}`);
    await expect(tab).toHaveText("To do (2 / 2)");
    await expect(tab).toHaveAttribute("aria-label", "To do, 2 of 2 cards, column is full");
    // The other tabs keep the plain count.
    await expect(page.locator(".column-tab", { hasText: "Doing" })).toHaveText("Doing (0)");
    await waitForStoredChanges(page);
  });

  test("a label row is one line: chip and count at the left, one menu button at the right (P2-FIX-54)", async ({ page }) => {
    await createRoom(page);
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    // The longest name allowed (40 characters) too.
    for (const name of [`Bug ${mark()}`, `Long ${mark()} ${"x".repeat(40)}`.slice(0, 40)]) {
      await page.fill(".labels-panel .label-name-input", name);
      await page.click(".labels-panel .label-create");
      await expect(page.locator(".labels-panel .label-chip", { hasText: name })).toBeVisible();
    }

    // lines gives, per row, the line (0 or 1) of chip, count and menu button.
    const lines = async (): Promise<number[][]> =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll(".labels-panel .label-row")).map((row) => {
          const ys = Array.from(row.querySelectorAll(".label-chip, .label-count, .label-menu-button")).map((el) => {
            const r = el.getBoundingClientRect();
            return Math.round(r.y + r.height / 2);
          });
          const first = Math.min(...ys);
          return ys.map((y) => (y - first <= 2 ? 0 : 1));
        }),
      );
    await expect.poll(lines).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    // The buttons stand under each other at the right edge.
    await waitForStoredChanges(page);
    const buttons = await page.locator(".label-menu-button").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().right)));
    expect(buttons).toEqual([348, 348]);
    // Nothing reaches past the panel.
    const overflow = await page.evaluate(() => {
      const panel = document.querySelector(".labels-panel");
      if (panel === null) return ["no panel"];
      const right = panel.getBoundingClientRect().right;
      return Array.from(panel.querySelectorAll<HTMLElement>(".label-row *"))
        .filter((el) => el.getBoundingClientRect().right > right + 0.5 && !el.classList.contains("sr-only"))
        .map((el) => el.className);
    });
    expect(overflow).toEqual([]);
    await waitForStoredChanges(page);
  });
});

// Consistency leftovers at 360 px (P2-FIX-27): only a browser applies the stylesheet, so the People
// panel's width and the styles of the Label name field and of a dialog's field label are read here.
test.describe("consistency leftovers (P2-FIX-27)", () => {
  test("People is as wide as the screen; the Label name field and a dialog's field label look like the other fields", async ({ page }) => {
    await createRoom(page);

    // People covers the whole 360 px, like Labels.
    await roomMenu(page, "people");
    await expect(page.locator(".members-panel")).toBeVisible();
    await expect
      .poll(async () => {
        const box = await boxOf(page.locator(".members-panel"));
        return [Math.round(box.x), Math.round(box.width)];
      })
      .toEqual([0, 360]);
    await page.click(".members-close");
    await expect(page.locator(".members-panel")).toHaveCount(0);

    // The Label name field: the theme's border, fill, radius and font, not the browser's own box.
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    const field = ".labels-panel .label-name-input";
    // P2-FIX-38: a field is a well, with the --field fill, the --border-control line and 10 px
    // corners. The panel opens on its Close button (P2-FIX-54). A field that has the focus has
    // the focus colour as its line, so the resting look is read after the focus left it. The line
    // changes its colour over 120 ms, so both colours are polled.
    await expect(page.locator(".labels-close")).toBeFocused();
    await page.locator(field).focus();
    await expect.poll(() => styleOf(page, field, "border-top-color")).toBe(await tokenColour(page, "--focus"));
    await page.locator(field).blur();
    expect(await styleOf(page, field, "background-color")).toBe(await tokenColour(page, "--field"));
    await expect.poll(() => styleOf(page, field, "border-top-color")).toBe(await tokenColour(page, "--border-control"));
    expect(await styleOf(page, field, "border-top-width")).toBe("1px");
    expect(await styleOf(page, field, "border-top-style")).toBe("solid");
    expect(await styleOf(page, field, "border-top-left-radius")).toBe("8px");
    expect(await styleOf(page, field, "font-family")).toBe(await styleOf(page, "body", "font-family"));
    // Its label: 0.85rem (13.6 px), semibold, on a line of its own.
    const fieldLabel = ".labels-panel .label-new > label";
    expect(await styleOf(page, fieldLabel, "font-size")).toBe("13.6px");
    expect(await styleOf(page, fieldLabel, "font-weight")).toBe("600");
    expect(await styleOf(page, fieldLabel, "display")).toBe("block");

    // A dialog's field label (Rename label) has the same label style.
    const name = `Bug ${mark()}`;
    await page.fill(field, name);
    await page.click(".labels-panel .label-create");
    await expect(page.locator(".labels-panel .label-chip", { hasText: name })).toBeVisible();
    await labelMenu(page, name, "Rename");
    await expect(page.locator(".dialog .dialog-label")).toBeVisible();
    await waitForStoredChanges(page);
    expect(await styleOf(page, ".dialog .dialog-label", "font-size")).toBe("13.6px");
    expect(await styleOf(page, ".dialog .dialog-label", "font-weight")).toBe("600");
    expect(await styleOf(page, ".dialog .dialog-label", "display")).toBe("block");
    await page.click(".dialog-cancel");
    await waitForStoredChanges(page);
  });
});

// The rules of P2-FIX-23/24/27 in every place (P2-FIX-28). Only a browser applies the stylesheet,
// so the widths, fonts, colours and positions are read here, at 360 px.
test.describe("the same rules everywhere (P2-FIX-28)", () => {
  // edges reads the left edge and the width of an element, rounded.
  async function edges(page: Page, selector: string): Promise<[number, number]> {
    const box = await boxOf(page.locator(selector));
    return [Math.round(box.x), Math.round(box.width)];
  }

  // otherFonts lists the visible text fields and selects under root whose font is not the page's.
  async function otherFonts(page: Page, root: string): Promise<string[]> {
    return page.evaluate((sel) => {
      const page = getComputedStyle(document.body).fontFamily;
      const out: string[] = [];
      const fields = document.querySelectorAll(`${sel} input:not([type="checkbox"]):not([type="radio"]), ${sel} select, ${sel} textarea`);
      for (const f of fields) {
        if ((f as HTMLElement).offsetParent === null) continue;
        if (getComputedStyle(f).fontFamily !== page) out.push(f.className);
      }
      return out;
    }, root);
  }

  test("every side panel, the card sheet and the filter sheet are as wide as the screen; what takes the focus in a panel stops under its head", async ({ page }) => {
    // clear reports whether a scroll to an element leaves it below the head of the panel, which stays in view. While
    // Close has the focus, as in a panel that has just opened, there is no such place.
    const clear = (panel: string): Promise<boolean> =>
      page.locator(panel).evaluate((el) => {
        const head = el.querySelector(".card-panel-top") ?? el.firstElementChild!;
        (document.activeElement as HTMLElement).blur();
        return parseFloat(getComputedStyle(el).scrollPaddingTop) >= head.getBoundingClientRect().height;
      });
    await createRoom(page);
    const panels = [
      { item: "people", panel: ".members-panel", close: ".members-close" },
      { item: "labels", panel: ".labels-panel", close: ".labels-close" },
      { item: "archived", panel: ".archived-panel", close: ".archived-close" },
      { item: "activity", panel: ".activity-panel", close: ".activity-close" },
    ] as const;
    for (const p of panels) {
      await roomMenu(page, p.item);
      // Each one is built by the shared frame, so it carries the frame's class.
      await expect(page.locator(`aside.side-panel${p.panel}`), p.item).toBeVisible();
      await expect.poll(() => edges(page, p.panel), p.item).toEqual([0, 360]);
      expect(await clear(p.panel), p.item).toBe(true);
      await page.click(p.close);
      await expect(page.locator(p.panel)).toHaveCount(0);
    }
    // No panel was left out of the loop: the menu has these four, API tokens, which is a page
    // (P3-02), Filters and Sort, which are sheets, and Rename room, Save owner key, Keep this
    // room…, Export…, Move to a fresh room… and Burn room…, which are dialogs.
    expect(await roomMenuLabels(page)).toEqual([
      "People",
      "Labels",
      "Archived",
      "Activity",
      "AI connections",
      "Filters",
      "Sort",
      "Rename room",
      "Save owner key",
      "Keep this room…",
      "Export…",
      "Move to a fresh room…",
      "Burn room…",
    ]);

    const title = `Sheet ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card-open", { hasText: title }).click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await expect.poll(() => edges(page, ".card-panel")).toEqual([0, 360]);
    expect(await clear(".card-panel")).toBe(true);
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    await roomMenu(page, "filters");
    await expect(page.locator(".filter-sheet")).toBeVisible();
    await expect.poll(() => edges(page, ".filter-sheet")).toEqual([0, 360]);
    await page.click(".filter-sheet-done");
    await waitForStoredChanges(page);
  });

  test("every pair of side panels at 360 px leaves one panel, on the board and on the API tokens page (P2-FIX-29)", async ({ page }) => {
    test.setTimeout(120_000);
    await createRoom(page);
    await waitForStoredChanges(page);
    await expectOneSidePanelPerPair(page, true);

    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toBeVisible();
    await expectOneSidePanelPerPair(page, true);
    await expect(page.locator(".tokens-title")).toBeVisible(); // the page is still there under the panels
  });

  test("fields use the app font, forms end with their button at the left, and the archived banner reads in the warning colour", async ({ page }) => {
    await createRoom(page);
    const title = `Fonts ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card-open", { hasText: title }).click();
    await expect(page.locator(".card-panel")).toBeVisible();

    // Every field of the card sheet, the blocker search included; the description editor keeps
    // the monospace font on purpose and is not open here.
    await page.click(".card-panel .dep-add");
    await expect(page.locator(".card-panel .dep-filter")).toBeVisible();
    await page.click(".card-panel .link-open");
    await expect(page.locator(".card-panel .link-url-input")).toBeVisible();
    expect(await otherFonts(page, ".card-panel")).toEqual([]);
    await page.click(".card-panel-edit-title");
    await expect(page.locator(".card-panel-title-input")).toBeVisible();
    expect(await otherFonts(page, ".card-panel")).toEqual([]);
    await page.keyboard.press("Escape");

    // Add link and Comment start at the left edge of their fields and are not stretched.
    for (const [button, field] of [
      [".link-add-button", ".link-url-input"],
      [".comment-add-button", ".comment-add-input"],
    ] as const) {
      const b = await boxOf(page.locator(`.card-panel ${button}`));
      const f = await boxOf(page.locator(`.card-panel ${field}`));
      expect(Math.round(b.x), button).toBe(Math.round(f.x));
      expect(b.width, button).toBeLessThan(f.width / 2);
    }

    // The selects of "Move to…" use the app font too.
    await page.click(".card-panel-move");
    await expect(page.locator(".dialog .dialog-select").first()).toBeVisible();
    expect(await otherFonts(page, ".dialog")).toEqual([]);
    await page.click(".dialog-cancel");

    // An archived card: the banner's sentence has the warning text colour, not the muted grey.
    await page.click(".card-panel-archive");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await waitForStoredChanges(page);
    await roomMenu(page, "archived");
    await expect(page.locator(".archived-panel")).toBeVisible();
    expect(await otherFonts(page, ".archived-panel")).toEqual([]);
    // Restore and Delete stay together on one line.
    const restore = await boxOf(page.locator(".archived-panel .archived-restore"));
    const del = await boxOf(page.locator(".archived-panel .archived-delete"));
    expect(Math.round(restore.y + restore.height / 2)).toBe(Math.round(del.y + del.height / 2));
    await page.click(".archived-panel .archived-card");
    await expect(page.locator(".card-panel .archived-banner")).toBeVisible();
    expect(await styleOf(page, ".archived-banner p", "color")).toBe(await tokenColour(page, "--warning-fg"));
    await page.click(".card-panel-close");
    await page.click(".archived-close");

    // Labels: Create ends the form like Add link and Comment.
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    const create = await boxOf(page.locator(".labels-panel .label-create"));
    const name = await boxOf(page.locator(".labels-panel .label-name-input"));
    expect(Math.round(create.x)).toBe(Math.round(name.x));
    expect(create.width).toBeLessThan(name.width / 2);
    await page.click(".labels-close");
    await waitForStoredChanges(page);
  });
});

// Modal drawers at 360 px (P2-FIX-30). A drawer covers the whole screen here, so there is no
// dimmed page to tap: Close and Escape close it. The page under it is inert all the same, Tab
// stays in the drawer, and the backdrop does not blur what nobody can see.
test.describe("modal drawers on a phone (P2-FIX-30)", () => {
  // focusInside reports whether the focus is on an element inside the drawer.
  async function focusInside(page: Page, panel: string): Promise<boolean> {
    return page.evaluate((sel) => {
      const drawer = document.querySelector(sel);
      const active = document.activeElement;
      return drawer !== null && active !== null && active !== document.body && drawer.contains(active);
    }, panel);
  }

  // coveredBy reports whether the four corners and the centre of the screen all hit the drawer.
  async function coveredBy(page: Page, panel: string): Promise<boolean> {
    return page.evaluate((sel) => {
      const drawer = document.querySelector(sel);
      if (drawer === null) return false;
      const w = window.innerWidth;
      const h = window.innerHeight;
      return [
        [2, 2],
        [w - 2, 2],
        [2, h - 2],
        [w - 2, h - 2],
        [w / 2, h / 2],
      ].every(([x, y]) => {
        const hit = document.elementFromPoint(x ?? 0, y ?? 0);
        return hit !== null && drawer.contains(hit);
      });
    }, panel);
  }

  test("a side panel and the card sheet make the page inert, keep Tab inside and give the page back", async ({ page }) => {
    await createRoom(page);
    const title = `Modal ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);

    await roomMenu(page, "people");
    await expect(page.locator(".members-close")).toBeFocused();
    await expect(page.locator(".members-panel")).toHaveAttribute("aria-modal", "true");
    await expect(page.locator("#app")).toHaveAttribute("inert", "");
    await expect.poll(() => coveredBy(page, ".members-panel")).toBe(true);
    expect(await styleOf(page, ".drawer-backdrop", "backdrop-filter")).toBe("none");
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await focusInside(page, ".members-panel"), `People: Tab press ${i + 1}`).toBe(true);
    }
    await page.click(".members-close");
    await expect(page.locator(".members-panel")).toHaveCount(0);
    await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
    await expect(page.locator("#app")).not.toHaveAttribute("inert", "");

    // The card sheet (P2-19b) is the same drawer.
    await page.locator(".card-open", { hasText: title }).click();
    await expect(page.locator(".card-panel-close")).toBeFocused();
    await expect(page.locator(".card-panel")).toHaveAttribute("aria-modal", "true");
    await expect(page.locator("#app")).toHaveAttribute("inert", "");
    await expect.poll(() => coveredBy(page, ".card-panel")).toBe(true);
    for (let i = 0; i < 100; i++) {
      await page.keyboard.press("Tab");
      expect(await focusInside(page, ".card-panel"), `card sheet: Tab press ${i + 1}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
    await expect(page.locator("#app")).not.toHaveAttribute("inert", "");

    // The board takes a tap again.
    await page.locator(".card-open", { hasText: title }).click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await waitForStoredChanges(page);
  });
});

test.describe("API tokens page on a phone (P3-02)", () => {
  test("the page, the shown token and the header note fit at 360 px with 44 px targets", async ({ page }) => {
    await createRoom(page, { roomName: `Phone tokens ${mark()}` });
    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app");
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.");

    const fits = async (): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    };
    // Every control of the page is a touch target: buttons, the name field and each choice.
    const small = async (): Promise<string[]> =>
      page.evaluate(() => {
        const out: string[] = [];
        const sel = ".tokens-page button, .tokens-page input[type=text], .tokens-page label.token-option, .board-header button";
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.width < 44 || r.height < 44) out.push(`${el.className}: ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        return out;
      });
    await fits();
    expect(await small()).toEqual([]);
    // Each answer to the question brings steps with long lines (P3-FIX-10).
    for (const kind of ["web", "code", "codex", "other"]) {
      await page.locator(`.ai-access input[value="${kind}"]`).check();
      await page.locator(".ai-ways > details").evaluateAll((all) => all.forEach((d) => ((d as HTMLDetailsElement).open = true)));
      await fits();
      expect(await small(), kind).toEqual([]);
    }

    // The token of an AI app: the long token and its setup lines wrap inside the screen.
    const name = `Phone web ${mark()}`;
    await connectAiApp(page, name, { "This board": "edit" });
    await expect(page.locator(".token-once .token-snippet")).toHaveCount(1);
    await fits();
    expect(await small()).toEqual([]);
    for (const box of await page.locator(".token-once .token-snippet-text").all()) {
      const b = await boxOf(box);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(360.5);
    }

    // The header says the connector is active, inside the screen (FR-TOKEN-05). The bar's row
    // has no room for it beside the name on a phone, so the badge has a short row of its own
    // under Rooms, Share and Menu (P2-FIX-39), inside the bar.
    const badge = page.locator(".board-header .badge-ai");
    await expect(badge).toContainText("AI connector active");
    const badgeBox = await boxOf(badge);
    expect(badgeBox.x).toBeGreaterThanOrEqual(0);
    expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(360.5);
    const menuBox = await boxOf(page.locator(".header-menu-button"));
    const barBox = await boxOf(page.locator(".board-header"));
    expect(badgeBox.y).toBeGreaterThanOrEqual(menuBox.y + menuBox.height - 1);
    expect(badgeBox.y + badgeBox.height).toBeLessThanOrEqual(barBox.y + barBox.height);
    expect(badgeBox.height).toBeLessThanOrEqual(32);
    // Who is online is in the menu: you, of the two members the room has now (the agent of the
    // new token is a member), and one agent is connected.
    const sheet = await openRoomMenu(page);
    await expect(sheet.locator(".menu-people .menu-meta")).toHaveText("1 online");
    await expect(sheet.locator(".menu-tokens .menu-meta")).toHaveText("1 agent connected");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // Done hides the token; the app has its card; disconnecting it leaves the lasting note.
    await page.click(".token-done");
    await expect(page.locator(".token-once")).toHaveCount(0);
    await expect(page.locator(".ai-app .ai-row")).toBeVisible();
    await fits();
    expect(await small()).toEqual([]);
    await page.locator(".ai-disconnect").click();
    await page.locator(".dialog .dialog-confirm").click();
    await expect(page.locator(".tokens-list-slot .state-empty")).toBeVisible();
    const note = page.locator(".board-header .badge-ai-used");
    await expect(note).toContainText("AI connector was used since");
    await expect(page.locator(".board-header .badge-ai")).toHaveCount(0);
    const noteBox = await boxOf(note);
    expect(noteBox.x).toBeGreaterThanOrEqual(0);
    expect(noteBox.x + noteBox.width).toBeLessThanOrEqual(360.5);
    await fits();

    // Back to the board: the note stays, also after a reload.
    await page.click(".all-rooms-button"); // the arrow leads to the board (P2-FIX-53)
    await expect(page.locator("main.board")).toBeVisible();
    await expect(note).toBeVisible();
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator(".board-header .badge-ai-used")).toContainText("AI connector was used since");
  });
});

// The phone card sheet and the fields fit (P2-FIX-33). Only a browser applies the stylesheet, so
// the widths, heights and text sizes are read here, at 360 px.
test.describe("phone card sheet and fields fit (P2-FIX-33)", () => {
  const LONG_COLUMN = "Waiting for the legal team and the design agency to review"; // 58 of 60 characters
  const LONG_CARD = `Write the launch post for the new website and check every legal page twice before it goes live ${"again ".repeat(8)}`.trim();

  // renameColumn renames the column at index (its tab is tapped first, so it is in view).
  async function renameColumn(page: Page, index: number, name: string): Promise<void> {
    await page.locator(".column-tab").nth(index).click();
    await expect(page.locator(".column-tab").nth(index)).toHaveAttribute("aria-current", "true");
    // The menu of the column in view is at the end of the tab row (P2-FIX-39). The column's own
    // header is not on a phone; it comes back with the name field while the column is renamed.
    await page.click(".column-tabs-menu");
    await page.locator(".menu .menu-item", { hasText: "Rename" }).first().click();
    await expect(page.locator(".column-rename")).toBeVisible();
    await page.locator(".column-rename").fill(name);
    await page.locator(".column-rename").press("Enter");
    await expect(page.locator(".column-rename")).toHaveCount(0);
    await expect(page.locator(".column-tab").nth(index).locator(".column-tab-name")).toHaveText(name);
    await expect(page.locator("section.column").nth(index).locator(".column-header")).toBeHidden();
  }

  // smallText lists the visible text fields and selects whose text is below 16 px.
  async function smallText(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const out: string[] = [];
      const fields = 'input:not([type="checkbox"]):not([type="radio"]), select, textarea';
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(fields))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (size < 16) out.push(`${el.classList[0] ?? el.tagName}: ${size}px`);
      }
      return out;
    });
  }

  // outsideDialog lists the fields, the title and the buttons of the open dialog that reach past
  // its edges, and says when the dialog itself scrolls sideways.
  async function outsideDialog(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>(".dialog");
      if (dialog === null) return ["no dialog"];
      const d = dialog.getBoundingClientRect();
      const out: string[] = [];
      if (d.left < 0 || d.right > window.innerWidth) out.push("the dialog is wider than the screen");
      if (dialog.scrollWidth > dialog.clientWidth) out.push(`the dialog scrolls sideways (${dialog.scrollWidth} > ${dialog.clientWidth})`);
      for (const el of Array.from(dialog.querySelectorAll<HTMLElement>("input, select, textarea, h2, button"))) {
        const r = el.getBoundingClientRect();
        if (r.left < d.left || r.right > d.right) out.push(`${el.classList[0] ?? el.tagName}: ${Math.round(r.left)}–${Math.round(r.right)}`);
      }
      return out;
    });
  }

  test("a checklist item is one row with its menu button at the end, and every tap target of the card sheet is 44 px", async ({ page }) => {
    await createRoom(page);
    const title = `Sheet ${mark()}`;
    await addCard(page, "To do", title);
    await addCard(page, "To do", `Other ${mark()}`);
    await page.locator(".card", { hasText: title }).first().click();
    const panel = page.locator(".card-panel");
    await expect(panel).toBeVisible();

    for (const text of ["Check the GDPR terms with the lawyer", "Publish"]) {
      await panel.locator(".checklist-add-input").fill(text);
      await panel.locator(".checklist-add-input").press("Enter");
      await expect(panel.locator(".checklist-text", { hasText: text })).toBeVisible();
    }
    await panel.locator(".link-open").click();
    await panel.locator(".link-url-input").fill("https://example.org/brief");
    await panel.locator(".link-title-input").fill("Design brief");
    await panel.locator(".link-add-button").click();
    await expect(panel.locator(".link-anchor")).toHaveText("Design brief");
    await panel.locator(".dep-add").click();
    await panel.locator(".dep-filter").fill("Other");
    await expect(panel.locator(".dep-option")).toHaveCount(1);

    // Each item is one row (P2-FIX-40): the tick box, the text and one button that opens the
    // item's menu, a 44 px target at the right edge of the sheet. The text has all the room
    // between the two, so a short text is one line and a long one breaks between its words.
    await waitForStoredChanges(page);
    const items = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>(".card-panel .checklist-item")).map((li) => {
        const text = li.querySelector<HTMLElement>(".checklist-text")!.getBoundingClientRect();
        const tick = li.querySelector<HTMLElement>(".checklist-toggle")!.getBoundingClientRect();
        const more = li.querySelector<HTMLElement>(".checklist-item-menu")!.getBoundingClientRect();
        return {
          textWidth: Math.round(text.width),
          textHeight: Math.round(text.height),
          buttons: li.querySelectorAll("button").length,
          more: [Math.round(more.width), Math.round(more.height)],
          oneRow: more.top < text.bottom && more.bottom > text.top && tick.top < text.bottom && tick.bottom > text.top,
          order: tick.right <= text.left + 0.5 && text.right <= more.left + 0.5,
          insideSheet: tick.left >= 0 && more.right <= window.innerWidth,
        };
      }),
    );
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.textWidth).toBeGreaterThanOrEqual(250);
      expect(item.buttons).toBe(1); // no permanent Edit, Move or Delete button
      expect(item.more).toEqual([44, 44]);
      expect(item.oneRow).toBe(true);
      expect(item.order).toBe(true);
      expect(item.insideSheet).toBe(true);
    }
    expect(items[1]?.textHeight).toBeLessThanOrEqual(45); // "Publish": one line in its 44 px row
    expect(items[0]?.textHeight).toBeLessThanOrEqual(70); // the long text: two lines at most

    // By touch: the menu of the first item opens inside the screen, over the sheet, as a solid
    // surface with 44 px entries. "Move up" is there and disabled; "Move down" moves the item and
    // the focus is back on its button.
    const long = "Check the GDPR terms with the lawyer";
    const more = panel.getByRole("button", { name: `Actions for: ${long}`, exact: true });
    await more.tap();
    const menu = page.getByRole("menu", { name: `Actions for: ${long}`, exact: true });
    await expect(menu).toBeVisible();
    await waitForStoredChanges(page);
    await expectOnTop(menu.getByRole("menuitem", { name: "Edit", exact: true }));
    const menuBox = await boxOf(menu);
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(360);
    for (const h of await menu.getByRole("menuitem").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) {
      expect(h).toBeGreaterThanOrEqual(44);
    }
    expect(await menu.evaluate((el) => getComputedStyle(el).backdropFilter)).toBe("none");
    await expect(menu.getByRole("menuitem", { name: "Move up", exact: true })).toBeDisabled();
    await menu.getByRole("menuitem", { name: "Move down", exact: true }).tap();
    await expect(menu).toHaveCount(0);
    await expect(panel.locator(".checklist-text")).toHaveText(["Publish", long]);
    await expect(more).toBeFocused();
    await waitForStoredChanges(page);
    // The other three entries by touch. "Move up" puts the item back, "Edit" opens the editor and
    // Cancel gives the focus back to the button, "Delete" takes an item away.
    const tapEntry = async (item: string, entry: string): Promise<void> => {
      await panel.getByRole("button", { name: `Actions for: ${item}`, exact: true }).tap();
      const open = page.getByRole("menu", { name: `Actions for: ${item}`, exact: true });
      await expect(open).toBeVisible();
      await open.getByRole("menuitem", { name: entry, exact: true }).tap();
      await expect(open).toHaveCount(0);
    };
    await tapEntry(long, "Move up");
    await expect(panel.locator(".checklist-text")).toHaveText([long, "Publish"]);
    await expect(more).toBeFocused();
    await waitForStoredChanges(page);
    await tapEntry(long, "Edit");
    await expect(panel.locator(".checklist-edit-input")).toBeFocused();
    await panel.locator(".checklist-edit-cancel").tap();
    await expect(panel.locator(".checklist-edit-input")).toHaveCount(0);
    await expect(more).toBeFocused();
    await panel.locator(".checklist-add-input").fill("Not needed");
    await panel.locator(".checklist-add-input").press("Enter");
    await expect(panel.locator(".checklist-text")).toHaveText([long, "Publish", "Not needed"]);
    await waitForStoredChanges(page);
    await tapEntry("Not needed", "Delete");
    await expect(panel.locator(".checklist-text")).toHaveText([long, "Publish"]);
    await waitForStoredChanges(page);
    // The sheet is as wide as the screen, and its Close button is a 44 px target.
    const sheet = await boxOf(panel);
    expect([Math.round(sheet.x), Math.round(sheet.width)]).toEqual([0, 360]);
    const close = await boxOf(panel.locator(".card-panel-close"));
    expect(close.width).toBeGreaterThanOrEqual(44);
    expect(close.height).toBeGreaterThanOrEqual(44);
    // Priority, Start date and Due date have a line each, their fields start at the same place
    // (P2-FIX-50). Move to…, Archive and Delete card stay at the lower edge of the screen, in one
    // row, inside it.
    const [prio, start, due] = await Promise.all(["#card-priority", "#card-start-date", "#card-due-date"].map((sel) => boxOf(panel.locator(sel))));
    expect(start?.y ?? 0).toBeGreaterThan((prio?.y ?? 0) + (prio?.height ?? 0));
    expect([start?.x, due?.x].map((x) => Math.round(x ?? -1))).toEqual([Math.round(prio?.x ?? 0), Math.round(prio?.x ?? 0)]);
    expect(due?.y ?? 0).toBeGreaterThan((start?.y ?? 0) + (start?.height ?? 0));
    expect(Math.round(prio?.width ?? 0)).toBe(Math.round(start?.width ?? -1));
    // The cursor is still in "Add an item": the row comes back when nobody types (P2-FIX-50).
    await panel.locator(".checklist-add-input").blur();
    const foot = await boxOf(panel.locator(".card-panel-footer"));
    expect(Math.round(foot.y + foot.height)).toBe(740);
    const tops = await panel.locator(".card-panel-footer button").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(tops).toHaveLength(3);
    expect(new Set(tops).size).toBe(1);
    const del = await boxOf(panel.locator(".card-panel-delete"));
    expect(del.x + del.width).toBeLessThanOrEqual(360);

    // Every tap target of the sheet: buttons, tick boxes, the result rows of "Find a card", the
    // links of the Links section, and the fields.
    const small = await page.evaluate(() => {
      const out: string[] = [];
      const sel = "button, input.checklist-toggle, .dep-option, a.link-anchor, summary, input:not([type='checkbox']):not([type='radio']), select, textarea";
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(".card-panel")).flatMap((r) => Array.from(r.querySelectorAll<HTMLElement>(sel)))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const narrow = el.matches("button, input.checklist-toggle") && r.width < 44;
        if (r.height < 44 || narrow) out.push(`${el.classList[0] ?? el.tagName}: ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      return out;
    });
    expect(small).toEqual([]);
    // A tap at the lower edge of a tick box's 44 px area ticks that box and nothing else (the
    // next item's box is right under it). Then a tap at the right edge, beside the text, takes
    // the tick away again.
    const tick = panel.locator(".checklist-toggle").first();
    // In the middle of the sheet, clear of the sticky title bar. The taps are at screen points:
    // a locator's own tap measures from inside the box's see-through border.
    await tick.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const area = await boxOf(tick);
    expect([Math.round(area.width), Math.round(area.height)]).toEqual([44, 44]);
    await page.touchscreen.tap(area.x + 22, area.y + 42);
    await expect(tick).toBeChecked();
    await expect(panel.locator(".checklist-edit-input")).toHaveCount(0);
    await waitForStoredChanges(page); // the server's answer rebuilds the panel: tap after it
    await tick.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const again = await boxOf(tick);
    await page.touchscreen.tap(again.x + 42, again.y + 22);
    await expect(tick).not.toBeChecked();
    // The drawn box is 20 px in the middle of the area, at the left edge of the section.
    await waitForStoredChanges(page);
    const drawn = await tick.evaluate((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const section = el.closest("section")!.getBoundingClientRect();
      return { box: r.width - 2 * parseFloat(cs.borderLeftWidth), left: Math.round(r.left + parseFloat(cs.borderLeftWidth) - section.left) };
    });
    expect(drawn).toEqual({ box: 20, left: 0 });
    await waitForStoredChanges(page);
  });

  test("no field of the Move dialog is wider than the dialog with long titles and a long column name", async ({ page }) => {
    await createRoom(page);
    await renameColumn(page, 1, LONG_COLUMN);
    await page.locator(".column-tab").first().click();
    const first = `${LONG_CARD} ${mark()}`;
    await addCard(page, "To do", first);
    await addCard(page, "To do", `${LONG_CARD} second ${mark()}`);
    await page.locator(".card", { hasText: first }).first().click();
    await page.locator(".card-panel .card-panel-move").click();
    await expect(page.locator(".dialog")).toBeVisible();
    expect(await outsideDialog(page)).toEqual([]);
    // The two fields are as wide as each other.
    const [column, position] = await Promise.all([boxOf(page.locator(".dialog select").nth(0)), boxOf(page.locator(".dialog select").nth(1))]);
    expect(Math.round(column.width)).toBe(Math.round(position.width));
    // With the long column chosen too.
    await page.locator(".dialog select").nth(0).selectOption({ label: LONG_COLUMN });
    expect(await outsideDialog(page)).toEqual([]);
    expect(await smallText(page)).toEqual([]);
    await page.click(".dialog-cancel");
    await waitForStoredChanges(page);
  });

  test("every field uses 16 px text, and the filter search is one line high", async ({ page }) => {
    // The start page.
    await page.goto(`${baseUrl()}/`);
    await expect(page.locator("#room-name")).toBeVisible();
    expect(await smallText(page)).toEqual([]);

    await createRoom(page);
    const title = `Text ${mark()}`;
    await addCard(page, "To do", title); // the add-card box stays open
    await expect(page.locator(".add-card-input")).toBeVisible();
    expect(await smallText(page)).toEqual([]);

    // The filter sheet: the search field is a normal field, not a tall box.
    await roomMenu(page, "filters");
    const search = page.locator(".filter-sheet .filter-search");
    await expect(search).toBeVisible();
    expect(await smallText(page)).toEqual([]);
    const searchBox = await boxOf(search);
    expect(searchBox.height).toBeGreaterThanOrEqual(44);
    expect(searchBox.height).toBeLessThanOrEqual(56);
    await page.click(".filter-sheet-done");

    // The card sheet with its editors and pickers open.
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.click(".card-panel-add-desc");
    await page.click(".dep-add");
    await expect(page.locator(".card-panel .dep-filter")).toBeVisible();
    expect(await smallText(page)).toEqual([]);
    await page.click(".card-panel-cancel");
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    // The Labels panel with a label row and the new-label field.
    await roomMenu(page, "labels");
    await page.fill(".labels-panel .label-name-input", `Legal ${mark()}`);
    await page.click(".labels-panel .label-create");
    await expect(page.locator(".labels-panel .label-menu-button")).toBeVisible();
    await waitForStoredChanges(page);
    expect(await smallText(page)).toEqual([]);
    await page.click(".labels-close");
    await expect(page.locator(".labels-panel")).toHaveCount(0);

    // The Share dialog with its two link fields.
    await page.click(".share-button");
    await expect(page.locator(".dialog .share-link")).toHaveCount(2);
    expect(await smallText(page)).toEqual([]);
    expect(await outsideDialog(page)).toEqual([]);
    await waitForStoredChanges(page);
  });

  test("a long column name never makes a column tab wider than the screen", async ({ page }) => {
    await createRoom(page);
    await renameColumn(page, 1, LONG_COLUMN);
    const tab = page.locator(".column-tab").nth(1);
    // The whole name is the tab's text and its accessible name; only the picture of it is cut.
    await expect(tab).toHaveText(`${LONG_COLUMN} (0)`);
    await expect(page.getByRole("button", { name: `${LONG_COLUMN} (0)` })).toBeVisible();
    await waitForStoredChanges(page);
    const box = await boxOf(tab);
    expect(box.width).toBeLessThanOrEqual(360 * 0.7 + 0.5);
    expect(box.height).toBeGreaterThanOrEqual(44);
    const parts = await tab.evaluate((el) => {
      const name = el.querySelector<HTMLElement>(".column-tab-name")!;
      const count = el.querySelector<HTMLElement>(".column-tab-count")!.getBoundingClientRect();
      const self = el.getBoundingClientRect();
      return {
        cut: name.scrollWidth > name.clientWidth,
        ellipsis: getComputedStyle(name).textOverflow,
        countInside: count.width > 0 && count.left >= self.left && count.right <= self.right,
        gap: Math.round(count.left - name.getBoundingClientRect().right),
      };
    });
    expect(parts.cut).toBe(true);
    expect(parts.ellipsis).toBe("ellipsis");
    expect(parts.countInside).toBe(true);
    expect(parts.gap).toBeGreaterThanOrEqual(3); // the space before "(0)"
    // The next tab still shows a part of itself, and a short name is not cut.
    const next = await boxOf(page.locator(".column-tab").nth(2));
    expect(next.x).toBeLessThan(360);
    const short = await page.locator(".column-tab").first().evaluate((el) => {
      const name = el.querySelector<HTMLElement>(".column-tab-name")!;
      return name.scrollWidth > name.clientWidth;
    });
    expect(short).toBe(false);
    // The page itself has no horizontal scroll.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await waitForStoredChanges(page);
  });
});

test.describe("a card on a phone (P2-FIX-50)", () => {
  // pull moves a finger down from the middle of the sheet's top bar.
  const pull = async (page: Page, touch: Finger, bar: string, by: number): Promise<void> => {
    const b = await boxOf(page.locator(bar));
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await touch("pointerdown", { x, y });
    for (let i = 1; i <= 5; i++) await touch("pointermove", { x, y: y + (by * i) / 5 });
    await page.waitForTimeout(150); // the finger rests: a pull, not a flick
    await touch("pointerup", { x, y: y + by });
  };

  test("the top bar moves the card to another column and pulls the sheet down; so does the head of a panel", async ({ page }) => {
    await createRoom(page);
    const title = `Pull ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).click();
    const panel = page.locator(".card-panel");
    await panel.locator("button.card-panel-column").click();
    await page.locator('.menu-sheet [role="menuitemradio"]', { hasText: "Doing" }).click();
    await expect(panel.locator(".card-panel-column")).toHaveText("In Doing");
    await expect(page.locator(".toast")).toContainText("Moved to Doing");

    const touch = await finger(page);
    // A short pull puts the sheet back, a long one closes it.
    await waitForStoredChanges(page);
    await pull(page, touch, ".card-panel-top", 60);
    await expect(panel).toBeVisible();
    await expect.poll(async () => (await boxOf(panel)).y).toBe(0);
    await pull(page, touch, ".card-panel-top", 300);
    await expect(panel).toHaveCount(0);

    await roomMenu(page, "archived");
    await expect(page.locator(".archived-panel")).toBeVisible();
    await pull(page, touch, ".archived-head", 300);
    await expect(page.locator(".archived-panel")).toHaveCount(0);
    await waitForStoredChanges(page);
  });

  test("a long title scrolls away under the bar, and the row of actions leaves while someone types", async ({ page }) => {
    await createRoom(page);
    const title = `Long ${"title of a card ".repeat(11)}${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card-open").first().click();
    const panel = page.locator(".card-panel");
    expect((await boxOf(panel.locator(".card-panel-top"))).height).toBeLessThanOrEqual(64);
    const footer = panel.locator(".card-panel-footer");
    await expect(footer).toBeInViewport();
    await panel.locator(".checklist-add-input").tap();
    await expect(footer).not.toBeInViewport();
    await panel.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(panel.locator(".card-panel-title")).not.toBeInViewport();
    await expect(panel.locator(".card-panel-close")).toBeInViewport();
    await waitForStoredChanges(page);
  });

  test("a tap reaches a tick and the Comment button that are half under the row of actions", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Tap ${mark()}`);
    await page.locator(".card-open").first().click();
    const panel = page.locator(".card-panel");
    for (let i = 1; i <= 6; i++) {
      await panel.locator(".checklist-add-input").fill(`Item ${i}`);
      await panel.locator(".checklist-add-input").press("Enter");
      await expect(panel.locator(".checklist-toggle")).toHaveCount(i);
    }
    await waitForStoredChanges(page);
    const scrolled = (): Promise<number> => panel.evaluate((el) => el.scrollTop);
    // tapHalf scrolls until 16 px of the control stand above the row, and taps on them.
    const tapHalf = async (control: Locator): Promise<number> => {
      const row = await boxOf(panel.locator(".card-panel-footer"));
      const by = (await boxOf(control)).y + 16 - row.y;
      await panel.evaluate((el, d) => (el.scrollTop += d), by);
      const before = await scrolled();
      const box = await boxOf(control);
      expect(Math.abs(box.y + 16 - row.y)).toBeLessThan(1.5);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + 8);
      return before;
    };
    await panel.locator(".card-panel-close").focus();
    const before = await tapHalf(panel.locator(".checklist-toggle").nth(3));
    await expect(panel.locator(".checklist-toggle").nth(3)).toBeChecked();
    await waitForStoredChanges(page);
    expect(Math.abs((await scrolled()) - before)).toBeLessThan(1.5);
    await panel.locator(".comment-add-input").fill("Typed on a phone");
    await panel.locator(".card-panel-close").focus(); // the row of actions is there again
    await tapHalf(panel.getByRole("button", { name: "Comment", exact: true }));
    await expect(panel.locator(".comment-text")).toContainText("Typed on a phone");
    await waitForStoredChanges(page);
  });

  test("a quick move keeps the focus in view, and Show brings the card into view at the end of a long list", async ({ page }) => {
    await createRoom(page);
    for (let i = 1; i <= 9; i++) await addCard(page, "Doing", `Doing ${String(i)}`);
    const doing = page.locator("section.column").nth(1);
    await doing.locator(".cards").evaluate((el) => el.scrollTo(0, 0));
    await page.locator("button.column-tab").first().click();
    const title = `Quick ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card-item", { hasText: title }).locator(".card-actions").click();
    // The grip above the rows pulls the sheet down.
    const touch = await finger(page);
    await pull(page, touch, ".menu-grip", 200);
    await expect(page.locator(".menu")).toHaveCount(0);

    await page.locator(".card-item", { hasText: title }).locator(".card-actions").click();
    await page.locator(".menu-sheet .menu-item", { hasText: "Move to Doing" }).click();
    await expect(page.locator(".toast")).toContainText("Moved to Doing");
    await expect(page.locator("button.column-tab").first()).toBeFocused();
    await waitForStoredChanges(page); // the row of tabs is built again and keeps the focus
    await expect(page.locator("button.column-tab").first()).toBeFocused();
    await page.locator(".toast-action").click();
    const tile = doing.locator(".card-item", { hasText: title });
    await expect(tile).toBeInViewport({ ratio: 0.9 });
    const list = await boxOf(doing.locator(".cards"));
    const at = await boxOf(tile);
    expect(at.y + at.height).toBeLessThanOrEqual(list.y + list.height + 1);
  });

  test("the bars above the board never push Add card out of the window, and the room name stands still", async ({ page }) => {
    await createRoom(page);
    const name = page.locator(".board-name");
    const y = (await boxOf(name)).y;
    for (let i = 1; i <= 9; i++) {
      await addCard(page, "To do", `Card ${String(i)}`);
      expect((await boxOf(name)).y).toBe(y); // also while "Saved" is under it
    }
    await page.locator(".add-card-cancel").click();
    const add = page.locator("section.column").first().locator(".add-card");
    await expect(add).toBeInViewport({ ratio: 1 });
    await openRoomMenu(page);
    await page.locator(".menu-item", { hasText: "Sort" }).click();
    await page.locator(".menu-item", { hasText: "Priority" }).click();
    await expect(page.locator(".sort-bar")).toBeVisible();
    await expect(add).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  });

  test("a turned phone: every menu stays in the window, no field takes the focus, the column menu keeps its line", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", "Low");
    await page.setViewportSize({ width: 844, height: 390 });
    const inWindow = async (): Promise<void> => {
      const menu = page.locator(".menu");
      const box = await boxOf(menu);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(390);
      await menu.locator(".menu-item").last().scrollIntoViewIfNeeded();
      await expect(menu.locator(".menu-item").last()).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press("Escape");
    };
    const done = page.locator("section.column").nth(2);
    const title = await boxOf(done.locator(".column-title"));
    const button = await boxOf(done.locator(".column-menu"));
    expect(Math.abs(button.y + button.height / 2 - (title.y + title.height / 2))).toBeLessThan(6);
    await done.locator(".column-menu").click();
    await inWindow();
    await page.locator(".room-menu-button").click();
    await inWindow();
    await page.locator(".room-menu-button").click();
    await page.locator(".menu-item", { hasText: "Labels" }).click();
    await expect(page.locator(".labels-close")).toBeFocused();
  });

  test("another person renames the column while its actions are open: the sheet closes and nothing is deleted", async ({ page, browser }) => {
    const { edit } = await createRoom(page);
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, edit, `Bo ${mark()}`);
    await page.locator(".column-tab").nth(2).click();
    await page.locator(".column-tabs-menu").click();
    await expect(page.locator(".menu-head-name")).toHaveText("Done");
    await second.locator("section.column").nth(2).locator(".column-menu").click();
    await second.locator(".menu-item", { hasText: "Rename" }).click();
    await second.locator(".column-rename").fill("Green");
    await second.keyboard.press("Enter");
    await expect(page.locator(".toast")).toContainText("“Done” is now “Green”.");
    await expect(page.locator(".menu")).toHaveCount(0);
    await expect(page.locator(".column-tab")).toHaveCount(3);
    await expect(page.locator(".column-tabs-menu")).toBeFocused();
    // The message does not lie over the rows of the next sheet.
    await page.locator(".column-tabs-menu").click();
    await expect(page.locator(".menu-head-name")).toHaveText("Green");
    await expectOnTop(page.locator(".menu-item", { hasText: "Delete" }));
    await other.close();
  });

  test("the row of tabs stays where it was scrolled when someone changes the board, and follows the column in view (P2-FIX-58)", async ({ page, browser }) => {
    const { edit } = await createRoom(page);
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const second = await other.newPage();
    await openAndJoin(second, edit, `Bo ${mark()}`);
    await second.locator(".add-column-button").click(); // the field stays open for the next column
    for (const name of ["Review", "Waiting", "Released"]) {
      await second.locator(".add-column-input").fill(name);
      await second.keyboard.press("Enter");
      await expect(page.locator(".column-tab", { hasText: name })).toHaveCount(1);
    }
    const strip = page.locator(".column-tabs");
    const at = (): Promise<number> => strip.evaluate((el) => Math.round(el.scrollLeft));
    await strip.evaluate((el) => (el.scrollLeft = 90));
    expect(await at()).toBe(90);
    await addCard(second, "To do", "From Bo");
    await expect(page.locator(".column-tab").first()).toHaveText("To do (1)");
    expect(await at()).toBe(90);

    // The board is swiped to the last column, then back to the first: the tab comes into view each time.
    for (const which of ["last", "first"] as const) {
      const tab = page.locator(".column-tab")[which]();
      await page.locator("section.column")[which]().evaluate((el) => el.scrollIntoView({ inline: "start", block: "nearest" }));
      await expect(tab).toHaveAttribute("aria-current", "true");
      await expect(tab).toBeInViewport({ ratio: 0.99 });
    }
    await other.close();
  });

  test("a turned phone: the filter line, a filter menu and a drag to the end of a long column", async ({ page }) => {
    await createRoom(page);
    for (let i = 1; i <= 9; i++) await addCard(page, "To do", `Row ${String(i)}`);
    await page.locator(".add-card-cancel").click();
    await page.locator(".column-tab").nth(1).click();
    await addCard(page, "Doing", "Traveller");
    await page.locator(".add-card-cancel").click();
    await waitForStoredChanges(page);
    await page.setViewportSize({ width: 667, height: 320 });

    // No word of the filter line runs out of its button or into the next one.
    const line = await page.locator(".filter-menu-button").evaluateAll((els) =>
      els.map((el) => ({ fits: el.scrollWidth <= el.clientWidth, left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right })),
    );
    expect(line.length).toBe(5);
    expect(line.every((b, i) => b.fits && (i === 0 || b.left >= (line[i - 1]?.right ?? 0)))).toBe(true);
    await page.locator(".filter-menu-button", { hasText: "Priority" }).click();
    const menu = await boxOf(page.locator(".filter-menu"));
    expect(menu.y).toBeGreaterThanOrEqual(0);
    expect(menu.y + menu.height).toBeLessThanOrEqual(320);
    await page.keyboard.press("Escape");

    // Holding a card at the lower edge scrolls the page down to the end of the column.
    const touch = await finger(page);
    const todo = page.locator("section.column").first();
    const card = page.locator("section.column .card", { hasText: "Traveller" });
    await card.scrollIntoViewIfNeeded();
    const x = (await boxOf(todo)).x + 60;
    await longPressTo(page, touch, card, { x, y: 316 });
    // One step a frame, and WebKit draws few of them on a computer without a graphics card.
    await expect(todo.locator(".card", { hasText: "Row 9" })).toBeInViewport({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    await page.waitForTimeout(400);
    await touch("pointerup", { x, y: 316 });
    await expect(todo.locator(".card", { hasText: "Traveller" })).toHaveCount(1);
    const titles = await todo.locator(".card-title").allTextContents();
    expect(titles.indexOf("Traveller")).toBeGreaterThan(6);
    await waitForStoredChanges(page);
  });

  test("a turned phone: a filter that is typed moves nothing in the filter line, and its answer is in sight (P3-FIX-11)", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", "Call the printer");
    await page.locator(".add-card-cancel").click();
    for (const [width, height] of [[844, 390], [932, 430], [667, 375]] as const) {
      await page.setViewportSize({ width, height });
      const places = (): Promise<string[]> =>
        page.locator(".filter-search, .filter-menu-button, .filter-sort-select, .column-title").evaluateAll((els) =>
          els.map((el) => {
            const b = el.getBoundingClientRect();
            return [b.left, b.top, b.width].map((n) => n.toFixed(1)).join(" ");
          }),
        );
      await expect(page.locator(".column-title").first()).toBeVisible(); // the board is drawn for the new size
      const before = await places();
      if (width >= 844) await expect(page.locator(".filter-sort-select")).toBeInViewport({ ratio: 0.99 });
      for (const [text, status] of [["printer", "Showing 1 of 1 cards"], ["xyz", "No cards match"]] as const) {
        await page.locator(".filter-search").fill(text);
        await expect(page.locator(".filter-status")).toHaveText(status);
        await expect(page.locator(".filter-status")).toBeInViewport({ ratio: 0.99 });
        expect(await places(), `${String(width)} ${text}`).toEqual(before);
      }
      await page.locator(".filter-clear").click(); // the line scrolls to it
      await expect(page.locator(".filter-status")).toHaveText("");
      await page.locator(".filter-bar").evaluate((el) => (el.scrollLeft = 0));
      expect(await places()).toEqual(before);
    }
  });

  test("text at 200 %: the name and the line under it do not meet, the page is never wider than the window, and Add card can be reached", async ({ page }) => {
    const { view } = await createRoom(page);
    await largeText(page);
    await addCard(page, "To do", "A card");
    await page.locator(".add-card-cancel").click();
    const apart = async (under: string): Promise<void> => {
      const name = await boxOf(page.locator(".board-name"));
      const line = await boxOf(page.locator(under));
      expect(name.y + name.height).toBeLessThanOrEqual(line.y + 1);
      expect(name.y).toBeGreaterThanOrEqual((await boxOf(page.locator(".board-header"))).y);
    };
    await expect(page.locator(".save-status")).toContainText("Saved");
    await apart(".save-status");
    await waitForStoredChanges(page);
    for (const [width, height] of [[660, 320], [768, 280], [844, 390]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.locator("section.column").first().locator(".add-card").click();
      await expect(page.locator(".add-card-input")).toBeVisible();
      await page.locator(".add-card-cancel").click();
    }
    await page.setViewportSize({ width: 360, height: 740 });
    await openViewer(page, view);
    await apart(".role-badge.role-view");
  });

  test("text at 200 %: the fields of a card grow, its rows wrap, and Archived is not wider than the window (P5-06)", async ({ page }) => {
    const { owner } = await createRoom(page);
    await addCard(page, "To do", "A card");
    await addCard(page, "To do", "An old card");
    await page.locator(".add-card-cancel").click();
    await waitForStoredChanges(page);
    const post = await posterOf(page, owner);
    const cardId = await page.locator(".card-open", { hasText: "A card" }).getAttribute("data-card-id");
    await post("card.updated", { cardId, startDate: "2026-12-01", dueDate: "2030-01-15" });
    await post("link.added", { cardId, linkId: newId(8), url: "https://example.com/plan", title: "The plan" });
    await largeText(page);
    // cut lists what stands out of its panel or window, and what is so narrow that its letters stand under each other.
    const cut = (panel: Locator): Promise<string[]> =>
      panel.evaluate((root) => {
        const out: string[] = [];
        for (const el of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
          const box = el.getBoundingClientRect();
          if (!el.checkVisibility() || el.closest(".sr-only")) continue;
          const hasText = [...el.childNodes].some((c) => c.nodeType === Node.TEXT_NODE && (c.textContent ?? "").trim().length > 3);
          if (box.left < -1 || box.right > document.documentElement.clientWidth + 1 || (hasText && box.width < 40)) out.push(`${el.className || el.tagName}: ${box.left} to ${box.right}`);
        }
        return root.scrollWidth > root.clientWidth ? [...out, `scrolls sideways: ${root.scrollWidth}`] : out;
      });

    await page.locator(".card-open", { hasText: "A card" }).click();
    const panel = page.locator(".card-panel");
    await panel.locator(".assignee-assign").click();
    await panel.locator(".assignee-option input").first().check();
    await expect(panel.locator(".assignee-remove")).toBeVisible();
    await panel.locator(".checklist-add-input").fill("First step");
    await page.keyboard.press("Enter");
    await expect(panel.locator(".checklist-item")).toHaveCount(1);
    await expect(panel.locator(".link-delete")).toBeVisible();
    await waitForStoredChanges(page);
    expect(await cut(panel)).toEqual([]);
    for (const field of ["#card-start-date", ".checklist-add-input", ".comment-add-input"]) await expect(panel.locator(field)).toHaveCSS("font-size", "32px");
    // The whole date can be read: "Clear" is not over it.
    const date = await boxOf(panel.locator("#card-start-date"));
    expect(date.width).toBeGreaterThan(300);
    expect((await boxOf(panel.locator(".date-clear:visible").first())).y).toBeLessThan(date.y);
    await panel.locator(".checklist-item-menu").click();
    expect(await cut(page.locator(".menu"))).toEqual([]);
    await page.keyboard.press("Escape");
    await page.locator(".card-panel-close").click();

    await page.locator('.card-actions[aria-label="Actions for An old card"]').click();
    await page.locator(".menu .menu-item", { hasText: "Archive" }).click();
    await roomMenu(page, "archived");
    await expect(page.locator(".archived-row")).toHaveCount(1);
    await waitForStoredChanges(page);
    expect(await cut(page.locator(".archived-panel"))).toEqual([]);
  });

  test("the note about an AI app wraps with large text, and a phone on its side has one row with the dot of the owner key (P3-FIX-13)", async ({ page }) => {
    await createRoom(page, { roomName: "Village fair 2027", displayName: "Ana" });
    await roomMenu(page, "labels");
    await page.locator(".label-name-input").fill("Fire brigade");
    await page.locator(".label-create").tap();
    await expect(page.locator(".label-row .label-chip")).toHaveText("Fire brigade");
    await page.locator(".labels-close").tap();
    await addCard(page, "To do", "A card");
    await page.locator(".add-card-cancel").tap();
    await waitForStoredChanges(page);
    await page.locator(".card-open").focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator(".card-open:focus-visible")).toHaveCount(1);
    expect(await ringOutside(page.locator(".card-open"))).toBeLessThanOrEqual(0);
    await page.locator(".add-card").first().focus();
    expect(await ringOutside(page.locator(".add-card:focus-visible"))).toBeLessThanOrEqual(0);
    // The form for a new column: the ring is whole at the field and at the first button.
    await page.locator(".column-tab").last().tap();
    await page.locator(".add-column-button").tap();
    await expect(page.locator(".add-column-input")).toBeFocused();
    expect(await ringOutside(page.locator(".add-column-input"))).toBeLessThanOrEqual(0);
    await page.keyboard.press("Tab");
    await expect(page.locator(".add-column-submit:focus-visible")).toHaveCount(1);
    expect(await ringOutside(page.locator(".add-column-submit"))).toBeLessThanOrEqual(0);
    await page.locator(".add-column-cancel").tap();

    // On its side, with a second person: one row, and on a small phone two, not three. A row is 44 px high.
    await page.locator(".avatar-stack").evaluate((el) => el.append((el.firstElementChild as Element).cloneNode(true)));
    for (const [width, most] of [[740, 60], [655, 100]] as const) {
      await page.setViewportSize({ width, height: 375 });
      expect((await boxOf(page.locator(".board-header"))).height, String(width)).toBeLessThan(most);
    }
    await page.setViewportSize({ width: 360, height: 740 });

    await withConnectorNote(page);
    await onLayer(page, 0);
    await page.reload();
    const note = page.locator(".badge-ai-used");
    await expect(note).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    const chip = page.locator(".key-chip");
    await expect(chip.locator(".dot-ember")).toBeVisible();
    await expect(chip).toBeInViewport({ ratio: 0.99 });
    expect((await boxOf(page.locator(".key-chip-open"))).width).toBeGreaterThanOrEqual(44);
    expect((await boxOf(page.locator(".board-header"))).height).toBeLessThan(60); // the buttons are 44 px high
    await page.locator(".key-chip-open").tap();
    await expect(page.locator(".dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await onLayer(page, 0);

    await page.setViewportSize({ width: 360, height: 740 });
    for (const standard of [24, 32]) {
      await largeText(page, standard);
      const inside = async (): Promise<number> => {
        const box = await boxOf(note);
        return box.x + box.width;
      };
      await expect.poll(inside, String(standard)).toBeLessThanOrEqual(352);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), String(standard)).toBeLessThanOrEqual(360);
    }
    // A label's name keeps its line in Labels too, and is not one letter under the other.
    await roomMenu(page, "labels");
    expect((await boxOf(page.locator(".label-row .label-chip"))).height).toBeLessThan(60); // a line is 44 px high
  });

  test("deleting a column leaves the focus on the menu of the tab row", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Gone ${mark()}`);
    await page.locator(".add-card-cancel").click();
    await page.locator(".column-tabs-menu").click();
    await page.locator(".menu .menu-item", { hasText: "Delete" }).click();
    await page.locator(".dialog-confirm").click();
    await expect(page.locator("section.column")).toHaveCount(2);
    await waitForStoredChanges(page);
    await expect(page.locator(".column-tabs-menu")).toBeFocused();
  });

  test("a very long column name wraps in the menus, and a link with a short title is a 44 px target", async ({ page }) => {
    await createRoom(page);
    await page.locator(".column-tabs-menu").click();
    await page.locator(".menu .menu-item", { hasText: "Rename" }).first().click();
    await page.locator(".column-rename").fill("W".repeat(60));
    await page.locator(".column-rename").press("Enter");
    await page.locator("button.column-tab").nth(1).click();
    const title = `Wide ${mark()}`;
    await addCard(page, "Doing", title);
    const inside = (): Promise<boolean> => page.locator(".menu").evaluate((el) => el.scrollWidth <= el.clientWidth);
    await page.locator(".card-item", { hasText: title }).locator(".card-actions").click();
    expect(await inside()).toBe(true);
    await page.keyboard.press("Escape");
    await page.locator(".card", { hasText: title }).click();
    await page.locator("button.card-panel-column").click();
    expect(await inside()).toBe(true);
    await page.keyboard.press("Escape");

    await page.locator(".link-open").click();
    await page.locator(".link-url-input").fill("https://example.com/");
    await page.locator(".link-title-input").fill("X");
    // Offline the form goes and Close has the focus; back online the field has it again.
    await page.context().setOffline(true);
    await expect(page.locator(".link-title-input")).toHaveCount(0);
    await expect(page.locator(".card-panel-close")).toBeFocused();
    await page.context().setOffline(false);
    await expect(page.locator(".link-title-input")).toBeFocused({ timeout: 20_000 });
    await expect(page.locator(".link-title-input")).toHaveValue("X");
    await page.locator(".link-title-input").press("Enter");
    await waitForStoredChanges(page);
    const link = await boxOf(page.locator(".link-anchor"));
    expect(link.width).toBeGreaterThanOrEqual(44);
    expect(link.height).toBeGreaterThanOrEqual(44);
    await waitForStoredChanges(page);
  });
});

test.describe("panels and lists on a phone (P2-FIX-36)", () => {
  const fits = async (page: Page): Promise<void> => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  };

  test("an Activity line with a card's name is as high as one without, and the name is still a 44 px target", async ({ page }) => {
    // Short names, so that both sentences fit on one line of text at 360 px.
    await createRoom(page, { displayName: "Ana" });
    const title = "Ab";
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    await roomMenu(page, "activity");
    const lines = page.locator(".activity-panel .activity-line");
    const withCard = lines.filter({ hasText: `created “${title}” in “To do”` });
    const without = lines.filter({ hasText: "joined the room" });
    await expect(withCard).toHaveCount(1);
    await expect(without).toHaveCount(1);
    // Both sentences fit on one line of text, so the two entries have the same height: the card's
    // name does not make its line taller.
    expect((await boxOf(withCard)).height).toBe((await boxOf(without)).height);
    const name = await boxOf(withCard.locator(".activity-card"));
    expect(name.height).toBeGreaterThanOrEqual(44);
    // The time and the via note: one piece, one line of text, under the sentence.
    const when = withCard.locator(".activity-when");
    await expect(when).toHaveText(/via owner link$/);
    const lineHeight = await when.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
    expect((await boxOf(when)).height).toBeLessThan(lineHeight * 1.5);
    // The gaps between the entries are all the same.
    const gaps = await lines.evaluateAll((els) => {
      const boxes = els.map((el) => el.getBoundingClientRect());
      return boxes.slice(1).map((b, i) => Math.round(b.top - boxes[i]!.bottom));
    });
    expect(new Set(gaps).size).toBe(1);
    await fits(page);
    // The name opens the card.
    await withCard.locator(".activity-card").click();
    await expect(page.locator(".card-panel .card-panel-title")).toHaveText(title);
  });

  test("Archived rows keep one layout at 360 px, with 44 px buttons in the same place", async ({ page }) => {
    await createRoom(page);
    const short = `A ${mark()}`.slice(0, 10);
    const long = `A much longer card title that needs two lines here ${mark()}`;
    for (const title of [short, long]) {
      await addCard(page, "To do", title);
      await page.locator(".card", { hasText: title }).first().click();
      await page.click(".card-panel-archive");
      await expect(page.locator(".card-panel")).toHaveCount(0);
    }
    await roomMenu(page, "archived");
    const rows = page.locator(".archived-panel .archived-row");
    await expect(rows).toHaveCount(2);
    await waitForStoredChanges(page);
    const xs: number[][] = [];
    for (const row of [rows.nth(0), rows.nth(1)]) {
      const title = await boxOf(row.locator(".archived-card"));
      const restore = await boxOf(row.locator(".archived-restore"));
      const del = await boxOf(row.locator(".archived-delete"));
      expect(title.y + title.height).toBeLessThanOrEqual(restore.y + 1); // the title has its own line
      expect(restore.y).toBe(del.y);
      for (const b of [title, restore, del]) expect(b.height).toBeGreaterThanOrEqual(44);
      expect(del.x + del.width).toBeLessThanOrEqual(360);
      xs.push([restore.x, del.x]);
    }
    expect(xs[0]).toEqual(xs[1]);
    await fits(page);
    await waitForStoredChanges(page);
  });

  test("the colour dots of a label row are 44 px targets and stay inside the panel", async ({ page }) => {
    await createRoom(page);
    await roomMenu(page, "labels");
    const panel = page.locator(".labels-panel");
    const name = `Bug ${mark()}`;
    await panel.locator(".label-name-input").fill(name);
    await panel.locator(".label-create").click();
    await expect(panel.locator(".label-row")).toBeVisible();
    await labelMenu(page, name, "Colour");
    const dots = panel.locator(".label-row-colours .label-swatch");
    await expect(dots).toHaveCount(9);
    await waitForStoredChanges(page);
    const boxes = await dots.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ w: r.width, h: r.height, right: r.right })));
    for (const b of boxes) {
      expect(b.w).toBeGreaterThanOrEqual(44);
      expect(b.h).toBeGreaterThanOrEqual(44);
      expect(b.right).toBeLessThanOrEqual(360);
    }
    // What one sees in the target is a circle of 28 px (P2-FIX-54).
    const dot = await boxOf(dots.first().locator(".label-dot"));
    expect([dot.width, dot.height]).toEqual([28, 28]);
    await panel.locator(".label-row-colours .label-swatch:has(.swatch-blue)").click();
    await expect(panel.locator(".label-row .label-chip")).toHaveAttribute("data-color", "blue");
    await expect(panel.locator(".label-row-colours .label-colour-name")).toHaveText("Blue");
    await waitForStoredChanges(page);
    await fits(page);
    await waitForStoredChanges(page);
  });
});

test.describe("the start page, Share and the error pages on a phone (P2-FIX-37)", () => {
  const fits = async (page: Page): Promise<void> => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  };

  test("an error page fits at 360 px and its actions are 44 px targets", async ({ page }) => {
    const { owner } = await createRoom(page);
    await waitForStoredChanges(page);
    const url = new URL(owner);
    const frag = new URLSearchParams(url.hash.replace(/^#/, ""));
    const k = frag.get("k") ?? "";
    const badK = (k[0] === "A" ? "B" : "A") + k.slice(1);

    // A failure that stays: one action.
    await page.goto(`${url.origin}${url.pathname}#k=${badK}&t=${frag.get("t") ?? ""}`);
    const box = page.locator(".problem-page");
    await expect(box.locator("h2")).toHaveText("This link's key does not match this room");
    await expect(box.locator(".problem-brand h1")).toHaveText("Kanished");
    await expect(box.locator(".problem-actions button")).toHaveText(["Back to start"]);
    const one = await boxOf(box);
    expect(one.x).toBeGreaterThanOrEqual(0);
    expect(one.x + one.width).toBeLessThanOrEqual(360);
    expect((await boxOf(box.locator(".problem-back"))).height).toBeGreaterThanOrEqual(44);
    await fits(page);

    // A failure that can pass: two actions, both inside the card.
    await page.route("**/api/v1/**", (route) => route.abort());
    await page.goto(`${baseUrl()}/`);
    await page.goto(owner);
    await expect(box.locator("h2")).toHaveText("The room could not be opened");
    const buttons = box.locator(".problem-actions button");
    await expect(buttons).toHaveText(["Try again", "Back to start"]);
    const two = await boxOf(box);
    for (let i = 0; i < 2; i++) {
      const b = await boxOf(buttons.nth(i));
      expect(b.height).toBeGreaterThanOrEqual(44);
      expect(b.x).toBeGreaterThanOrEqual(two.x);
      expect(b.x + b.width).toBeLessThanOrEqual(two.x + two.width);
    }
    // The card stands where the first one stood.
    expect(Math.round(two.x)).toBe(Math.round(one.x));
    expect(Math.round(two.width)).toBe(Math.round(one.width));
    await fits(page);
    await page.unroute("**/api/v1/**");
    await buttons.first().click();
    await expect(page.locator("main.board")).toBeVisible();
  });

  test("the start page opens without the keyboard, the form is in sight, and known rooms stand above it (P2-FIX-54)", async ({ page }) => {
    await page.goto(`${baseUrl()}/`);
    const submit = page.locator(".start-form button[type=submit]");
    await expect(submit).toBeVisible();
    await expect(page.locator("#room-name")).not.toBeFocused();
    // Nearly the whole form is above a keyboard that takes the lower part of the screen.
    expect((await boxOf(page.locator("#display-name"))).y).toBeLessThan(400);
    expect((await boxOf(page.locator(".device-rooms"))).y).toBeGreaterThan((await boxOf(submit)).y);
    await fits(page);

    const { roomName } = await createRoom(page);
    await waitForStoredChanges(page);
    await page.goto(`${baseUrl()}/`);
    const room = page.locator(".device-rooms-open", { hasText: roomName });
    await expect(room).toBeVisible();
    expect((await boxOf(room)).y).toBeLessThan(300);
    expect((await boxOf(page.locator(".device-rooms"))).y).toBeLessThan((await boxOf(page.locator(".start-form"))).y);
    await fits(page);
  });

  test("Labels keeps its heading and Close at the top while it scrolls (P2-FIX-54)", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 420 });
    await createRoom(page);
    await roomMenu(page, "labels");
    const panel = page.locator(".labels-panel");
    for (const name of ["One", "Two", "Three"]) {
      await panel.locator(".label-name-input").fill(name);
      await panel.locator(".label-create").click();
      await expect(panel.locator(".label-chip", { hasText: name })).toBeVisible();
    }
    await waitForStoredChanges(page);
    const top = await panel.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(top).toBeGreaterThan(60); // it did scroll
    const head = await boxOf(panel.locator(".labels-head"));
    expect([head.x, head.y, head.width]).toEqual([0, 0, 360]);
    await expectOnTop(panel.locator(".labels-close"));
    await waitForStoredChanges(page);
  });

  test("People has one row per person: avatar, name over state and kind, a pencil (P2-FIX-54)", async ({ page }) => {
    const { displayName } = await createRoom(page);
    await roomMenu(page, "people");
    const row = page.locator(".member-row").first();
    await expect(row.locator(".member-name")).toHaveText(`${displayName} (you)`);
    await expect(row.locator(".member-meta")).toHaveText("Online · Person");
    const [name, meta, rename, box] = await Promise.all([
      boxOf(row.locator(".member-name")),
      boxOf(row.locator(".member-meta")),
      boxOf(row.locator(".member-rename")),
      boxOf(row),
    ]);
    expect(meta.x).toBe(name.x);
    expect(meta.y).toBeGreaterThanOrEqual(name.y + name.height);
    expect(rename.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(rename.y + rename.height / 2 - (box.y + box.height / 2))).toBeLessThanOrEqual(1);
    expect(Math.round(rename.x + rename.width)).toBe(348);
    await fits(page);
    await waitForStoredChanges(page);
  });

  test("Share puts “Share link” first where the phone can share, with Copy and the QR code under it (P2-FIX-54)", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "share", { configurable: true, value: () => Promise.resolve() });
    });
    await createRoom(page);
    await waitForStoredChanges(page);
    await page.click(".share-button");
    const row = page.locator('.share-row[data-role="edit"]');
    await expect(row.locator(".share-native")).toBeFocused();
    const [native, copy, qr] = await Promise.all([
      boxOf(row.locator(".share-native")),
      boxOf(row.locator(".share-copy")),
      boxOf(row.locator(".share-qr-toggle")),
    ]);
    expect(copy.y).toBeGreaterThanOrEqual(native.y + native.height);
    expect(qr.y).toBe(copy.y);
    for (const b of [native, copy, qr]) expect(b.height).toBeGreaterThanOrEqual(44);
    await fits(page);
  });

  test("Share at 360 px: Reset link is a quiet 44 px button clear of Copy, and the Scan line stays with the code", async ({ page }) => {
    await createRoom(page);
    await waitForStoredChanges(page);
    await page.click(".share-button");
    const dialog = page.locator(".share-dialog");
    await expect(dialog.locator(".share-row")).toHaveCount(2);
    await expect(page.getByRole("textbox", { name: "Join link", exact: true })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "View link", exact: true })).toBeVisible();
    const muted = await tokenColour(page, "--muted");
    for (const role of ["edit", "view"]) {
      const row = dialog.locator(`.share-row[data-role="${role}"]`);
      const reset = row.locator(".share-reset");
      expect(await reset.evaluate((el) => getComputedStyle(el).color), role).toBe(muted);
      const resetBox = await boxOf(reset);
      const rowBox = await boxOf(row);
      expect(resetBox.height, role).toBeGreaterThanOrEqual(44);
      expect(resetBox.x + resetBox.width, role).toBeLessThanOrEqual(rowBox.x + rowBox.width);
      // Clear of every button above it.
      for (const above of [".share-copy", ".share-qr-toggle"]) {
        const a = await boxOf(row.locator(above));
        expect(resetBox.y - (a.y + a.height), `${role} ${above}`).toBeGreaterThanOrEqual(16);
      }
    }
    await fits(page);

    await dialog.locator(".owner-key-button").click();
    const key = page.locator(".owner-key-dialog");
    const line = key.getByText("Scan to open this room as owner on your phone");
    await expect(line).toHaveCount(0);
    await key.locator(".owner-key-qr-toggle").click();
    await expect(line).toBeVisible();
    const code = await boxOf(key.locator(".share-qr svg"));
    const lineBox = await boxOf(line);
    expect(lineBox.y).toBeGreaterThanOrEqual(code.y + code.height);
    expect(lineBox.x + lineBox.width).toBeLessThanOrEqual(360);
    await fits(page);
    await key.locator(".owner-key-qr-toggle").click();
    await expect(line).toBeHidden();
  });
});

test.describe("connecting an AI agent on a phone (P3-FIX-03)", () => {
  test("“AI connections” is in the menu, and the tokens page, its question and a wrapped JSON line fit at 360 px", async ({ page }) => {
    await createRoom(page, { roomName: `Phone agent ${mark()}` });
    const fits = async (): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    };
    const inside = async (loc: Locator): Promise<{ x: number; y: number; width: number; height: number }> => {
      const b = await boxOf(loc);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(360.5);
      return b;
    };

    // The way to the page is "AI connections" in the menu (P2-FIX-39): the board has no row of its
    // own for it any more, so the cards start higher. The item is as wide as the sheet and a
    // touch target.
    await expect(page.locator(".connect-agent")).toHaveCount(0);
    const sheet = await openRoomMenu(page);
    const connect = sheet.locator(".menu-tokens");
    await expect(connect.locator(".menu-label")).toHaveText("AI connections");
    const button = await inside(connect);
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.width).toBeGreaterThanOrEqual(300);
    await fits();

    await connect.tap();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}\/tokens$/);
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app");
    await inside(page.locator(".ai-access fieldset"));
    await fits();

    // A local token for another program: its settings stand inside the screen.
    await openWay(page, "Private", "other");
    await page.fill(".token-name-input", `Phone agent ${mark()}`);
    await page.locator(".token-create").tap();
    await expect(page.locator(".token-once-title")).toHaveText("Copy your token now");
    const token = await page.locator(".token-value").inputValue();
    await expect(page.locator(".token-once .token-snippet")).toHaveCount(1);
    await waitForStoredChanges(page);
    for (const box of await page.locator(".token-once .token-snippet-text").all()) await inside(box);
    await fits();
    // The token's line of the JSON config wraps under its own start, not at the edge of the box.
    const line = await page.evaluate((value) => {
      const lines = Array.from(document.querySelectorAll<HTMLElement>(".token-snippet-line"));
      const el = lines.filter((l) => (l.textContent ?? "").trim() === `"KANISHED_TOKEN": "${value}"`).pop();
      if (el === undefined) throw new Error("no line with the token");
      const text = el.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, text.data.length - text.data.trimStart().length);
      range.setEnd(text, text.data.trimEnd().length);
      const rows = new Map<number, number>();
      for (const r of Array.from(range.getClientRects())) {
        if (r.width === 0) continue;
        const y = Math.round(r.top);
        rows.set(y, Math.min(rows.get(y) ?? Infinity, r.left));
      }
      return { box: el.getBoundingClientRect().left, rows: Array.from(rows.values()) };
    }, token);
    expect(line.rows.length).toBeGreaterThanOrEqual(3);
    const first = line.rows[0] ?? 0;
    expect(first - line.box).toBeGreaterThan(30);
    for (const left of line.rows) expect(Math.abs(left - first)).toBeLessThan(1.5);

    // The arrow back to the board asks; the question and its two buttons fit, and both are touch targets.
    await page.locator(".all-rooms-button").tap();
    const dialog = page.locator(".dialog", { hasText: "Did you copy the token?" });
    await expect(dialog.locator(".dialog-body p")).toHaveText("It is not shown again.");
    await inside(dialog);
    for (const b of await dialog.locator(".dialog-actions button").all()) {
      const box = await inside(b);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await expect(dialog.locator(".dialog-actions button")).toHaveText(["Go back to the token", "Leave"]);
    await fits();
    await dialog.locator(".dialog-cancel").tap();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".token-value")).toHaveValue(token);

    // The phone's Back button asks too; Leave returns to the board and the menu's button.
    await back(page, 0);
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/tokens$/);
    await dialog.locator(".dialog-confirm").tap();
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}$/);
    await expect(page.locator(".header-menu-button")).toBeFocused();
    await fits();
  });
});

// The phone bar (P2-FIX-39): Filters and Sort live in the menu, and the menu of the column in
// view stands at the end of the tab row.
test.describe("the phone bar (P2-FIX-39)", () => {
  test("Sort is a sheet of the menu, and the menu says which order and how many filters are on", async ({ page }) => {
    await createRoom(page);
    const low = `Low ${mark()}`;
    const urgent = `Urgent ${mark()}`;
    await addCard(page, "To do", low);
    await addCard(page, "To do", urgent);
    await page.locator(".card", { hasText: urgent }).first().click();
    await page.selectOption(".priority-select", "urgent");
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await waitForStoredChanges(page);
    const titles = page.locator("section.column").first().locator(".card .card-title");
    await expect(titles).toHaveText([low, urgent]);

    // The menu names the order in use and says that no filter is on.
    let sheet = await openRoomMenu(page);
    await expect(sheet.locator(".menu-sort .menu-meta")).toHaveText("Manual order");
    await expect(sheet.locator(".menu-filters .menu-meta")).toHaveText("None");

    // Sort opens a sheet with the three orders; the one in use is ticked.
    await sheet.locator(".menu-sort").click();
    const sort = page.getByRole("menu", { name: "Sort cards" });
    await expect(sort).toBeVisible();
    const orders = sort.getByRole("menuitemradio");
    await expect(orders).toHaveText(["Manual order", "Priority", "Due date"]);
    await expect(orders.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(orders.nth(1)).toHaveAttribute("aria-checked", "false");
    for (const box of await orders.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) {
      expect(box).toBeGreaterThanOrEqual(44);
    }
    await orders.nth(1).click();
    await expect(sort).toHaveCount(0);
    await expect(page.locator(".header-menu-button")).toBeFocused();
    await expect(titles).toHaveText([urgent, low]);

    // A filter: the sheet opens from the menu, the board says how many cards it shows, and the
    // menu counts the filter.
    await roomMenu(page, "filters");
    await page.fill(".filter-sheet .filter-search", "Urgent");
    await page.click(".filter-sheet-done");
    await expect(page.locator(".filter-sheet")).toBeHidden();
    await expect(titles).toHaveText([urgent]);
    await expect(page.locator(".filter-bar .filter-status")).toBeVisible();
    await expect(page.locator(".filter-bar .filter-status")).toContainText("1 of 2");
    sheet = await openRoomMenu(page);
    await expect(sheet.locator(".menu-sort .menu-meta")).toHaveText("Priority");
    await expect(sheet.locator(".menu-filters .menu-meta")).toHaveText("1 on");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  });

  test("the menu is a sheet at the bottom that a tap beside it closes; the column menu follows the column in view", async ({ page }) => {
    await createRoom(page);
    const button = page.locator(".header-menu-button");
    await expect(button).toHaveAttribute("aria-haspopup", "menu");
    await expect(button).toHaveAttribute("aria-expanded", "false");
    const sheet = await openRoomMenu(page);
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(sheet).toHaveAttribute("role", "menu");
    const box = await boxOf(sheet);
    expect(Math.round(box.x)).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360.5);
    expect(box.y + box.height).toBeGreaterThan(740 - 24); // it stands at the bottom of the screen
    // The first item has the focus; the arrow keys move through the items.
    await expect(sheet.locator(".menu-people")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(sheet.locator(".menu-labels")).toBeFocused();
    // A tap on the dimmed page above the sheet closes it and presses nothing under it.
    await page.touchscreen.tap(180, Math.max(4, box.y / 2));
    await expect(sheet).toHaveCount(0);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".side-panel, .dialog, .card-panel")).toHaveCount(0);

    // The button at the end of the tab row opens the menu of the column in view.
    const tabMenu = page.locator(".column-tabs-menu");
    await expect(tabMenu).toHaveAttribute("aria-label", "Column actions for To do");
    await page.locator(".column-tab", { hasText: "Doing" }).click();
    await expect(page.locator(".column-tab", { hasText: "Doing" })).toHaveAttribute("aria-current", "true");
    await expect(tabMenu).toHaveAttribute("aria-label", "Column actions for Doing");
    const tabBox = await boxOf(tabMenu);
    expect(tabBox.width).toBeGreaterThanOrEqual(44);
    expect(tabBox.height).toBeGreaterThanOrEqual(44);
    expect(tabBox.x + tabBox.width).toBeLessThanOrEqual(360.5);
    await tabMenu.click();
    await expect(page.locator(".menu .menu-item", { hasText: "Rename" }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".menu")).toHaveCount(0);
    await expect(tabMenu).toBeFocused();
  });
});

// P2-FIX-53: the filter sheet holds every choice itself, the board says what narrows or sorts it,
// and the arrow in the bar goes one step back.
test.describe("filters, sort and the way back (P2-FIX-53)", () => {
  // focusIn says which part of the page has the focus.
  const focusIn = (page: Page): Promise<string> =>
    page.evaluate(() => {
      const el = document.activeElement;
      if (el === null || el === document.body) return "body";
      return el.closest(".filter-sheet") !== null ? "sheet" : (el.className || el.tagName);
    });

  test("the filter sheet: no keyboard, chips instead of popups, Tab stays inside, the last button counts", async ({ page }) => {
    await createRoom(page);
    const one = `One ${mark()}`;
    await addCard(page, "To do", one);
    await addCard(page, "To do", `Two ${mark()}`);
    await page.locator(".card", { hasText: one }).first().click();
    await page.selectOption(".priority-select", "urgent");
    await page.click(".card-panel-close");
    await waitForStoredChanges(page);

    await roomMenu(page, "filters");
    const sheet = page.locator(".filter-sheet");
    await expect(sheet.locator("h2")).toHaveText("Filters");
    await expect(sheet.locator(".filter-sheet-close")).toBeFocused();
    await expect(sheet.locator(".filter-sheet-done")).toHaveText("Show 2 cards");
    await expect(sheet.locator(".filter-sheet-clear")).toBeDisabled();
    // Every control is a touch target inside the screen.
    const small = await sheet.locator("button, input").evaluateAll((els) =>
      els
        .map((el) => ({ name: el.textContent, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width < 44 || r.height < 44 || r.left < 0 || r.right > 360.5)
        .map(({ name }) => name),
    );
    expect(small).toEqual([]);

    await sheet.getByRole("button", { name: "Urgent", exact: true }).tap();
    await expect(sheet.getByRole("button", { name: "Urgent", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".menu")).toHaveCount(0);
    await expect(sheet.locator(".filter-sheet-done")).toHaveText("Show 1 card");

    // Tab goes round inside the sheet, in both directions.
    for (let i = 0; i < 24; i++) {
      await page.keyboard.press(i < 20 ? "Tab" : "Shift+Tab");
      expect(await focusIn(page)).toBe("sheet");
    }

    // On a short screen (an open keyboard) the head and the last button stay in view.
    await page.setViewportSize({ width: 360, height: 420 });
    await sheet.getByRole("button", { name: "Not blocked", exact: true }).scrollIntoViewIfNeeded();
    const [head, foot] = await Promise.all([boxOf(sheet.locator(".filter-sheet-head")), boxOf(sheet.locator(".filter-sheet-done"))]);
    expect(Math.round(head.y)).toBe(0);
    expect(foot.y + foot.height).toBeLessThanOrEqual(420.5);
    await page.setViewportSize({ width: 360, height: 740 });

    await sheet.locator(".filter-sheet-done").tap();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator(".header-menu-button")).toBeFocused();
  });

  test("Labels and Filters stay where they are when a button of the head or of the lower edge takes the focus", async ({ page }) => {
    await createRoom(page);
    await roomMenu(page, "labels");
    for (let i = 1; i <= 4; i++) {
      await page.fill(".labels-panel .label-new .label-name-input", `Label ${i}`);
      await page.click(".labels-panel .label-create");
      await expect(page.locator(".labels-panel .label-row")).toHaveCount(i);
    }
    await page.setViewportSize({ width: 360, height: 360 });
    await waitForStoredChanges(page);
    expect(await movedByFocus(page, ".side-panel", 90, page.locator(".labels-close"))).toBeLessThan(1);
    await page.locator(".labels-close").tap();
    await roomMenu(page, "filters");
    for (const button of [".filter-sheet-done", ".filter-sheet-close"]) {
      expect(await movedByFocus(page, ".filter-sheet", 90, page.locator(button)), button).toBeLessThan(1);
    }
  });

  test("the longest names stay inside the filter sheet, and Escape on a question over it leaves it open", async ({ page }) => {
    // 40 characters without a space, the longest name a label or a member can have.
    const wide = (letter: string): string => `${mark()}`.padEnd(40, letter);
    const { roomName } = await createRoom(page, { displayName: wide("M") });
    await roomMenu(page, "labels");
    for (const name of [wide("W"), "A label name with many words, 40 letters"]) {
      await page.fill(".labels-panel .label-new .label-name-input", name);
      await page.click(".labels-panel .label-create");
      await expect(page.locator(".labels-panel .label-row", { hasText: name })).toBeVisible();
    }
    await page.click(".labels-close");
    await waitForStoredChanges(page);
    // Through the list of rooms, so that the browser's Back stays inside the app.
    await page.click(".all-rooms-button");
    await page.locator("a, button").filter({ hasText: roomName }).first().click();
    await openBoard(page);

    await roomMenu(page, "filters");
    const sheet = page.locator(".filter-sheet");
    await expect(sheet.locator(".filter-chip .label-chip")).toHaveCount(2);
    expect(await sheet.evaluate((el) => [el.scrollWidth - el.clientWidth, Math.round(el.getBoundingClientRect().width)])).toEqual([0, 360]);
    const outside = await sheet.locator(".filter-chip").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().right > 348.5).length);
    expect(outside).toBe(0);
    // A name with words is readable in full.
    const words = sheet.locator(".label-chip", { hasText: "many words" });
    expect(await words.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await sheet.locator(".filter-sheet-close").tap();

    // A change that the server does not answer: a step over the sheet to the start page asks.
    await page.route(/\/events/, (route) => (route.request().method() === "POST" ? undefined : route.continue()));
    await addCard(page, "To do", `Held ${mark()}`, "without waiting");
    await roomMenu(page, "filters");
    await backOverLayers(page, 1);
    const question = page.locator(".dialog", { hasText: "Leave this room?" });
    await expect(question).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(sheet.locator(".filter-sheet-close")).toBeFocused();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("one line on the board says what is filtered and sorted, with Edit, Clear and Reset", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Plain ${mark()}`);
    await waitForStoredChanges(page);
    await expect(page.locator(".filter-edit")).toBeHidden();
    await expect(page.locator(".sort-bar")).toHaveCount(0);

    await roomMenu(page, "sort");
    const sort = page.getByRole("menu", { name: "Sort cards" });
    await expect(sort.locator(".menu-head")).toHaveText("Sort cards");
    await expect(sort.locator(".menu-head")).toBeVisible();
    await sort.getByRole("menuitemradio", { name: "Due date" }).tap();
    await roomMenu(page, "filters");
    await page.locator(".filter-sheet").getByRole("button", { name: "Urgent", exact: true }).tap();
    await page.locator(".filter-sheet-close").tap();

    await expect(page.locator(".filter-status")).toHaveText("No cards match");
    await expect(page.locator(".filter-note")).toHaveText("Sorted by due date");
    // Each is one line with buttons a finger can hit.
    for (const bar of [".filter-bar", ".sort-bar"]) {
      const box = await boxOf(page.locator(bar));
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeLessThanOrEqual(48);
      expect(box.x + box.width).toBeLessThanOrEqual(360.5);
    }
    for (const button of [".filter-edit", ".filter-line-clear", ".sort-reset"]) {
      const box = await boxOf(page.locator(button));
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }

    await page.locator(".filter-edit").tap();
    await expect(page.locator(".filter-sheet")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".filter-edit")).toBeFocused();
    await page.locator(".filter-line-clear").tap();
    await expect(page.locator(".filter-status")).toHaveText("");
    await expect(page.locator(".filter-line-clear")).toBeHidden();
    await expect(page.locator(".card")).toHaveCount(1);
    await expect(page.locator(".header-menu-button")).toBeFocused();
    await page.locator(".sort-reset").tap();
    await expect(page.locator(".sort-bar")).toHaveCount(0);
    await expect(page.locator(".header-menu-button")).toBeFocused();
  });

  test("the arrow leads from API tokens to the board; Back closes the filter sheet and stays", async ({ page }) => {
    await createRoom(page);
    await addCard(page, "To do", `Under ${mark()}`);
    await waitForStoredChanges(page);
    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toBeFocused();
    await expect(page.locator(".tokens-back")).toBeHidden(); // one way back
    const arrow = page.getByRole("button", { name: "Back to board", exact: true });
    await expect(arrow).toHaveCount(1);
    await arrow.tap();
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}$/);
    await expect(page.getByRole("button", { name: "Rooms", exact: true })).toBeVisible();

    await roomMenu(page, "filters");
    await expect(page.locator(".filter-sheet")).toBeVisible();
    await back(page, 1);
    await expect(page.locator(".filter-sheet")).toHaveCount(0);
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page).toHaveURL(/\/r\/[A-Za-z0-9_-]{22}$/);
    expect(await focusIn(page)).not.toBe("body");
  });
});

test.describe("what a phone shows stays true and stays in place (P3-FIX-09)", () => {
  test("the column in view stays in view when somebody deletes one before it", async ({ page, browser }) => {
    const { edit } = await createRoom(page, { roomName: `Anchor ${mark()}` });
    await addCard(page, "To do", `Kept ${mark()}`);
    await waitForStoredChanges(page);
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    try {
      const bo = await context.newPage();
      await openAndJoin(bo, edit, `Bo ${mark()}`);
      const tab = page.locator(".column-tab", { hasText: "Done" });
      const column = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Done" }) });
      const board = await boxOf(page.locator("main.board"));
      await tab.tap();
      await expect.poll(async () => Math.round((await boxOf(column)).x)).toBe(Math.round(board.x));
      const deleteColumn = async (name: string): Promise<void> => {
        await bo.locator("section.column", { has: bo.locator(".column-title", { hasText: name }) }).locator(".column-menu").click();
        await bo.locator(".menu-item", { hasText: "Delete" }).click();
      };
      await deleteColumn("Doing");
      await expect(page.locator(".column-tab")).toHaveCount(2);
      await expect.poll(async () => Math.round((await boxOf(column)).x)).toBe(Math.round(board.x));
      await expect(tab).toHaveAttribute("aria-current", "true");
      await expectOnTop(column.locator(".add-card"));
    } finally {
      await context.close();
    }
  });

  test("the place in view stays in view when somebody adds or moves a column before it", async ({ page, browser }) => {
    const { edit } = await createRoom(page, { roomName: `Places ${mark()}` });
    await waitForStoredChanges(page);
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    try {
      const bo = await context.newPage();
      await openAndJoin(bo, edit, `Bo ${mark()}`);
      const add = async (name: string): Promise<void> => {
        await bo.locator(".add-column-button").click();
        await bo.locator(".add-column-input").fill(name);
        await bo.locator(".add-column-submit").click();
        await bo.locator(".add-column-cancel").click();
        await expect(page.locator(".column-tab", { hasText: name })).toHaveCount(1);
      };
      const board = Math.round((await boxOf(page.locator("main.board"))).x);
      const at = (place: Locator) => expect.poll(async () => Math.round((await boxOf(place)).x));

      // The last page of the board, with a name being typed for a new column.
      await page.locator("main.board").evaluate((el) => (el.scrollLeft = el.scrollWidth));
      await page.locator(".add-column-button").tap();
      const typed = page.locator(".add-column-input");
      await typed.fill("Typed name");
      await at(page.locator(".add-column")).toBe(board);
      const added = `Added ${mark()}`;
      await add(added);
      await at(page.locator(".add-column")).toBe(board);
      await expect(typed).toBeFocused();
      await expect(typed).toHaveValue("Typed name");

      // Done, while the new column comes in front of it.
      const done = page.locator("section.column", { has: page.locator(".column-title", { hasText: "Done" }) });
      await page.locator(".column-tab", { hasText: "Done" }).tap();
      await at(done).toBe(board);
      await bo.locator("section.column", { has: bo.locator(".column-title", { hasText: added }) }).locator(".column-menu").click();
      await bo.locator(".menu-item", { hasText: "Move left" }).click();
      await expect(page.locator(".column-tab").nth(2)).toContainText(added);
      await at(done).toBe(board);
      await expect(page.locator(".column-tab", { hasText: "Done" })).toHaveAttribute("aria-current", "true");
    } finally {
      await context.close();
    }
  });

  test("the open Assign list does not move under the finger and is not under the bar at the bottom", async ({ page, browser }) => {
    const { edit } = await createRoom(page, { roomName: `Assign ${mark()}` });
    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    const people = ["Bo", "Carla", "Dan"].map((name) => `${name} ${mark()}`);
    for (const name of people) {
      const context = await browser.newContext();
      const other = await context.newPage();
      await openAndJoin(other, edit, name);
      await waitForStoredChanges(other);
      await context.close();
    }
    await page.locator(".card-open", { hasText: title }).tap();
    await page.locator(".assignee-assign").tap();
    const option = (name: string) => page.locator(".assignee-option", { hasText: name });
    await expect(page.locator(".assignee-option")).toHaveCount(5);
    const picker = await boxOf(page.locator(".assignee-picker"));
    const bar = await boxOf(page.locator(".card-panel-footer"));
    expect(picker.y + picker.height).toBeLessThanOrEqual(bar.y);
    // Every tap goes to the place where the name was before the first one.
    const places = await Promise.all(people.map((name) => boxOf(option(name))));
    for (const [i, name] of people.entries()) {
      const at = places[i] ?? picker;
      await page.touchscreen.tap(at.x + 20, at.y + at.height / 2);
      await expect(page.locator(".assignee-name", { hasText: name })).toHaveCount(1);
    }
    await waitForStoredChanges(page);
    expect(await boxOf(page.locator(".assignee-picker"))).toEqual(picker);
    await expect(page.locator(".assignee-name")).toHaveCount(3);
  });
});

test("the page behind the last column has its own tab, “+”, and a new column takes its place (P3-FIX-11)", async ({ page }) => {
  await createRoom(page);
  const add = page.getByRole("button", { name: "Add column", exact: true }).and(page.locator(".column-tab-add"));
  const board = page.locator("main.board");
  const marked = page.locator(".column-tabs [aria-current]");
  await expect(marked).toContainText("To do");
  // A finger that swipes past the last column: no column is marked, and there is none to act on.
  await board.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await expect(add).toHaveAttribute("aria-current", "true");
  await expect(marked).toHaveCount(1);
  await expect(page.locator(".column-tabs-menu")).toBeDisabled();
  await page.locator(".column-tab", { hasText: "To do" }).tap();
  await expect(marked).toContainText("To do");
  await expect(page.locator(".column-tabs-menu")).toBeEnabled();

  await add.tap();
  await expect(page.locator(".add-column-button")).toBeInViewport();
  const box = await boxOf(add);
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  await page.locator(".add-column-button").tap();
  await page.locator(".add-column-input").fill("Review");
  await page.locator(".add-column-submit").tap();
  await expect(page.locator(".column-tab", { hasText: "Review" })).toHaveCount(1);
  // The new tab pushes "+" on. It is still the marked one, so it stays in sight (P3-FIX-13).
  await expect(add).toHaveAttribute("aria-current", "true");
  await expect(add).toBeInViewport({ ratio: 1 });
});

test("owner recovery stays in reach below the board and follows the live timer", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await createRoom(page, { roomName: `Website launch and customer onboarding ${mark()}` });
  const notice = page.locator(".mobile-key");
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(notice).toContainText("Deleted in 24 hours if unused");
  await addCard(page, "To do", mark());
  await expect(notice).toContainText("Deleted in 30 days if unused");
  await notice.getByText("Save owner key").tap();
  await expect(page.locator(".owner-key-download")).toBeVisible();
  await page.locator(".dialog-cancel").tap();
  await notice.getByText("Not now").tap();
  await expect(notice).toBeHidden();
  await expect(page.locator(".header-menu-button")).toBeFocused();
  await expect((await openRoomMenu(page)).locator(".menu-owner-key")).toBeVisible();
});
