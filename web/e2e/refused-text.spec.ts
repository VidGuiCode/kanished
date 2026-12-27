// refused-text.spec.ts: text a person typed is never lost silently. A change the server refuses
// after the field was cleared (a full room) gives its text back and says so inside the open card.
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { addCard, createRoom, joinRoom, linksOf, mark, waitForStoredChanges } from "./helpers";

const T = 5000;

test("a full room refuses a comment and a description: both texts come back, and the card says why", async ({ page }) => {
  await createRoom(page, { roomName: `Refused ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  await page.route("**/api/v1/rooms/*/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 507,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "room_full", message: "This room is full (50 MB)." } }),
    });
  });
  await page.locator(".card", { hasText: title }).first().click();

  const comment = `Refused-comment ${mark()}`;
  await page.locator(".comment-add-input").fill(comment);
  await page.locator(".comment-add-button").click();
  const toast = page.locator(".toast-alert");
  await expect(toast).toContainText("This room is full", { timeout: T });
  await expect(page.locator(".comment-add-input")).toHaveValue(comment);

  const desc = `Refused-desc ${mark()}`;
  await page.locator(".card-panel-add-desc").click();
  await page.locator(".card-panel-desc-input").fill(desc);
  await page.locator(".card-panel-save").click();
  await expect(page.locator(".card-panel-desc-input")).toHaveCount(0, { timeout: T });
  await waitForStoredChanges(page); // refused too: until then the message is the one about the comment
  await toast.getByRole("button", { name: "Show text" }).click();
  await expect(page.locator(".card-panel-desc-input")).toHaveValue(desc);

  // The board says it too, once the card is closed.
  await page.locator(".card-panel-close").click();
  await expect(page.locator(".msg-bar")).toContainText("This room is full");
  await page.unroute("**/api/v1/rooms/*/events");
  await page.locator(".msg-open-card").click();
  await page.locator(".card-panel-save").click();
  await expect(page.locator(".card-panel .md").first()).toContainText(desc, { timeout: T });
  await waitForStoredChanges(page);
});

// holdChanges keeps every change of the page back; refuse answers the waiting one with "room is
// full", and allow lets the next ones through.
async function holdChanges(page: Page): Promise<{ waiting: () => Promise<void>; refuse: () => void; allow: () => Promise<void> }> {
  const url = "**/api/v1/rooms/*/events";
  let refuse: (() => void) | null = null;
  await page.route(url, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise<void>((resolve) => (refuse = resolve));
    await route.fulfill({
      status: 507,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "room_full", message: "This room is full (50 MB)." } }),
    });
  });
  return {
    waiting: () => expect.poll(() => refuse !== null, { timeout: T }).toBe(true),
    refuse: () => {
      refuse?.();
      refuse = null;
    },
    allow: () => page.unroute(url),
  };
}

test("an editor that was opened again while its change was waiting shows the refused text", async ({ page }) => {
  test.setTimeout(60_000);
  await createRoom(page, { roomName: `Reopened ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await page.locator(".card", { hasText: title }).first().click();
  const panel = page.locator(".card-panel");
  await panel.locator(".comment-add-input").fill("comment old");
  await panel.locator(".comment-add-button").click();
  await panel.locator(".checklist-add-input").fill("item old");
  await panel.locator(".checklist-add-button").click();
  await expect(panel.locator(".checklist-item")).toHaveCount(1, { timeout: T });
  await waitForStoredChanges(page);

  const editItem = async (): Promise<void> => {
    await panel.locator(".checklist-item-menu").click();
    await page.locator(".checklist-menu-edit").click();
  };
  const cases = [
    { open: () => panel.locator(".card-panel-edit-title").click(), field: ".card-panel-title-input", save: () => page.keyboard.press("Enter") },
    { open: () => panel.locator(".card-panel-add-desc, .card-panel-edit-desc").click(), field: ".card-panel-desc-input", save: () => panel.locator(".card-panel-save").click() },
    { open: () => panel.locator(".comment-edit").click(), field: ".comment-edit-input", save: () => panel.locator(".comment-edit-save").click() },
    { open: () => editItem(), field: ".checklist-edit-input", save: () => page.keyboard.press("Enter") },
  ];
  for (const c of cases) {
    const net = await holdChanges(page);
    const text = `New text for ${c.field} ${mark()}`;
    await c.open();
    await panel.locator(c.field).fill(text);
    await c.save();
    await net.waiting();
    await c.open();
    await expect(panel.locator(c.field)).toHaveValue(text);
    net.refuse();
    await expect(page.locator(".toast-alert")).toContainText("Your text is back in its field.", { timeout: T });
    await expect(panel.locator(c.field)).toHaveValue(text);
    // Escape leaves the editor and the text is there again.
    await panel.locator(c.field).press("Escape");
    await expect(panel.locator(c.field)).toHaveCount(0);
    await c.open();
    await expect(panel.locator(c.field)).toHaveValue(text);
    await net.allow();
    await c.save();
    await expect(panel).toContainText(text, { timeout: T });
    await waitForStoredChanges(page);
  }
});

async function twoPeople(page: Page, browser: Browser) {
  const { owner } = await createRoom(page, { roomName: `Two ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const { edit } = await linksOf(owner);
  const ctx = await browser.newContext();
  const bo = await ctx.newPage();
  await bo.goto(edit);
  await joinRoom(bo, `Bo ${mark()}`);
  return { bo, title, done: () => ctx.close() };
}

test("a refused text does not replace what someone else saved while it was waiting", async ({ page, browser }) => {
  const { bo, title, done } = await twoPeople(page, browser);
  try {
    const describe = async (p: Page, text: string): Promise<void> => {
      await p.locator(".card", { hasText: title }).first().click();
      await p.locator(".card-panel-add-desc").click();
      await p.locator(".card-panel-desc-input").fill(text);
      await p.locator(".card-panel-save").click();
    };
    const net = await holdChanges(page);
    await describe(page, "Mine");
    await net.waiting();
    await describe(bo, "Hers, long and important");
    await waitForStoredChanges(bo);
    // A second change of hers that shows on this page proves that the first one arrived too.
    const ping = `Ping ${mark()}`;
    await bo.locator(".card-panel-close").click();
    await addCard(bo, "Doing", ping);
    await expect(page.locator(".card", { hasText: ping })).toBeVisible({ timeout: T });
    await expect(page.locator(".card-panel .md").first()).toHaveText("Mine");
    net.refuse();
    await page.locator(".toast-alert").getByRole("button", { name: "Show text" }).click();
    await expect(page.locator(".card-panel-desc-input")).toHaveValue("Mine");
    await expect(page.locator(".changed-note-text")).toHaveText("Hers, long and important");
    await net.allow();
    await page.locator(".card-panel-save").click();
    const question = page.locator(".dialog", { hasText: "Replace the changed description?" });
    await expect(question).toBeVisible({ timeout: T });
    await question.getByRole("button", { name: "Cancel" }).click();
    await page.locator(".card-panel-close").click();

    // The same for the name of a column.
    const rename = async (p: Page, text: string): Promise<void> => {
      await p.locator(".column-title", { hasText: "Done" }).click();
      await p.locator(".column-rename").fill(text);
      await p.locator(".column-rename").press("Enter");
    };
    const net2 = await holdChanges(page);
    await rename(page, "MineCol");
    await net2.waiting();
    await rename(bo, "HersCol");
    await waitForStoredChanges(bo);
    const ping2 = `Second ping ${mark()}`;
    await addCard(bo, "Doing", ping2);
    await expect(page.locator(".card", { hasText: ping2 })).toBeVisible({ timeout: T });
    net2.refuse();
    await expect(page.locator(".column-rename")).toHaveValue("MineCol", { timeout: T });
    await expect(page.locator(".changed-note-text")).toHaveText("HersCol");
    await net2.allow();
    await page.locator(".column-rename").press("Enter");
    await expect(page.locator(".dialog", { hasText: "Replace the changed name?" })).toBeVisible({ timeout: T });
    await expect(bo.locator(".column-title", { hasText: "HersCol" })).toBeVisible();
  } finally {
    await done();
  }
});

test("the message of a refusal follows the text that is left when the other one was discarded", async ({ page }) => {
  await createRoom(page, { roomName: `Two texts ${mark()}` });
  await waitForStoredChanges(page);
  const net = await holdChanges(page);
  const column = `Column ${mark()}`;
  const typed = `Typed card ${mark()}`;
  await page.locator(".add-column-button").click();
  await page.locator(".add-column-input").fill(column);
  await page.locator(".add-column-submit").click();
  await net.waiting();
  // A card for the column that still waits.
  const waiting = page.locator("section.column", { has: page.locator(".column-title", { hasText: column }) });
  await waiting.locator(".add-card").click();
  await waiting.locator(".add-card-input").fill(typed);
  net.refuse();
  await expect(page.locator(".msg-bar-text")).toHaveText("This room is full (50 MB). Your text is back in its field.", { timeout: T });
  await expect(page.locator(".add-column-input")).toHaveValue(column);
  await expect(page.locator(".unsaved-text-value")).toHaveValue(typed);
  await page.locator(".add-column-cancel").click();
  await expect(page.locator(".msg-bar-text")).toHaveText("This room is full (50 MB). Your text is above the columns, ready to copy.");
  await expect(page.locator(".unsaved-text-value")).toHaveValue(typed);
  await net.allow();
});

test("the message of a refusal goes when its text was discarded and the card is closed", async ({ page }) => {
  await createRoom(page, { roomName: `Discard ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const net = await holdChanges(page);
  await page.locator(".card", { hasText: title }).first().click();
  await page.locator(".card-panel-add-desc").click();
  await page.locator(".card-panel-desc-input").fill("Refused text");
  await page.locator(".card-panel-save").click();
  await net.waiting();
  net.refuse();
  await page.locator(".toast-alert").getByRole("button", { name: "Show text" }).click();
  await expect(page.locator(".msg-bar")).toHaveCount(1);
  await page.locator(".card-panel .draft-discard").click();
  await page.locator(".card-panel-close").click();
  await expect(page.locator(".msg-bar")).toHaveCount(0);
});
