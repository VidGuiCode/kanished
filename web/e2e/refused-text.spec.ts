// refused-text.spec.ts: text a person typed is never lost silently. A change the server refuses
// after the field was cleared (a full room) gives its text back and says so inside the open card.
import { expect, test } from "@playwright/test";
import { addCard, createRoom, mark, waitForStoredChanges } from "./helpers";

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
