// look.spec.ts (P3-FIX-11): what only a browser with the real stylesheet can show about the look of the
// pages: the colours of the columns, long words, the join page, wide windows and a filter bar that
// stays where it is.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, boxOf, card, createRoom, openAndJoin, roomMenu, waitForStoredChanges } from "./helpers";

const LONG = "w".repeat(150);

const column = (page: Page, title: string): Locator =>
  page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) }).first();

async function addColumns(page: Page, ...titles: string[]): Promise<void> {
  const input = page.locator(".add-column-input");
  await page.locator(".add-column-button").click();
  for (const title of titles) {
    await input.fill(title);
    await input.press("Enter");
    await expect(column(page, title)).toHaveCount(1);
  }
  await input.press("Escape");
  await waitForStoredChanges(page);
}

// papers is the colour of every column's swatch, by its title.
const papers = (page: Page): Promise<Record<string, string>> =>
  page.locator("section.column").evaluateAll((els) =>
    Object.fromEntries(
      els.map((el) => [
        el.querySelector(".column-title")?.textContent ?? "",
        getComputedStyle(el.querySelector(".column-header") as Element, "::before").backgroundColor,
      ]),
    ),
  );

// tooWide lists the texts and the buttons that reach over the right edge of root's content.
const tooWide = (root: Locator): Promise<string[]> =>
  root.evaluate((el) => {
    const box = getComputedStyle(el);
    // A host is cut with an ellipsis. Quiet buttons and rows reach 8 px into the padding on purpose.
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth - parseFloat(box.paddingRight) + 8.5;
    const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const out: string[] = [];
    for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const right = range.getBoundingClientRect().right;
      if (right > edge && node.parentElement?.closest(".sr-only, option, .link-host") === null) out.push(`${node.parentElement.className}: ${String(right - edge)}`);
    }
    return out;
  });

test("a column keeps its colour, whatever happens to it and to the others", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await createRoom(page);
  await addColumns(page, "Review", "Waiting");
  const before = await papers(page);
  expect(new Set(Object.values(before)).size).toBe(5);

  await column(page, "Waiting").locator(".column-menu").click();
  await page.locator(".menu .menu-item", { hasText: "Move left" }).click();
  await expect(page.locator(".column-title")).toHaveText(["To do", "Doing", "Done", "Waiting", "Review"]);
  expect(await papers(page)).toEqual(before);

  // Five open columns share four papers. The green one is for finished cards: a column that is ticked as
  // Done has it too, and no other column changes with that, nor when one is deleted.
  await addColumns(page, "Ideas");
  const five = await papers(page);
  expect(five).toEqual({ ...before, Ideas: five.Ideas });
  await column(page, "Doing").locator(".column-menu").click();
  await page.locator(".menu .menu-item", { hasText: "Done column" }).click();
  await page.keyboard.press("Escape");
  await expect.poll(async () => await papers(page)).toEqual({ ...five, Doing: before.Done });
  await column(page, "Waiting").locator(".column-menu").click();
  await page.locator(".menu .menu-item", { hasText: "Delete" }).click();
  await expect(column(page, "Waiting")).toHaveCount(0);
  expect({ ...(await papers(page)), Waiting: five.Waiting }).toEqual({ ...five, Doing: before.Done });
});

for (const [name, viewport] of [["a desktop", { width: 1280, height: 800 }], ["a phone", { width: 390, height: 844 }]] as const) {
  test(`long words wrap everywhere in a card on ${name}`, async ({ page }) => {
    await createRoom(page);
    await addColumns(page, LONG.slice(0, 60));
    await addCard(page, LONG.slice(0, 60), `Blocker ${LONG}`);
    await addCard(page, "To do", `Long ${LONG}`);
    await page.setViewportSize(viewport);
    await card(page, `Long ${LONG}`).click();
    const panel = page.locator(".card-panel");

    await panel.locator(".card-panel-add-desc").click();
    await panel.locator(".card-panel-desc-input").fill(`https://example.com/${LONG}\n\n- ${LONG}\n\n> ${LONG}\n\n# ${LONG}`);
    await panel.locator(".card-panel-save").click();
    await expect(panel.locator(".md a")).toHaveCount(1);
    await panel.locator(".checklist-add-input").fill(LONG);
    await panel.locator(".checklist-add-input").press("Enter");
    await expect(panel.locator(".checklist-item")).toHaveCount(1);
    await panel.locator(".link-open").click();
    await panel.locator(".link-url-input").fill(`https://${"host.".repeat(12)}example.com/${LONG}`);
    await panel.locator(".link-title-input").fill(LONG.slice(0, 80));
    await panel.locator(".link-add-button").click();
    await expect(panel.locator(".link-item")).toHaveCount(1);
    await panel.locator(".comment-add-input").fill(`${LONG} https://example.com/${LONG}`);
    await panel.locator(".comment-add-button").click();
    await expect(panel.locator(".comment")).toHaveCount(1);

    await panel.getByRole("button", { name: "Add blocker" }).click();
    await panel.locator(".dep-option").first().click();
    await expect(panel.locator(".dep-item")).toHaveCount(1);
    expect(await tooWide(panel)).toEqual([]);
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
}

test("the join page is one calm column in the middle, and says what Kanished is", async ({ page, browser }) => {
  const { edit } = await createRoom(page, { roomName: "Website relaunch" });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const guest = await context.newPage();
    await guest.goto(edit);
    const form = await boxOf(guest.locator(".start-form"));
    expect(Math.abs(form.x + form.width / 2 - 640)).toBeLessThan(2);
    const heading = guest.locator("h1");
    await expect(heading).toHaveText("Join “Website relaunch”");
    expect((await boxOf(heading)).height).toBeLessThan(50); // one line
    expect((await boxOf(heading)).y).toBeLessThan(form.y);
    await expect(guest.getByText("Kanished is a shared board for one project. You need no account.")).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a wide window shows six columns without scrolling, and keeps three together", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 });
  await createRoom(page);
  const main = page.locator("main.board");
  expect((await boxOf(main)).width).toBeLessThanOrEqual(1600);
  await addColumns(page, "Review", "Waiting", "Ideas");
  expect((await boxOf(main)).width).toBeGreaterThan(1750);
  expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 2560, height: 1000 });
  expect((await boxOf(main)).width).toBeLessThan(2230); // cards do not become stripes
});

test("the first cards stand on one line, also beside a column that is full", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 620 });
  await createRoom(page);
  for (const title of ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"]) await addCard(page, "Done", title);
  await addCard(page, "To do", "Alone");
  await column(page, "Done").locator(".cards").evaluate((el) => (el.scrollTop = 0));
  expect(await column(page, "Done").locator(".cards").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect((await boxOf(card(page, "One"))).y).toBe((await boxOf(card(page, "Alone"))).y);
  // The tag is a tick and leaves the title its room; the word is there for a screen reader.
  const title = column(page, "Done").locator(".column-title");
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const tag = column(page, "Done").locator(".column-done-tag");
  await expect(tag).toHaveText("Done");
  expect((await boxOf(tag)).width).toBeLessThan(24);
});

for (const width of [1280, 1024, 768]) {
  test(`a filter that is typed moves nothing at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await createRoom(page);
    await addCard(page, "To do", "Call the printer");
    const places = (): Promise<string[]> =>
      page.locator(".filter-search, .filter-menu-button, .filter-sort-select, .column-title, .add-column").evaluateAll((els) =>
        els.map((el) => {
          const b = el.getBoundingClientRect();
          return [b.left, b.top, b.width].map((n) => n.toFixed(1)).join(" ");
        }),
      );
    const before = await places();
    for (const [text, status, count] of [["printer", "Showing 1 of 1 cards", "1"], ["xyz", "No cards match", "0"]] as const) {
      await page.locator(".filter-search").fill(text);
      await expect(page.locator(".filter-status")).toHaveText(status);
      await expect(column(page, "To do").locator(".column-count")).toHaveText(count);
      expect(await places()).toEqual(before);
    }
    await page.locator(".filter-clear").click();
    expect(await places()).toEqual(before);
  });
}

test("a long room name wraps in the list of a tablet, and very large text cuts nothing", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await createRoom(page, { roomName: "n".repeat(60) });
  await page.locator(".all-rooms-button").click();
  const wide = (): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await expect(page.locator(".device-rooms-open")).toBeVisible();
  expect(await wide()).toBeLessThanOrEqual(0);
  const name = await boxOf(page.locator(".device-rooms-open"));
  expect(name.x + name.width).toBeLessThanOrEqual((await boxOf(page.locator(".device-rooms-remove"))).x);

  // The text size of the browser at 200 %.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await wide(), String(width)).toBeLessThanOrEqual(0);
    const heading = page.locator("h1");
    const box = await boxOf(heading);
    const right = await heading.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().right;
    });
    expect(right, String(width)).toBeLessThanOrEqual(Math.min(width, box.x + box.width) + 1);
    // The form is not beside the heading: it stands under it.
    expect((await boxOf(page.locator(".start-form"))).y).toBeGreaterThan(box.y + box.height);
  }
});

test("a card that is picked up with the keyboard shows the keys, and stays in view", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 800 });
  await createRoom(page);
  await addColumns(page, "Review");
  await addCard(page, "To do", "Move me");
  await page.locator("main.board").evaluate((el) => (el.scrollLeft = 0));
  const hint = page.locator("#board-pickup-hint");
  const hintWidth = async (): Promise<number> => (await boxOf(hint)).width;
  expect(await hintWidth()).toBeLessThan(2); // for a screen reader only
  await card(page, "Move me").focus();
  await page.keyboard.press("Space");
  expect(await hintWidth()).toBeGreaterThan(200);
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  await expect(column(page, "Review").locator(".card.is-picked")).toBeInViewport({ ratio: 0.99 });
  await expect(column(page, "Review").locator(".empty-note")).toHaveCount(0);
  await expect(column(page, "Review").locator(".column-count")).toHaveText("1");
  await page.keyboard.press("Escape");
  expect(await hintWidth()).toBeLessThan(2);

  await page.locator(".add-card-cancel").click();
  await card(page, "Move me").focus();

  // A click on another control ends the pick-up and still does what it is for.
  await page.keyboard.press("Space");
  expect(await hintWidth()).toBeGreaterThan(200);
  await column(page, "To do").locator(".add-card").click();
  await expect(page.locator(".add-card-input")).toBeVisible();
  await expect(page.locator(".card.is-picked")).toHaveCount(0);
  expect(await hintWidth()).toBeLessThan(2);
  await page.locator(".add-card-input").fill("Second");
  await page.locator(".add-card-input").press("Enter");
  await page.locator(".add-card-cancel").click();

  // The message about the card before does not lie on the line with the keys, and keeps its Undo.
  await card(page, "Second").hover();
  await column(page, "To do").locator('.card-actions[aria-label="Actions for Second"]').click();
  await page.locator(".menu .menu-item", { hasText: "Archive" }).click();
  const toast = page.locator(".toast", { hasText: "Card archived" });
  await expect(toast).toBeVisible();
  await card(page, "Move me").focus();
  await page.keyboard.press("Space");
  const line = await boxOf(hint);
  expect(line.y + line.height).toBeLessThan((await boxOf(toast)).y);
});

test("somebody who joins sees at once who is online", async ({ page, browser }) => {
  // The page that is there already never sends its message of every 20 s: what the guest sees is the
  // answer to them.
  await page.addInitScript(() => {
    for (const name of ["setTimeout", "setInterval"] as const) {
      const real = window[name].bind(window) as (run: () => void, ms?: number) => number;
      Object.assign(window, { [name]: (run: () => void, ms?: number) => (ms === 20_000 ? 0 : real(run, ms)) });
    }
  });
  const { edit } = await createRoom(page, { displayName: "Ana" });
  await waitForStoredChanges(page);
  const context = await browser.newContext();
  try {
    const guest = await context.newPage();
    await openAndJoin(guest, edit, "Bo");
    await expect(guest.locator(".people-stack-button")).toHaveAttribute("aria-label", "People: 2 members, 2 online: Bo (you), Ana", { timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test("a label made from an open card is on that card", async ({ page }) => {
  await createRoom(page);
  await addCard(page, "To do", "Labelled");
  const make = async (name: string): Promise<void> => {
    await page.locator(".label-name-input").fill(name);
    await page.locator(".label-create").click();
    await expect(page.locator(".label-row", { hasText: name })).toHaveCount(1);
    await page.locator(".labels-close").click();
  };
  await roomMenu(page, "labels");
  await make("From the menu");
  await expect(card(page, "Labelled").locator(".label-chip")).toHaveCount(0);
  await card(page, "Labelled").click();
  await page.locator(".card-panel").getByRole("button", { name: "Edit labels" }).click();
  await page.locator(".card-panel .label-manage").click();
  await make("From the card");
  await expect(page.locator(".card-panel .label-chips .label-chip")).toHaveText(["From the card"]);
});

test("a room that opens slowly says so in the middle of the window", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { owner } = await createRoom(page);
  await page.goto("about:blank");
  await page.route("**/api/v1/rooms/**", () => undefined); // the server takes its time
  await page.goto(owner);
  const note = page.getByRole("status").filter({ hasText: "Opening the room…" });
  await expect(note).toBeVisible();
  const middle = await note.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const box = range.getBoundingClientRect();
    return [box.left + box.width / 2, box.top];
  });
  expect(Math.abs((middle[0] ?? 0) - 640)).toBeLessThan(2);
  expect(middle[1]).toBeGreaterThan(200);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
});
