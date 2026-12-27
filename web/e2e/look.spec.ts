// look.spec.ts (P3-FIX-11): what only a browser with the real stylesheet can show about the look of the
// pages: the colours of the columns, long words, the join page, wide windows and a filter bar that
// stays where it is.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { addCard, backToBoard, boxOf, card, createRoom, largeText, onLayer, openAndJoin, openRoomMenu, openWay, ringOutside, roomMenu, waitForStoredChanges, withConnectorNote } from "./helpers";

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
  await waitForStoredChanges(page);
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
  await waitForStoredChanges(page);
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
    await waitForStoredChanges(page);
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
  await waitForStoredChanges(page); // the server's answer builds the columns again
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

test("a long room name wraps in the list of a tablet, and very large text cuts nothing", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await createRoom(page, { roomName: "n".repeat(60) });
  await page.locator(".all-rooms-button").click();
  const wide = (): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await expect(page.locator(".device-rooms-open")).toBeVisible();
  expect(await wide()).toBeLessThanOrEqual(0);
  const name = await boxOf(page.locator(".device-rooms-open"));
  expect(name.x + name.width).toBeLessThanOrEqual((await boxOf(page.locator(".device-rooms-remove"))).x);

  // The text size of the browser at 200 %.
  await largeText(page);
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
    // The form is not beside the heading: it stands under it. That is a media query (see largeText).
    if (browserName === "chromium" || width < 640) expect((await boxOf(page.locator(".start-form"))).y).toBeGreaterThan(box.y + box.height);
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
  await waitForStoredChanges(page);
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
  const { edit } = await createRoom(page, { roomName: "Village fair 2027", displayName: "Ana" });
  await waitForStoredChanges(page);
  const context = await browser.newContext();
  try {
    const guest = await context.newPage();
    await openAndJoin(guest, edit, "Bo");
    await expect(guest.locator(".people-stack-button")).toHaveAccessibleName("People: 2 members, 2 online: Bo (you), Ana", { timeout: 20_000 });
    // The next round does not lie on the dot of the first one: the dot looks the same without it (P3-FIX-13).
    const rounds = guest.locator(".avatar-stack .avatar");
    const first = await boxOf(rounds.first());
    const dot = { x: Math.round(first.x + first.width - 5), y: Math.round(first.y + first.height - 5), width: 5, height: 5 };
    const seen = await guest.screenshot({ clip: dot });
    await rounds.nth(1).evaluate((el) => (el.style.visibility = "hidden"));
    expect(seen.equals(await guest.screenshot({ clip: dot }))).toBe(true);
    // Where the bar has two rows anyway, the name of the room is whole (P3-FIX-13).
    await expect(page.locator(".avatar-stack .avatar")).toHaveCount(2, { timeout: 20_000 });
    await page.setViewportSize({ width: 705, height: 800 });
    expect(await page.locator(".board-name").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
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

test("a long label name is whole in the card and in its list, and short on the tile", async ({ page }) => {
  const name = "Very important for the fire brigade, too";
  await createRoom(page);
  await addCard(page, "To do", "Labelled");
  await roomMenu(page, "archived");
  const width = (await boxOf(page.locator(".archived-panel"))).width;
  await page.locator(".archived-close").click();
  await roomMenu(page, "labels");
  expect((await boxOf(page.locator(".labels-panel"))).width).toBe(width);
  await page.locator(".label-name-input").fill(name);
  await page.locator(".label-create").click();
  await expect(page.locator(".label-row", { hasText: name })).toHaveCount(1);
  await page.locator(".labels-close").click();
  await card(page, "Labelled").click();
  const panel = page.locator(".card-panel");
  await panel.getByRole("button", { name: "Edit labels" }).click();
  await panel.locator(".label-option input").check();
  await expect(panel.locator(".label-chips .label-chip")).toHaveCount(1);
  await waitForStoredChanges(page);
  const cut = (root: Locator): Promise<boolean[]> => root.locator(".label-chip").evaluateAll((els) => els.map((el) => el.scrollWidth > el.clientWidth));
  expect(await cut(panel)).toEqual([false, false]);
  expect(await cut(page.locator("section.column"))).toEqual([true]);
  const button = await boxOf(panel.locator(".label-manage"));
  expect((await boxOf(panel.locator(".label-chips"))).y - button.y - button.height).toBeGreaterThanOrEqual(4);
});

test("the note about an AI app stands inside the top bar, and the Room menu shows how many agents there are", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await createRoom(page, { roomName: "Village fair 2027", displayName: "Ana" });
  await roomMenu(page, "tokens");
  for (const name of ["Codex", "Claude Code"]) {
    await openWay(page, "Private");
    await page.locator(".token-name-input").fill(name);
    await page.locator(".token-create").click();
    await page.locator(".token-done").click();
  }
  await backToBoard(page);
  await waitForStoredChanges(page);
  const menu = await openRoomMenu(page);
  const state = menu.locator(".menu-tokens .menu-meta");
  await expect(state).toHaveText("2 agents connected");
  const right = await state.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().right;
  });
  const box = await boxOf(menu);
  expect(right).toBeLessThanOrEqual(box.x + box.width - 12);
  await page.keyboard.press("Escape");

  await withConnectorNote(page);
  await onLayer(page, 0);
  await page.reload();
  await expect(page.locator(".badge-ai-used")).toContainText("AI connector was used since 25 Dec 2026");
  await expect(page.locator(".key-chip")).toBeVisible();
  // One row: every part has its middle on one line.
  const middles = await page.locator(".all-rooms-button, .role-badge, .key-chip, .badge-ai-used, .share-button, .room-menu-button").evaluateAll((els) =>
    els.map((el) => {
      const b = el.getBoundingClientRect();
      return b.top + b.height / 2;
    }),
  );
  expect(middles.length).toBe(6);
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(3);
  // A narrow window has two rows, not three.
  await page.setViewportSize({ width: 780, height: 800 });
  expect((await boxOf(page.locator(".board-header"))).height).toBeLessThan(100);
});

test("“Move to a fresh room…” stands beside the note about AI apps where the bar has room for it", async ({ page }) => {
  await createRoom(page, { roomName: "Website relaunch 2027 with the whole team and all the partners" });
  await withConnectorNote(page);
  await page.reload();
  const note = page.locator(".badge-ai-used");
  await expect(note).toBeVisible();
  const move = page.locator(".note-move");
  const bar = page.locator(".board-header");
  // The highest bar is what the note alone needs: two rows at 780 px, on a phone with the columns.
  for (const [width, shows, highest] of [[360, true, 160], [780, false, 100], [1024, false, 64], [1280, true, 60], [1440, true, 60]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await expect(move, String(width)).toBeVisible({ visible: shows });
    const box = await boxOf(bar);
    expect(box.height, String(width)).toBeLessThan(highest);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), String(width)).toBeLessThanOrEqual(width);
    expect((await boxOf(page.locator(".board-name"))).width, String(width)).toBeGreaterThan(90);
    if (!shows) continue;
    const [left, right] = [await boxOf(note), await boxOf(move)];
    expect(right.x, String(width)).toBeGreaterThanOrEqual(left.x + left.width);
    expect(right.x + right.width, String(width)).toBeLessThanOrEqual(box.x + box.width);
    expect(await move.evaluate((el) => el.scrollWidth <= el.clientWidth), String(width)).toBe(true);
    await move.click();
    await expect(page.getByRole("dialog", { name: "Move to a fresh room?" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog")).toHaveCount(0);
  }
});

test("a menu on a small phone shows at its lower edge that more follows", async ({ page }) => {
  await createRoom(page);
  await page.setViewportSize({ width: 360, height: 740 });
  const menu = await openRoomMenu(page);
  // A strip of the empty edge under the rows.
  const edge = async (): Promise<Buffer> => {
    const box = await boxOf(menu);
    return page.screenshot({ clip: { x: box.x + 40, y: box.y + box.height - 9, width: 200, height: 6 } });
  };
  const more = await edge();
  await menu.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const end = await edge();
  expect(more.equals(end)).toBe(false);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 360, height: 900 });
  await openRoomMenu(page);
  expect(await menu.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  expect((await edge()).equals(end)).toBe(true);
});

test("Escape while a column is dragged leaves no frame round the board, and the ring of “Column title” is whole", async ({ page }) => {
  await createRoom(page);
  const title = await boxOf(column(page, "To do").locator(".column-title"));
  await page.mouse.move(title.x + 10, title.y + 10);
  await page.mouse.down();
  await page.mouse.move(title.x + 200, title.y + 10, { steps: 5 });
  await expect(page.locator(".drag-ghost")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".drag-ghost")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator("main.board:focus-visible")).toHaveCount(0);

  await page.locator(".add-column-button").click();
  await expect(page.locator(".add-column-input")).toBeFocused();
  expect(await ringOutside(page.locator(".add-column-input"))).toBeLessThanOrEqual(0);
  // The ring of "Add" stands beside the filled button, not on its colour.
  await page.keyboard.press("Tab");
  const add = page.locator(".add-column-submit:focus-visible");
  await expect(add).toHaveCount(1);
  expect(await add.evaluate((el) => parseFloat(getComputedStyle(el).outlineOffset))).toBeGreaterThan(0);
});
