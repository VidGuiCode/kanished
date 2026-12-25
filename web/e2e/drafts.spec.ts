// drafts.spec.ts (P2-FIX-31, UX audit 2026-12-10 findings 12 and 19): text typed into a card and
// not saved is never thrown away. Closing the card (Escape, the Close button, a click beside it)
// keeps it, and it is back in its field when the card opens again; Escape inside an open editor
// only leaves that editor; after Escape or Save the focus is on the button that opened the editor.
// The drafts live in memory only: nothing of them is in the browser's storage, and the teardown
// scan proves that none reached the server's disk (every draft carries the run's marker).
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, createRoom, mark, onLayer, waitForStoredChanges } from "./helpers";

const T = 5000;

async function openCard(page: Page, title: string): Promise<void> {
  await page.locator(".card", { hasText: title }).first().click();
  await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
}

// focusKey reads the data-focus-key of the element that has the focus.
function focusKey(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.getAttribute("data-focus-key") ?? null);
}

test.describe("unsaved text in a card (P2-FIX-31)", () => {
  test.describe.configure({ timeout: 60_000 });

  test("closing a card keeps what was typed, in every field, and nothing reaches storage", async ({ page }) => {
    await createRoom(page, { roomName: `Drafts ${mark()}` });
    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    const other = `Other ${mark()}`;
    await addCard(page, "To do", other);
    const desc = `Draft-desc ${mark()}`;
    const comment = `Draft-comment ${mark()}`;
    const item = `Draft-item ${mark()}`;
    const linkTitle = `Draft-link ${mark()}`;
    const url = "https://example.com/draft-url";

    // 1. Description, then a click beside the card: the card closes, the text stays.
    await openCard(page, title);
    await page.locator(".card-panel-add-desc").click();
    await page.locator(".card-panel-desc-input").fill(desc);
    await page.mouse.click(10, (page.viewportSize()?.height ?? 600) - 10);
    await expect(page.locator(".card-panel")).toHaveCount(0);

    await openCard(page, title);
    await expect(page.locator(".card-panel-desc-input")).toHaveValue(desc);
    await expect(page.locator(".card-panel-desc-editor .draft-note")).toContainText("Your unsaved text is back.");

    // 2. The always-open fields, then the Close button.
    await page.locator(".comment-add-input").fill(comment);
    await page.locator(".checklist-add-input").fill(item);
    await page.locator(".link-open").click();
    await page.locator(".link-url-input").fill(url);
    await page.locator(".link-title-input").fill(linkTitle);
    await page.locator(".card-panel-close").click();
    await expect(page.locator(".card-panel")).toHaveCount(0);

    // Another card has none of it.
    await openCard(page, other);
    await expect(page.locator(".card-panel-desc-input")).toHaveCount(0);
    await expect(page.locator(".comment-add-input")).toHaveValue("");
    await expect(page.locator(".checklist-add-input")).toHaveValue("");
    // 3. Escape from a field that is no editor closes the card; its text stays too.
    await page.locator(".comment-add-input").fill(`${comment} other`);
    await page.keyboard.press("Escape");
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await openCard(page, other);
    await expect(page.locator(".comment-add-input")).toHaveValue(`${comment} other`);
    await page.keyboard.press("Escape");

    await openCard(page, title);
    await expect(page.locator(".card-panel-desc-input")).toHaveValue(desc);
    await expect(page.locator(".comment-add-input")).toHaveValue(comment);
    await expect(page.locator(".checklist-add-input")).toHaveValue(item);
    await expect(page.locator(".link-url-input")).toHaveValue(url);
    await expect(page.locator(".link-title-input")).toHaveValue(linkTitle);

    // Nothing was sent, and no draft is in the browser's storage (rule 10).
    const stored = await page.evaluate(() => {
      const all: string[] = [document.cookie];
      for (const s of [localStorage, sessionStorage]) {
        for (let i = 0; i < s.length; i++) all.push(s.getItem(s.key(i) ?? "") ?? "");
      }
      return all.join("\n");
    });
    expect(stored).not.toContain("Draft-");
    expect(stored).not.toContain("draft-url");

    // Saving uses the kept text and clears the draft.
    await page.locator(".card-panel-save").click();
    await expect(page.locator(".card-panel .md")).toContainText(desc, { timeout: T });
    await expect.poll(() => focusKey(page), { timeout: T }).toBe("panel:edit-desc");
    await page.locator(".comment-add-button").click();
    await expect(page.locator(".comment-text", { hasText: comment })).toBeVisible({ timeout: T });
    await expect(page.locator(".comment-add-input")).toHaveValue("");
    await page.locator(".card-panel-close").click();
    await openCard(page, title);
    await expect(page.locator(".card-panel-desc-input")).toHaveCount(0);
    await expect(page.locator(".comment-add-input")).toHaveValue("");
    // The checklist and link drafts are still waiting.
    await expect(page.locator(".checklist-add-input")).toHaveValue(item);
    await expect(page.locator(".link-title-input")).toHaveValue(linkTitle);

    // A reload ends the session: the drafts were in memory only.
    await page.keyboard.press("Escape");
    await waitForStoredChanges(page);
    await onLayer(page, 0);
    await page.reload();
    await page.waitForSelector("main.board");
    await openCard(page, title);
    await expect(page.locator(".checklist-add-input")).toHaveValue("");
    await page.locator(".link-open").click(); // no draft is left that would open the form by itself
    await expect(page.locator(".link-url-input")).toHaveValue("");
    await expect(page.locator(".link-title-input")).toHaveValue("");
  });

  test("Escape in an editor only leaves the editor, and the focus returns to its button", async ({ page }) => {
    await createRoom(page, { roomName: `Drafts focus ${mark()}` });
    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    await openCard(page, title);
    const panel = page.locator(".card-panel");

    // Description: Escape in the text box, then from Save.
    await page.locator(".card-panel-add-desc").click();
    await expect(page.locator(".card-panel-desc-input")).toBeFocused();
    await page.keyboard.type(`Desc ${mark()}`);
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.locator(".card-panel-desc-input")).toHaveCount(0);
    await expect(page.locator(".card-panel-add-desc")).toBeFocused();
    await page.keyboard.press("Enter"); // the focused button opens the editor again
    await expect(page.locator(".card-panel-desc-input")).toHaveValue(`Desc ${mark()}`);
    await page.locator(".card-panel-save").focus();
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.locator(".card-panel-add-desc")).toBeFocused();
    // Cancel drops the text.
    await page.keyboard.press("Enter");
    await page.locator(".card-panel-cancel").click();
    await expect(page.locator(".card-panel-add-desc")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".card-panel-desc-input")).toHaveValue("");
    await expect(page.locator(".draft-note")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Title: Escape keeps the card and the text, the focus is on "Edit title"; Enter saves.
    await page.locator(".card-panel-edit-title").click();
    await expect(page.locator(".card-panel-title-input")).toBeFocused();
    await page.keyboard.press("End"); // the editor opens with its text selected
    await page.keyboard.type(" more");
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.locator(".card-panel-title")).toHaveText(title);
    await expect(page.locator(".card-panel-edit-title")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".card-panel-title-input")).toHaveValue(`${title} more`);
    // Discard with the mouse must not save the dropped text through the field's blur.
    await page.locator(".card-panel-title-row .draft-discard").click();
    await expect(page.locator(".card-panel-title-input")).toHaveValue(title);
    await expect(page.locator(".card-panel-title-input")).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.type(" v2");
    await page.keyboard.press("Enter");
    await expect(page.locator(".card-panel-title")).toHaveText(`${title} v2`, { timeout: T });
    await expect(page.locator(".card-panel-edit-title")).toBeFocused();

    // Checklist item: Escape and Save both give the focus to the item's menu button, which
    // holds "Edit" (P2-FIX-40).
    await page.locator(".checklist-add-input").fill(`Item ${mark()}`);
    await page.locator(".checklist-add-input").press("Enter");
    await expect(page.locator(".checklist-item")).toHaveCount(1, { timeout: T });
    await page.locator(".checklist-item-menu").click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    await expect(page.locator(".checklist-edit-input")).toBeFocused();
    await page.keyboard.type(" edited");
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.locator(".checklist-edit-input")).toHaveCount(0);
    await expect(page.locator(".checklist-item-menu")).toBeFocused();
    await page.keyboard.press("Enter"); // the menu opens with the focus on "Edit"
    await expect(page.getByRole("menuitem", { name: "Edit", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".checklist-edit-input")).toHaveValue(`Item ${mark()} edited`);
    await page.locator(".checklist-edit-input").press("Enter");
    await expect(page.locator(".checklist-text")).toHaveText(`Item ${mark()} edited`, { timeout: T });
    await expect(page.locator(".checklist-item-menu")).toBeFocused();

    // Comment: the same.
    await page.locator(".comment-add-input").fill(`Comment ${mark()}`);
    await page.locator(".comment-add-button").click();
    await expect(page.locator(".comment")).toHaveCount(1, { timeout: T });
    await page.locator(".comment-edit").click();
    await expect(page.locator(".comment-edit-input")).toBeFocused();
    await page.keyboard.type(" edited");
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.locator(".comment-edit")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".comment-edit-input")).toHaveValue(`Comment ${mark()} edited`);
    await page.locator(".comment-edit-save").click();
    await expect(page.locator(".comment-text")).toHaveText(`Comment ${mark()} edited`, { timeout: T });
    await expect(page.locator(".comment-edit")).toBeFocused();

    // Outside every editor Escape closes the card, and the focus is on the card's tile.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".card", { hasText: `${title} v2` }).first()).toBeFocused();
  });

  test("a description the server could not store stays in its editor, with the reason in the card", async ({ page }) => {
    await createRoom(page, { roomName: `Large ${mark()}` });
    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    await openCard(page, title);
    await page.locator(".card-panel-add-desc").click();
    const text = `${mark()} ${"漢".repeat(17_000)}`; // under 20,000 characters, over 64 KiB
    await page.locator(".card-panel-desc-input").fill(text);
    await page.locator(".card-panel-save").click();
    await expect(page.locator(".card-panel > .state-error")).toHaveText("This is too large to save.", { timeout: T });
    await expect(page.locator(".card-panel-desc-input")).toHaveValue(text);
  });
});
