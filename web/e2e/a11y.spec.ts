// a11y.spec.ts (P5-06, PRD §7): axe-core checks the pages, panels, menus and dialogs that a person meets in normal use
// against WCAG 2.2 A and AA, in the light and the dark theme, on a desktop and on a phone. No rule is switched off. The page itself is never wider than
// the window: only the columns of a board scroll sideways.
import { expect, test } from "@playwright/test";
import type { Browser, Locator, Page } from "@playwright/test";
import { parseLink } from "../src/crypto/link";
import { newId } from "../src/crypto/secrets";
import { check } from "./a11y";
import { addCard, aiRow, baseUrl, card, createRoom, createToken, devices, isPhone, joinRoom, mark, newApp, onLayer, openAndJoin, openRoomMenu, openViewer, openWay, posterOf, roomMenu, SAVE_CODE, shownCode, waitForStoredChanges, withConnectorNote } from "./helpers";
import type { RoomLinks } from "./helpers";

const DAY = 86_400_000;
const SCREENS = [
  { name: "desktop", viewport: { width: 1280, height: 800 } },
  { name: "360 px", viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true },
];

const button = (within: Page | Locator, name: string | RegExp): Locator => within.getByRole("button", { name, exact: typeof name === "string" }).first();
const dialogOf = (page: Page): Locator => page.locator(".dialog").last();
const closeDialog = async (page: Page): Promise<void> => {
  await page.keyboard.press("Escape");
  await expect(page.locator(".dialog")).toHaveCount(0);
};

// choose opens a menu and presses one entry, by its visible name.
const choose = async (page: Page, opener: Locator, entry: string | RegExp): Promise<void> => {
  await opener.click();
  await page.locator(".menu .menu-item", { hasText: entry }).click();
};

// fill puts everything into a new board that a board can show, and returns the title of the card that has it all.
async function fill(page: Page, links: RoomLinks): Promise<string> {
  await waitForStoredChanges(page);
  const post = await posterOf(page, links.owner);
  const me = (await devices(page)).find((d) => d.roomId === parseLink(links.owner).roomId)!.memberId;
  const [todo, doing, done] = await page.locator("[data-column-id]").evaluateAll((all) => [...new Set(all.map((el) => (el as HTMLElement).dataset.columnId))]);
  const [full, waits, gone, ready, item] = [newId(8), newId(8), newId(8), newId(8), newId(8)];
  const title = `Write the text ${mark()}`;
  await post("card.created", { cardId: full, columnId: todo, title, after: null });
  await post("card.created", { cardId: waits, columnId: todo, title: `Ask for the pictures ${mark()}`, after: full });
  await post("card.created", { cardId: gone, columnId: doing, title: `Old plan ${mark()}`, after: null });
  await post("card.created", { cardId: ready, columnId: done, title: `Choose a name ${mark()}`, after: null });
  await post("card.updated", { cardId: full, description: `## Why\n\nRead [the plan](https://example.com/plan), then \`npm start\`:\n\n- one\n- two\n\n> ${mark()}\n\n\`\`\`\nnpm ci\n\`\`\``, priority: "high", startDate: "2026-12-01", dueDate: "2026-12-20" });
  await post("card.updated", { cardId: waits, priority: "low", dueDate: "2030-01-15" });
  await post("card.updated", { cardId: ready, priority: "medium" });
  await post("card.assigned", { cardId: full, memberId: me });
  for (const color of ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"]) {
    const labelId = newId(8);
    await post("label.created", { labelId, name: `${color} ${mark()}`, color });
    await post("card.labeled", { cardId: full, labelId });
  }
  await post("checklist.added", { cardId: full, itemId: item, text: `First ${mark()}`, after: null });
  await post("checklist.added", { cardId: full, itemId: newId(8), text: `Second ${mark()}`, after: item });
  await post("checklist.updated", { cardId: full, itemId: item, done: true });
  await post("link.added", { cardId: full, linkId: newId(8), url: "https://example.com/plan", title: `Plan ${mark()}` });
  await post("comment.added", { cardId: full, commentId: newId(8), text: `Looks **good** ${mark()}` });
  await post("dependency.added", { cardId: waits, blockedBy: full });
  await post("column.updated", { columnId: todo, limit: 2 });
  await post("card.archived", { cardId: gone });
  await expect(card(page, `Ask for the pictures ${mark()}`)).toBeVisible();
  await expect(card(page, `Old plan ${mark()}`)).toHaveCount(0);
  return title;
}

for (const { name: screen, ...device } of SCREENS) {
  test.describe(`accessibility, ${screen}`, () => {
    test.use({ ...device, actionTimeout: 10_000 });
    test.setTimeout(240_000); // axe looks twice at some 40 states

    // other opens a page of a second browser on the same kind of screen.
    const other = async (browser: Browser): Promise<Page> => (await browser.newContext({ ...device, reducedMotion: "reduce" })).newPage();

    test("start page, personal code, My boards, join and error pages", async ({ page, browser }) => {
      await page.goto(`${baseUrl()}/`);
      await expect(page.locator("#room-name")).toBeVisible();
      await check(page, "start page");
      await page.click('button[type="submit"]');
      await expect(page.locator(".field-error").first()).toBeVisible();
      await check(page, "start page with errors");
      await button(page, "Enter my code").click();
      await expect(page.locator(".code-input")).toBeVisible();
      await page.locator(".code-input").fill("AAAA-BBBB");
      await check(page, "enter my code");

      const links = await createRoom(page, { roomName: `Website ${mark()}` });
      await waitForStoredChanges(page);
      await page.goto(`${baseUrl()}/`);
      await expect(page.locator(".device-rooms-open")).toHaveCount(1);
      await check(page, "rooms on this device");
      await button(page, /^Remove/).click();
      await check(page, "remove a room");
      await closeDialog(page);
      await button(page, SAVE_CODE).click();
      await shownCode(page);
      await check(page, "one code for all boards");
      await button(page, "I wrote it down").click();
      await check(page, "code saved");
      await button(page, "Done").click();
      await expect(page.locator(".device-rooms h2")).toHaveText("My boards");
      await check(page, "My boards");
      await button(page, "Your code").click();
      await button(page, "Show my code").click();
      await button(page, "Show QR code").click();
      await check(page, "your personal code");
      await closeDialog(page);
      await check(page, "my code");
      await button(page, "Use another code").click();
      await expect(page.locator(".code-input")).toBeVisible();
      await check(page, "use another code");
      await button(page, "Cancel").click();
      for (const [name, title] of [["Stop using it here", "Stop using your code here?"], ["Delete my list", "Delete your list?"]] as const) {
        await button(page, name).click();
        await expect(dialogOf(page).locator("h2")).toHaveText(title);
        await check(page, title);
        await closeDialog(page);
      }
      await button(page, "Make a new code").click();
      await check(page, "new code");

      const guest = await other(browser);
      await guest.goto(links.edit);
      await expect(guest.locator("#join-name")).toBeVisible();
      await check(guest, "join");
      await guest.goto(`${baseUrl()}/no-such-page`);
      await expect(guest.locator(".problem-page")).toBeVisible();
      await check(guest, "page not found");
      await guest.evaluate(() => localStorage.clear()); // it remembers the room of a link that was opened
      await guest.goto(links.edit.replace(/#.*/, ""));
      await expect(guest.locator(".problem-page h2")).toHaveText("This link has no key");
      await check(guest, "link without a key");
      await guest.context().close();
    });

    test("board: empty, full, menus, filters, picked card, offline, view only", async ({ page, browser }) => {
      const links = await createRoom(page, { roomName: `Website ${mark()}` });
      await check(page, "new board");
      await roomMenu(page, "archived");
      await check(page, "Archived, empty");
      await page.keyboard.press("Escape");
      await expect(page.locator(".side-panel")).toHaveCount(0);
      const title = await fill(page, links);
      await check(page, "board");
      await openRoomMenu(page);
      await check(page, "Room menu");
      await page.keyboard.press("Escape");
      const columnMenu = page.locator(isPhone(page) ? ".column-tabs-menu" : ".column-menu").first();
      await columnMenu.click();
      await expect(page.locator(".menu")).toBeVisible();
      await check(page, "column menu");
      await page.locator(".menu .menu-item", { hasText: "Rename" }).click();
      await expect(page.locator(".column-rename")).toBeVisible();
      await check(page, "rename a column");
      await page.keyboard.press("Escape");
      await choose(page, columnMenu, "Set card limit");
      await check(page, "card limit");
      await dialogOf(page).locator("input").fill("0");
      await dialogOf(page).locator(".dialog-confirm").click();
      await expect(dialogOf(page).locator(".dialog-error")).toContainText("Enter a whole number");
      await check(page, "card limit, error");
      await closeDialog(page);
      await choose(page, columnMenu, "Delete");
      await check(page, "delete a column");
      await closeDialog(page);
      if (isPhone(page)) await page.locator(".column-tab-add").click();
      await page.locator(".add-column-button").click();
      await check(page, "add a column");
      await page.keyboard.press("Escape");
      if (isPhone(page)) await page.locator("button.column-tab").first().click();
      await page.locator(".card-actions").first().click();
      await expect(page.locator(".menu")).toBeVisible();
      await check(page, "card menu");
      await page.locator(".menu .menu-item", { hasText: /^Move to…$/ }).click();
      await expect(page.locator(".dialog")).toBeVisible();
      await check(page, "move a card");
      await closeDialog(page);
      await page.locator(".add-card").first().click();
      await page.locator(".add-card-input").first().fill(`Draft ${mark()}`);
      await check(page, "add a card");
      await page.locator(".all-rooms-button").click();
      await expect(dialogOf(page).locator("h2")).toHaveText("Leave this room?");
      await check(page, "leave with typed text");
      await closeDialog(page);
      await page.locator(".add-card-input").first().fill("");
      await page.keyboard.press("Escape");
      if (isPhone(page)) {
        await roomMenu(page, "filters");
        await check(page, "filters");
        await page.locator(".filter-sheet .filter-search").fill("nothing has this");
        await page.locator(".filter-sheet-done").click();
        await expect(page.locator(".filter-sheet")).toHaveCount(0);
        await roomMenu(page, "sort");
        await check(page, "sort");
        await page.keyboard.press("Escape");
      } else {
        await page.locator(".filter-bar button", { hasText: "Label" }).click();
        await expect(page.locator(".menu")).toBeVisible();
        await check(page, "filter menu");
        await page.locator(".menu .menu-item").nth(1).click();
        await page.keyboard.press("Escape");
        await check(page, "filtered board");
        await button(page, "Clear filters").click();
        await page.locator(".filter-search").fill("nothing has this");
      }
      await expect(card(page, title)).toHaveCount(0);
      await check(page, "no card matches");
      await button(page, /^Clear/).click();
      await expect(card(page, title)).toBeVisible();
      await card(page, title).focus();
      await page.keyboard.press("Space");
      await expect(page.locator(".card.is-picked")).toHaveCount(1);
      await check(page, "picked card");
      await page.keyboard.press("Escape");

      await page.context().setOffline(true);
      await expect(page.locator(".banner-offline")).toBeVisible({ timeout: 10_000 });
      await check(page, "offline");
      await page.context().setOffline(false);
      await expect(page.locator(".banner-offline")).toHaveCount(0, { timeout: 10_000 });

      const viewer = await other(browser);
      await openViewer(viewer, links.view);
      await check(viewer, "view only");
      await card(viewer, title).click();
      await expect(viewer.locator(".card-panel")).toBeVisible();
      await check(viewer, "card, view only");
      await viewer.context().close();
    });

    test("card and side panels", async ({ page }) => {
      const title = await fill(page, await createRoom(page, { roomName: `Website ${mark()}` }));
      await card(page, title).click();
      const panel = page.locator(".card-panel");
      await expect(panel.locator(".checklist-item")).toHaveCount(2);
      await check(page, "card");
      await button(panel, "+ Add link").click();
      await button(panel, "Add blocker").click();
      await button(panel, "History").click();
      await expect(panel.locator(".history-list")).toBeVisible();
      await check(page, "card, lower part");
      await panel.locator("button.card-panel-column").click();
      await expect(page.locator(".menu")).toBeVisible();
      await check(page, "card, columns");
      await page.keyboard.press("Escape");
      await panel.locator(".card-panel-edit-title").click();
      await check(page, "card, title");
      await page.keyboard.press("Escape");
      await panel.locator(".checklist-item-menu").first().click();
      await expect(page.locator(".menu")).toBeVisible();
      await check(page, "checklist menu");
      await page.locator(".menu .menu-item", { hasText: "Edit" }).click();
      await check(page, "checklist, edit");
      await page.keyboard.press("Escape");
      await panel.locator(".comment-edit").click();
      await check(page, "comment, edit");
      await page.keyboard.press("Escape");
      await panel.locator(".comment-delete").click();
      await expect(dialogOf(page).locator("h2")).toHaveText("Delete this comment?");
      await check(page, "delete a comment");
      await closeDialog(page);
      await panel.locator(".card-panel-edit-desc").click();
      await check(page, "card, description");
      await page.keyboard.press("Escape");
      await button(panel, /^Labels|^Edit labels|^Add label|^Label/).click();
      await check(page, "card, labels");
      await page.keyboard.press("Escape");
      await button(panel, /^Assign/).click();
      await check(page, "card, assign");
      await page.keyboard.press("Escape");
      await panel.getByRole("button", { name: "Delete card" }).click();
      await check(page, "delete a card");
      await closeDialog(page);
      await page.locator(".card-panel-close").click();
      await expect(panel).toHaveCount(0);

      for (const item of ["people", "labels", "archived", "activity"] as const) {
        await roomMenu(page, item);
        await expect(page.locator(".side-panel")).toBeVisible();
        await check(page, `${item} panel`);
        if (item === "labels") {
          const more = page.locator(".label-menu-button").first();
          await more.click();
          await expect(page.locator(".menu")).toBeVisible();
          await check(page, "label menu");
          await page.locator(".menu .menu-item", { hasText: "Colour" }).click();
          await check(page, "label colours");
          await choose(page, more, "Rename");
          await check(page, "rename a label");
          await closeDialog(page);
          await choose(page, more, "Delete");
          await check(page, "delete a label");
          await closeDialog(page);
        }
        await page.keyboard.press("Escape");
        await expect(page.locator(".side-panel")).toHaveCount(0);
      }
      await page.locator(".share-button").click();
      await button(page, /QR code/).click();
      await check(page, "Share");
      await button(page, /^Reset/).click();
      await check(page, "reset a link");
      await page.keyboard.press("Escape");
      await closeDialog(page);
      await roomMenu(page, "owner-key");
      await check(page, "owner key");
      await closeDialog(page);
      await roomMenu(page, "rename");
      await check(page, "rename the room");
      await closeDialog(page);
    });

    test("API tokens and the sign-in of an AI app", async ({ page }) => {
      await withConnectorNote(page);
      await createRoom(page, { roomName: `Garden ${mark()}` });
      await waitForStoredChanges(page);
      const { roomName } = await createRoom(page, { roomName: `Website ${mark()}` });
      await waitForStoredChanges(page);
      await roomMenu(page, "tokens");
      await expect(page.locator(".ai-access")).toBeVisible();
      await check(page, "AI connections");
      await page.locator('.ai-access input[value="web"]').check();
      await check(page, "API tokens, claude.ai");
      await openWay(page, "With a token", "codex");
      await page.click(".ai-connect");
      await page.locator(".ai-others > summary").click();
      await check(page, "connect an AI app");
      await page.locator(".ai-name").fill(""); // refused, so no connection of the day is used
      await page.click(".ai-submit");
      await expect(page.locator(".ai-form .field-error").first()).toBeVisible();
      await check(page, "connect an AI app, error");
      await button(page.locator(".ai-form"), "Cancel").click();
      await openWay(page, "Private");
      await check(page, "new token");
      await createToken(page, `Laptop ${mark()}`);
      await waitForStoredChanges(page);
      await check(page, "token shown once");
      await page.click(isPhone(page) ? ".all-rooms-button" : ".tokens-back");
      await expect(dialogOf(page).locator("h2")).toHaveText("Did you copy the token?");
      await check(page, "leave without the token");
      await closeDialog(page);
      await page.click(".token-done");
      await expect(page.locator(".token-row")).toHaveCount(1);
      await check(page, "list of tokens");
      await page.click(".token-revoke");
      await check(page, "revoke a token");
      await closeDialog(page);

      const { url } = await newApp("https://claude.ai/api/mcp/auth_callback", `Claude ${mark()}`);
      await onLayer(page, 0); // the step back of the dialog would end the way to the next page
      await page.goto(url);
      await expect(page.locator(".ai-form")).toBeVisible();
      await check(page, "sign-in");
      const unknown = await newApp("https://claude.ai.example/cb", `Claude ${mark()}`);
      await page.goto(unknown.url);
      await aiRow(page.locator(".ai-form"), roomName).locator("select").selectOption("edit");
      await check(page, "sign-in of an unknown app");
      await button(page, "Connect").click();
      await check(page, "sign-in question");
      await dialogOf(page).locator(".dialog-cancel").click();
      await button(page, "Cancel").click();
      await expect(page.getByRole("heading", { level: 2 })).toHaveText("Nothing was connected");
      await check(page, "nothing was connected");
      await page.goto(`${baseUrl()}/oauth/authorize`);
      await expect(page.locator(".problem-page")).toBeVisible();
      await check(page, "sign-in link that does not work");
    });

    test("timer, export, move to a fresh room, burn", async ({ page, browser }) => {
      await page.clock.install();
      const links = await createRoom(page, { roomName: `Website ${mark()}` });
      await addCard(page, "To do", `First ${mark()}`);
      await waitForStoredChanges(page);
      await roomMenu(page, "keep");
      await check(page, "keep this room");
      await closeDialog(page);
      await roomMenu(page, "export");
      await check(page, "export");
      await closeDialog(page);
      await page.clock.fastForward(25 * DAY);
      await expect(page.locator(".timer-banner")).toBeVisible();
      await check(page, "deleted soon");

      const member = await other(browser);
      await openAndJoin(member, links.edit, `Bo ${mark()}`);
      await waitForStoredChanges(member);

      const owner = await other(browser);
      await owner.goto(links.owner);
      if ((await owner.locator("#join-name, main.board").first().getAttribute("id")) === "join-name") await joinRoom(owner, `Ana ${mark()}`);
      await owner.waitForSelector("main.board");
      await waitForStoredChanges(owner);
      await roomMenu(owner, "move");
      await check(owner, "move to a fresh room");
      let isFull = true;
      await owner.route("**/events/batch", (route) => isFull
        ? route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: { code: "storage_full", message: "The server's storage is full." } }) })
        : route.fallback());
      await button(dialogOf(owner), "Move to a fresh room").click();
      await expect(button(dialogOf(owner), "Try again")).toBeVisible();
      await check(owner, "a move that stopped");
      isFull = false;
      await button(dialogOf(owner), "Try again").click();
      await expect(owner.locator(".moved-page")).toBeVisible({ timeout: 15_000 });
      await check(owner, "the new links");
      await expect(member.locator(".problem-page")).toBeVisible({ timeout: 10_000 });
      await check(member, "a room that is gone");
      await member.context().close();

      await button(owner, "Open the new board").click();
      await owner.waitForSelector("main.board");
      await roomMenu(owner, "burn");
      await check(owner, "burn question");
      await dialogOf(owner).getByLabel("Room name").fill(`Website ${mark()}`);
      await check(owner, "burn question, answered");
      await button(dialogOf(owner), "Burn room").click();
      await expect(owner.locator(".problem-page")).toContainText("You burned this room.");
      await check(owner, "burned");
      await owner.context().close();
    });
  });
}
