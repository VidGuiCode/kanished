// desktop-layout.spec.ts (P2-FIX-16, P2-FIX-17, desktop project):
// - The board shell gives the three default columns the full width at 1280 px without page or
//   board scroll, wraps cleanly at 768 px, and caps the shell on very wide screens.
// - Brand identity (three-column mark, local favicon, paper and forest light/dark tokens,
//   Share primary vs quiet secondary actions, distinct keyboard focus) loads cleanly with zero CSP
//   errors, and 2-line card titles + badges never clip or overlap the card actions button.
import { expect, test, type Page } from "@playwright/test";
import { addCard, baseUrl, checklistMenu, createRoom, mark, roomMenu, roomMenuLabels, waitForStoredChanges } from "./helpers";

type Fit = { page: number; inner: number; board: number; boardClient: number; app: number };

// fits reads the scroll widths: the page must not grow past the viewport and the board must not
// need its own horizontal scroll, and #app reports its shell width.
async function fits(page: Page): Promise<Fit> {
  return page.evaluate(() => {
    const board = document.querySelector("main.board");
    const app = document.getElementById("app");
    return {
      page: document.documentElement.scrollWidth,
      inner: window.innerWidth,
      board: board === null ? 0 : board.scrollWidth,
      boardClient: board === null ? 0 : board.clientWidth,
      app: app === null ? 0 : Math.round(app.getBoundingClientRect().width),
    };
  });
}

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

test.describe("desktop board layout", () => {
  test("the three default columns are fully visible at 1280 px, empty and with cards, and the shell caps on a wide screen", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRoom(page);
    await expect(page.locator("main.board")).toBeVisible();

    // Empty default board: the page never scrolls and the board does not scroll inside itself.
    let fit = await fits(page);
    expect(fit.page).toBeLessThanOrEqual(fit.inner);
    expect(fit.board).toBeLessThanOrEqual(fit.boardClient);

    // All three default columns and the Add column affordance sit fully inside the viewport.
    const inView = async (): Promise<string[]> =>
      page.evaluate(() => {
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll<HTMLElement>("section.column, .add-column"))) {
          const r = el.getBoundingClientRect();
          if (r.x < 0 || r.x + r.width > window.innerWidth + 0.5) {
            out.push(`${el.className}: ${Math.round(r.x)}+${Math.round(r.width)}`);
          }
        }
        return out;
      });
    expect(await inView()).toEqual([]);
    await expect.poll(() => page.locator(".add-column-button").boundingBox()).not.toBeNull();

    // A card on every column changes no proportion.
    const title = `Fit ${mark()}`;
    await addCard(page, "To do", title);
    await addCard(page, "Doing", `${title} two`);
    await addCard(page, "Done", `${title} three`);
    fit = await fits(page);
    expect(fit.page).toBeLessThanOrEqual(fit.inner);
    expect(fit.board).toBeLessThanOrEqual(fit.boardClient);
    expect(await inView()).toEqual([]);

    // At 768 px tablet width, header and filter bar wrap without horizontal page overflow; board
    // overflow stays contained inside main.board.
    await page.setViewportSize({ width: 768, height: 900 });
    fit = await fits(page);
    expect(fit.page).toBeLessThanOrEqual(fit.inner);
    expect(fit.board).toBeGreaterThanOrEqual(fit.boardClient);

    // On a very wide screen the shell caps instead of stretching: #app stays narrower than the
    // viewport, and the page still does not scroll.
    await page.setViewportSize({ width: 1920, height: 1080 });
    fit = await fits(page);
    expect(fit.page).toBeLessThanOrEqual(fit.inner);
    expect(fit.app).toBeLessThan(1920);
  });

  test("visual identity, local favicon, themes, card badges without clipping/overlap, and roles (P2-FIX-17)", async ({ page, browser }) => {
    const pageErrors: string[] = [];
    const cspErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${baseUrl()}/`);

    // Local favicon served cleanly with image/svg+xml and zero CSP errors.
    const fav = await page.request.get(`${baseUrl()}/favicon.svg`);
    expect(fav.status()).toBe(200);
    expect(fav.headers()["content-type"]).toContain("image/svg+xml");
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/favicon.svg");

    // Start page identity: three-column mark, wordmark, framed create form.
    await expect(page.locator(".start-brand svg.brand-mark")).toBeVisible();
    await expect(page.locator(".start-brand h1")).toHaveText("Kanished");
    await expect(page.locator("form.start-form")).toBeVisible();

    const { edit, view } = await createRoom(page, `Identity ${mark()}`, "Samira");
    await expect(page.locator(".all-rooms-button svg.brand-mark")).toBeVisible();
    await expect(page.locator(".key-chip-open")).toBeVisible();

    // Surface distinction, action hierarchy and distinct keyboard focus ring in light and dark themes.
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const bg = await tokenColour(page, "--bg");
      const surface = await tokenColour(page, "--surface");
      const raised = await tokenColour(page, "--bg-raised");
      const accent = await tokenColour(page, "--accent");
      const focus = await tokenColour(page, "--focus");
      expect(bg).not.toBe(surface);
      expect(surface).not.toBe(raised);
      expect(focus).not.toBe(accent);

      await expect
        .poll(() => page.locator(".share-button").evaluate((el) => getComputedStyle(el).backgroundColor))
        .toBe(accent);
      // Share is the one accent button of the bar: the Room button beside it is a quiet one.
      const roomBg = await page.locator(".room-menu-button").evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(roomBg).not.toBe(accent);
    }
    await page.emulateMedia({ colorScheme: "light" });

    // Keyboard focus ring uses the distinct --focus colour (not --accent).
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const focusCheck = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (el === null) return null;
      const probe = document.createElement("span");
      document.body.append(probe);
      probe.style.color = getComputedStyle(document.documentElement).getPropertyValue("--focus").trim();
      const focusColor = getComputedStyle(probe).color;
      probe.remove();
      return {
        tag: el.tagName,
        outlineStyle: getComputedStyle(el).outlineStyle,
        outlineColor: getComputedStyle(el).outlineColor,
        focusColor,
      };
    });
    expect(focusCheck).not.toBeNull();
    expect(focusCheck?.outlineStyle).toBe("solid");
    expect(focusCheck?.outlineColor).toBe(focusCheck?.focusColor);

    // 2-line card title + badges never clip or overlap the card actions button at 1280 px.
    const longTitle = `Replace legacy webhook parser with streaming decoder for encrypted boards ${mark()}`;
    await addCard(page, "To do", longTitle);
    await page.locator(".card", { hasText: mark() }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.selectOption(".priority-select", "high");
    await page.fill('input[aria-label="Due date"]', "2026-12-01");
    await page.fill(".checklist-add-input", "Add decoder test");
    await page.click(".checklist-add-button");
    await expect(page.locator(".checklist-item")).toHaveCount(1);
    await page.click(".card-panel-close");
    await expect(page.locator(".card-panel")).toHaveCount(0);

    const cardItem = page.locator("li.card-item", { hasText: mark() }).first();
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
        return { ok: true, reason: "" };
      });
    await expect.poll(geometry).toEqual({ ok: true, reason: "" });

    // Edit and View roles keep their access boundaries and visual identity.
    const editCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const editPage = await editCtx.newPage();
    await editPage.goto(edit);
    await expect(editPage.locator(".join-brand svg.brand-mark")).toBeVisible();
    await editPage.fill("#join-name", "Tariq");
    await editPage.click('button[type="submit"]');
    await expect(editPage.locator("main.board")).toBeVisible();
    await expect(editPage.locator(".role-badge")).toHaveText("Can edit");
    // No Rename room, no Activity and no owner key for an edit link.
    expect(await roomMenuLabels(editPage)).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]);
    await expect(editPage.locator(".key-chip")).toHaveCount(0);
    await editCtx.close();

    const viewCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const viewPage = await viewCtx.newPage();
    await viewPage.goto(view);
    await expect(viewPage.locator("main.board")).toBeVisible();
    await expect(viewPage.locator(".role-badge")).toHaveText("View only");
    expect(await roomMenuLabels(viewPage)).toEqual(["People", "Labels", "Archived", "Export…"]);
    await expect(viewPage.locator(".add-card")).toHaveCount(0);
    await expect(viewPage.locator(".card-actions")).toHaveCount(0);
    await viewCtx.close();

    expect(pageErrors).toEqual([]);
    expect(cspErrors).toEqual([]);
  });
});

// Layout polish at 1280 px (P2-FIX-24): label rows on one line, a name that is not squeezed, a skip
// link that shows nothing until it has the focus, and a checklist editor that stacks.
test.describe("panel layout polish (P2-FIX-24)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("the skip link is fully above the page until it takes the focus", async ({ page }) => {
    await createRoom(page);
    const skip = page.locator(".skip-link");
    await expect(skip).toHaveText("Skip to board");
    // Not one pixel shows: its bottom edge is above the top of the page.
    const hidden = await skip.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return Math.round(r.y + r.height);
    });
    expect(hidden).toBeLessThanOrEqual(0);

    await skip.focus();
    await expect
      .poll(() =>
        skip.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y) };
        }),
      )
      .toEqual({ x: 12, y: 12 });
  });

  test("Labels rows stay on one line, and “(you)” stays with the name in People", async ({ page }) => {
    const { displayName } = await createRoom(page, { displayName: `Ana ${mark()}` });
    await roomMenu(page, "labels");
    await expect(page.locator(".labels-panel")).toBeVisible();
    // The longest label name allowed (40 characters) and a short one.
    const long = `Long ${mark()} ${"x".repeat(40)}`.slice(0, 40);
    for (const name of [`Bug ${mark()}`, long]) {
      await page.fill(".labels-panel .label-name-input", name);
      await page.click(".labels-panel .label-create");
      await expect(page.locator(".labels-panel .label-chip", { hasText: name })).toBeVisible();
    }

    // Per row: how many different lines chip, count and the menu button sit on.
    const linesPerRow = async (): Promise<number[]> =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll(".labels-panel .label-row")).map((row) => {
          const ys = Array.from(row.querySelectorAll(".label-chip, .label-count, .label-menu-button")).map((el) => {
            const r = el.getBoundingClientRect();
            return Math.round((r.y + r.height / 2) / 4);
          });
          return ys.length === 3 ? new Set(ys).size : -1;
        }),
      );
    await expect.poll(linesPerRow).toEqual([1, 1]);
    await page.keyboard.press("Escape");

    // People: the own name with "(you)" is one line of text, whatever the button needs.
    await roomMenu(page, "people");
    const own = page.locator(".members-panel .member-name").first();
    await expect(own).toHaveText(`${displayName} (you)`);
    await waitForStoredChanges(page);
    const oneLine = await own.evaluate((el) => {
      const probe = document.createElement("span");
      probe.textContent = "x";
      el.append(probe);
      const line = probe.getBoundingClientRect().height;
      probe.remove();
      return Math.round(el.getBoundingClientRect().height / line);
    });
    expect(oneLine).toBe(1);
    // The button is inside the panel.
    const inside = await page.evaluate(() => {
      const panel = document.querySelector(".members-panel")?.getBoundingClientRect();
      const button = document.querySelector(".member-rename")?.getBoundingClientRect();
      return panel !== undefined && button !== undefined && button.right <= panel.right && button.left >= panel.left;
    });
    expect(inside).toBe(true);
    await page.locator('main.board[data-pending="0"]').waitFor({ state: "attached" });
  });

  test("the checklist item editor is as wide as its section, with the error and Save / Cancel below", async ({ page }) => {
    await createRoom(page);
    const title = `Checklist ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).first().click();
    await expect(page.locator(".card-panel")).toBeVisible();
    await page.fill(".checklist-add-input", "first item");
    await page.click(".checklist-add-button");
    await expect(page.locator(".checklist-item", { hasText: "first item" })).toBeVisible();

    await checklistMenu(page, "first item", "Edit");
    await page.fill(".checklist-edit-input", "");
    await page.click(".checklist-edit-save");
    await expect(page.locator(".checklist-item .field-error")).toHaveText("Enter some text.");

    await waitForStoredChanges(page);
    const layout = await page.evaluate(() => {
      const box = (sel: string): DOMRect => {
        const el = document.querySelector(sel);
        if (el === null) throw new Error(`no ${sel}`);
        return el.getBoundingClientRect();
      };
      const list = box(".checklist-items");
      const input = box(".checklist-edit-input");
      const error = box(".checklist-item .field-error");
      const save = box(".checklist-edit-save");
      const cancel = box(".checklist-edit-cancel");
      return {
        fullWidth: Math.round(input.width) === Math.round(list.width),
        errorBelowInput: error.top >= input.bottom,
        saveBelowError: save.top >= error.bottom,
        cancelNextToSave: Math.abs(cancel.top - save.top) <= 1 && cancel.left > save.right,
      };
    });
    expect(layout).toEqual({ fullWidth: true, errorBelowInput: true, saveBelowError: true, cancelNextToSave: true });
    await page.locator('main.board[data-pending="0"]').waitFor({ state: "attached" });
  });
});

// The Move dialog at 1280 px with long titles and a long column name (P2-FIX-33): a select is as
// wide as its longest option unless the stylesheet holds it, so the fields are measured here.
test.describe("dialog fields fit (P2-FIX-33)", () => {
  test("no field of the Move dialog is wider than the dialog", async ({ page }) => {
    await createRoom(page);
    const longColumn = "Waiting for the legal team and the design agency to review";
    const column = page.locator("section.column").nth(1);
    await column.locator(".column-menu").click();
    await page.locator(".menu .menu-item", { hasText: "Rename" }).first().click();
    await page.locator(".column-rename").fill(longColumn);
    await page.locator(".column-rename").press("Enter");
    await expect(column.locator(".column-title")).toHaveText(longColumn);
    const long = `Write the launch post for the new website and check every legal page twice before it goes live ${"again ".repeat(8)}`.trim();
    const first = `${long} ${mark()}`;
    await addCard(page, "To do", first);
    await addCard(page, "To do", `${long} second ${mark()}`);
    await addCard(page, "To do", `${long} third ${mark()}`);
    await page.locator(".card", { hasText: first }).first().click();
    await page.locator(".card-panel .card-panel-move").click();
    await expect(page.locator(".dialog")).toBeVisible();

    const outside = (): Promise<string[]> =>
      page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(".dialog")!;
        const d = dialog.getBoundingClientRect();
        const out: string[] = [];
        if (dialog.scrollWidth > dialog.clientWidth) out.push(`the dialog scrolls sideways (${dialog.scrollWidth} > ${dialog.clientWidth})`);
        for (const el of Array.from(dialog.querySelectorAll<HTMLElement>("input, select, textarea, h2, button"))) {
          const r = el.getBoundingClientRect();
          if (r.left < d.left || r.right > d.right) out.push(`${el.classList[0] ?? el.tagName}: ${Math.round(r.left)}–${Math.round(r.right)}`);
        }
        return out;
      });
    expect(await outside()).toEqual([]);
    // A long title is cut in its option, so the open list is not wider than the screen either.
    // The options are Top, after the second card, and Bottom (after the third one).
    const options = await page.locator(".dialog select").nth(1).locator("option").allTextContents();
    expect(options).toHaveLength(3);
    expect(options[1]).toMatch(/^After “.{60}…”$/u);
    await page.locator(".dialog select").nth(0).selectOption({ label: longColumn });
    expect(await outside()).toEqual([]);
    await page.click(".dialog-cancel");
  });
});

test("the start page pairs the introduction with the form and stacks them on phones", async ({ page }) => {
  await page.goto(baseUrl());
  await expect(page.locator(".start-form")).toBeVisible();
  for (const width of [1280, 840, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const lead = await page.locator(".start-lead").boundingBox();
    const form = await page.locator(".start-form").boundingBox();
    if (!lead || !form) throw new Error("Missing introduction or room form");
    if (width >= 840) {
      expect(lead.x + lead.width).toBeLessThan(form.x);
      expect(form.y).toBeLessThan(lead.y + lead.height);
    } else {
      expect(lead.y + lead.height).toBeLessThan(form.y);
    }
    expect((await fits(page)).page).toBe(width);
  }
});

test("short windows keep two cards in view and let the toolbar scroll away", async ({ page }) => {
  await createRoom(page, { roomName: `Website launch and customer onboarding ${mark()}` });
  await addCard(page, "To do", `Review ${mark()}`);
  await addCard(page, "To do", `Publish ${mark()}`);
  await page.locator(".add-card-cancel").click();
  for (const width of [640, 641, 740, 844]) {
    await page.setViewportSize({ width, height: 360 });
    await expect(page.locator(".card").nth(1)).toBeInViewport({ ratio: 1 });
    if (width > 640) await expect(page.locator(".board-header")).toHaveCSS("position", "static");
  }
});
