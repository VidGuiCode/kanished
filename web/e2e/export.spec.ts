// export.spec.ts (P4-03, FR-BURN-01): every role saves the room as a Markdown file and a JSON file, on a desktop and on a
// phone. The files are made in the browser: no request leaves it, so it works offline too.
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { addCard, back, boxOf, card, collectRequests, createRoom, mark, openViewer, roomMenu, waitForStoredChanges } from "./helpers";

const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const DAY = 86_400_000;

const exportDialog = (page: Page) => page.getByRole("dialog", { name: "Export this room" });

// press presses a button of the dialog and gives the file that comes. Each press saves one file: a browser can keep
// back the second one of two and the page is not told, but the Chromium of this suite takes every file.
async function press(page: Page, kind: "Markdown" | "JSON"): Promise<{ name: string; text: string }> {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    exportDialog(page).getByRole("button", { name: `Download ${kind}` }).click(),
  ]);
  return { name: file.suggestedFilename(), text: await readFile(await file.path(), "utf-8") };
}

// filledRoom makes a room with a card in "To do" and an archived one, and returns its links and titles.
async function filledRoom(page: Page): Promise<{ view: string; open: string; gone: string }> {
  const { view } = await createRoom(page, { roomName: `Export ${mark()}`, displayName: "Ana" });
  const open = `Open ${mark()}`;
  const gone = `Gone ${mark()}`;
  await addCard(page, "To do", open);
  await addCard(page, "To do", gone);
  await card(page, gone).click();
  await page.locator(".card-panel").getByRole("button", { name: "Archive" }).click();
  await expect(page.locator(".card-panel")).toHaveCount(0);
  await waitForStoredChanges(page);
  return { view, open, gone };
}

for (const phone of [false, true]) {
  test(`a view link saves both files with all their content, without a request (${phone ? "phone" : "desktop"})`, async ({ page, browser }) => {
    const { view, open, gone } = await filledRoom(page);
    const ctx = await browser.newContext(phone ? PHONE : {});
    const viewer = await ctx.newPage();
    await openViewer(viewer, view);
    await expect(card(viewer, open)).toBeVisible();
    await roomMenu(viewer, "export");
    const dialog = exportDialog(viewer);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Kanished cannot open it as a board again.");
    await expect(dialog.getByRole("checkbox")).toBeChecked();
    if (phone) for (const el of await dialog.locator("label, button").all()) expect((await boxOf(el)).height).toBeGreaterThanOrEqual(44);

    const requests = collectRequests(viewer);
    const md = await press(viewer, "Markdown");
    const json = await press(viewer, "JSON");
    expect(requests.filter((r) => !r.url.startsWith("blob:") && !/\/(presence|stream)/.test(r.url))).toEqual([]);
    expect(md.name).toMatch(/^export-[a-z0-9-]+-\d{4}-\d\d-\d\d\.md$/);
    expect(json.name).toBe(md.name.replace(/md$/, "json"));
    const { text } = md;
    expect(text).toMatch(/^# Export .*\n\nExported from Kanished on /);
    expect(text).toContain("- Ana (person)");
    for (const column of ["To do", "Doing", "Done"]) expect(text).toContain(`\n## ${column}\n`);
    expect(text).toContain(`\n### ${open}\n`);
    expect(text.indexOf(gone)).toBeGreaterThan(text.indexOf("\n## Archived cards\n"));
    const data = JSON.parse(json.text) as { kanished: number; exportedAt: number; state: { name: string; cards: Record<string, { title: string; archived: boolean }> } };
    expect(Object.keys(data)).toEqual(["kanished", "exportedAt", "state"]);
    expect(data.kanished).toBe(1);
    expect(Math.abs(data.exportedAt - Date.now())).toBeLessThan(60_000);
    expect(Object.values(data.state.cards).map((c) => [c.title, c.archived]).sort()).toEqual([[gone, true], [open, false]]);

    // Without the archived cards, and with the browser's Back button out of the dialog.
    await dialog.getByText("Include archived cards").click();
    const only = await press(viewer, "Markdown");
    expect(only.text).toContain(open);
    expect(only.text).not.toContain(gone);
    await back(viewer, 1);
    await expect(dialog).toHaveCount(0);
    await expect(viewer.locator("main.board")).toBeVisible();
    await ctx.close();
  });
}

test("the export works without a connection", async ({ page }) => {
  const { open } = await filledRoom(page);
  await page.context().setOffline(true);
  await expect(page.locator(".banner-offline")).toBeVisible();
  await roomMenu(page, "export");
  expect((await press(page, "Markdown")).text).toContain(open);
  expect((await press(page, "JSON")).text).toContain(open);
});

test("“Export now” of the banner opens it, and the focus comes back to that button", async ({ page }) => {
  await page.clock.install();
  await createRoom(page);
  await addCard(page, "To do", `Card ${mark()}`);
  await waitForStoredChanges(page);
  await page.clock.fastForward(25 * DAY);
  const now = page.locator(".timer-banner").getByRole("button", { name: "Export now" });
  await now.focus();
  await page.keyboard.press("Enter");
  await expect(exportDialog(page).getByRole("button", { name: "Download Markdown" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(exportDialog(page)).toHaveCount(0);
  await expect(now).toBeFocused();
});
