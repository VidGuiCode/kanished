// panels-lists.spec.ts (P2-FIX-36): the People, Archived, Labels and Activity panels. A revoked
// agent needs the real server (the token list), and the layout of a row, the colours of a dot and
// a line that does not break exist only in a browser with the real stylesheet.
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { importKey } from "../src/crypto/aead";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { newId } from "../src/crypto/secrets";
import { encryptPayload } from "../src/model/codec";
import { addCard, backToBoard, baseUrl, boxOf, card, createRoom, expectOnTop, labelMenu, mark, openWay, ownerLinkFromDevice, roomMenu, waitForStoredChanges } from "./helpers";

const T = 10_000;

function colours(loc: Locator): Promise<{ fill: string; ring: string; text: string }> {
  return loc.first().evaluate((el) => {
    const s = getComputedStyle(el);
    return { fill: s.backgroundColor, ring: s.borderTopColor, text: s.color };
  });
}

// closePanels closes what is open with Escape. A picker that is open inside a card takes the first
// Escape for itself, so the key is pressed until nothing is left.
async function closePanels(page: Page): Promise<void> {
  await expect(async () => {
    if ((await page.locator(".side-panel, .card-panel").count()) > 0) await page.keyboard.press("Escape");
    await expect(page.locator(".side-panel, .card-panel")).toHaveCount(0, { timeout: 500 });
  }).toPass({ timeout: T });
}

test.describe("panels and lists (P2-FIX-36)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await createRoom(page, { roomName: `Panels ${mark()}`, displayName: `Ana ${mark()}` });
  });

  test("an agent whose token was revoked is marked in People and history and is not offered in Assign", async ({ page }) => {
    const agent = `Agent ${mark()}`;
    const title = `Task ${mark()}`;
    await addCard(page, "To do", title);

    await roomMenu(page, "tokens");
    await openWay(page, "Private");
    await page.fill(".token-name-input", agent);
    await page.click(".token-create");
    await page.click(".token-done");
    await expect(page.locator(".token-row", { hasText: agent })).toBeVisible({ timeout: T });
    await backToBoard(page);

    // While its token is active the agent can be assigned.
    await card(page, title).click();
    const panel = page.locator(".card-panel");
    await panel.locator(".assignee-assign").click();
    await panel.locator(".assignee-option", { hasText: agent }).locator("input").check();
    await expect(panel.locator(".assignee-name")).toHaveText(agent);
    await waitForStoredChanges(page);
    await panel.locator(".assignee-assign").click(); // close the picker
    await closePanels(page);

    // Revoke the token.
    await roomMenu(page, "tokens");
    const row = page.locator(".token-row", { hasText: agent });
    await row.locator(".token-revoke").click();
    await page.locator(".dialog-confirm").click();
    await expect(row).toHaveCount(0, { timeout: T });
    await backToBoard(page);

    // People: still listed, marked, in muted text.
    await roomMenu(page, "people");
    const people = page.locator(".members-panel");
    const gone = people.locator(".member-row.is-revoked");
    await expect(gone).toHaveCount(1, { timeout: T });
    await expect(gone.locator(".member-name")).toHaveText(`${agent} (revoked)`);
    await expect(gone.locator(".member-kind")).toHaveText("Agent");
    expect(await people.locator(".member-row").last().getAttribute("class")).toContain("is-revoked");
    const muted = await people.locator(".member-kind").first().evaluate((el) => getComputedStyle(el).color);
    expect(await gone.locator(".member-name").evaluate((el) => getComputedStyle(el).color)).toBe(muted);
    await closePanels(page);

    // The card: the agent stays on it, marked; Assign no longer offers it; the history names it.
    await card(page, title).click();
    await expect(panel.locator(".assignee-name")).toHaveText(`${agent} (revoked)`);
    await panel.locator(".assignee-assign").click();
    await expect(panel.locator(".assignee-option").first()).toBeVisible();
    await expect(panel.locator(".assignee-option", { hasText: agent })).toHaveCount(0);
    await panel.locator(".history-toggle").click();
    await expect(panel.locator(".history-line", { hasText: `assigned ${agent} (revoked)` })).toHaveCount(1);
    // It can still be taken off the card.
    await panel.locator(".assignee-remove").click();
    await expect(panel.locator(".assignee-row")).toHaveCount(0);
    await waitForStoredChanges(page);
  });

  test("every Archived row has the same two lines and an edge of its own, whatever the title's length", async ({ page }) => {
    const short = `A ${mark()}`;
    const long = `A much longer card title that cannot fit on one line of the panel ${mark()}`;
    for (const title of [short, long]) {
      await addCard(page, "To do", title);
      await card(page, title).click();
      await page.click(".card-panel-archive");
      await closePanels(page);
    }
    await roomMenu(page, "archived");
    const rows = page.locator(".archived-panel .archived-row");
    await expect(rows).toHaveCount(2);
    // The pointer is still where the menu's item was, which is now over a button of the panel, and
    // a button under the pointer lifts by 1 px (P2-FIX-38). The rows are measured at rest.
    await page.mouse.move(8, 400);

    const shape = async (row: Locator) => {
      const [r, title, where, restore, del] = await Promise.all([
        boxOf(row),
        boxOf(row.locator(".archived-card")),
        boxOf(row.locator(".archived-column")),
        boxOf(row.locator(".archived-restore")),
        boxOf(row.locator(".archived-delete")),
      ]);
      // inner is the row's height without its border.
      const inner = await row.evaluate((el) => el.clientHeight);
      return { r, inner, title, where, restore, del };
    };
    await waitForStoredChanges(page);
    const a = await shape(rows.nth(0));
    const b = await shape(rows.nth(1));
    for (const s of [a, b]) {
      // Line 1: the title, alone. Line 2: where it was on the left, the two buttons on the right.
      expect(s.title.y + s.title.height).toBeLessThanOrEqual(s.restore.y + 1);
      expect(s.where.x).toBe(s.title.x);
      expect(s.restore.y).toBe(s.del.y);
      expect(s.where.y + s.where.height / 2).toBeGreaterThan(s.restore.y);
      expect(s.where.y + s.where.height / 2).toBeLessThan(s.restore.y + s.restore.height);
      expect(s.where.x + s.where.width).toBeLessThanOrEqual(s.restore.x);
    }
    // The buttons stand in the same place in both rows.
    expect(a.restore.x).toBe(b.restore.x);
    expect(a.del.x).toBe(b.del.x);
    expect(a.restore.y - (a.title.y + a.title.height)).toBe(b.restore.y - (b.title.y + b.title.height));
    // One of the titles wraps, and the long row is the taller one only by that.
    const taller = a.title.height > b.title.height ? a : b;
    const flat = taller === a ? b : a;
    expect(taller.title.height).toBeGreaterThan(flat.title.height);
    expect(taller.inner - flat.inner).toBe(taller.title.height - flat.title.height);
    // Every row is a piece of paper of its own, with a gap to the next one (P2-FIX-54).
    const borders = await rows.evaluateAll((els) => els.map((el) => getComputedStyle(el).borderTopWidth));
    expect(borders).toEqual(["1px", "1px"]);
    expect(Math.abs(a.r.y - b.r.y)).toBeGreaterThanOrEqual((a.r.y < b.r.y ? a : b).r.height + 8);
  });

  test("a label's colour is chosen with the same dots when it is made and when it is changed; a dot has the chip's colours", async ({ page }) => {
    const name = `Bug ${mark()}`;
    await roomMenu(page, "labels");
    const panel = page.locator(".labels-panel");
    await panel.locator(".label-name-input").fill(name);
    await panel.locator(".label-new .label-swatch:has(.swatch-red)").click();
    await expect(panel.locator(".label-new .label-colour-name")).toHaveText("Red");
    await panel.locator(".label-create").click();
    const chip = panel.locator(".label-row .label-chip", { hasText: name });
    await expect(chip).toHaveAttribute("data-color", "red");
    // The server's answer builds the panel again. A style is read once, so it is read after that:
    // an element that the rebuild took out of the page has no computed colours.
    await waitForStoredChanges(page);

    // The red dot shows the chip it made: the same fill, and a ring in the chip's text colour.
    const red = await colours(chip);
    const redDot = await colours(panel.locator(".label-new .swatch-red"));
    expect(redDot.fill).toBe(red.fill);
    expect(redDot.ring).toBe(red.text);

    // Changing the colour: the same nine dots under the row, no select.
    await expect(panel.locator("select")).toHaveCount(0);
    const button = panel.locator(".label-menu-button");
    await labelMenu(page, name, "Colour");
    const dots = panel.locator(".label-row-colours");
    await expect(dots.locator(".label-swatch")).toHaveCount(9);
    await expect(dots.locator("input:checked")).toHaveValue("red");
    await expect(dots.locator("input:checked")).toBeFocused();
    const size = async (loc: Locator) => {
      const b = await boxOf(loc);
      return `${b.width}x${b.height}`;
    };
    expect(await size(dots.locator(".swatch-teal"))).toBe(await size(panel.locator(".label-new .swatch-teal")));
    // The dots are under the row's chip and buttons, inside the row.
    const rowBox = await boxOf(panel.locator(".label-row"));
    const dotsBox = await boxOf(dots);
    expect(dotsBox.y).toBeGreaterThan((await boxOf(button)).y);
    expect(dotsBox.y + dotsBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + 1);

    await dots.locator(".label-swatch:has(.swatch-teal)").click();
    await expect(chip).toHaveAttribute("data-color", "teal");
    await expect(dots.locator(".label-colour-name")).toHaveText("Teal");
    await waitForStoredChanges(page);
    const teal = await colours(chip);
    const tealDot = await colours(dots.locator(".swatch-teal"));
    expect(tealDot.fill).toBe(teal.fill);
    expect(tealDot.ring).toBe(teal.text);
    expect(teal.fill).not.toBe(red.fill);

    // The entry closes the dots again, and the button of the menu has the focus.
    await labelMenu(page, name, "Colour");
    await expect(dots).toHaveCount(0);
    await expect(button).toBeFocused();
  });

  test("History and Activity name the checklist item, the link and the label; the time stays in one piece", async ({ page }) => {
    const title = `Named ${mark()}`;
    const item = `Check PR ${mark()}`;
    const label = `bug ${mark()}`;
    await roomMenu(page, "labels");
    await page.fill(".labels-panel .label-name-input", label);
    await page.click(".labels-panel .label-create");
    await expect(page.locator(".labels-panel .label-chip", { hasText: label })).toBeVisible();
    await closePanels(page);

    await addCard(page, "To do", title);
    await card(page, title).click();
    const panel = page.locator(".card-panel");
    await panel.locator(".checklist-add-input").fill(item);
    await panel.locator(".checklist-add-button").click();
    await expect(panel.locator(".checklist-item")).toHaveCount(1);
    await panel.locator(".checklist-item input[type=checkbox]").check();
    await panel.locator(".label-edit").click();
    await panel.locator(".label-option", { hasText: label }).locator("input").check();
    await waitForStoredChanges(page);

    await panel.locator(".history-toggle").click();
    const history = panel.locator(".history-line");
    await expect(history.filter({ hasText: `added the label “${label}”` })).toHaveCount(1);
    await expect(history.filter({ hasText: `marked the checklist item “${item}” as done` })).toHaveCount(1);
    await expect(history.filter({ hasText: `added the checklist item “${item}”` })).toHaveCount(1);
    await closePanels(page);

    await roomMenu(page, "activity");
    const lines = page.locator(".activity-panel .activity-line");
    await expect(lines.filter({ hasText: `created the label “${label}”` })).toHaveCount(1);
    await expect(lines.filter({ hasText: `added the label “${label}” to “${title}”` })).toHaveCount(1);
    const ticked = lines.filter({ hasText: `marked the checklist item “${item}” as done on “${title}”` });
    await expect(ticked).toHaveCount(1);

    // The time and "via owner link" are one piece on one line of text, under the sentence.
    const when = ticked.locator(".activity-when");
    await expect(when).toHaveText(/ago via owner link$|^just now via owner link$/);
    const whenBox = await boxOf(when);
    const lineHeight = await when.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
    expect(whenBox.height).toBeLessThan(lineHeight * 1.5);
    const sentence = await boxOf(ticked.locator("strong"));
    expect(whenBox.y).toBeGreaterThan(sentence.y + sentence.height - 1);
    expect(whenBox.x).toBe(sentence.x);

    // The card's name in the line opens the card.
    await ticked.locator(".activity-card").click();
    await expect(page.locator(".card-panel .card-panel-title")).toHaveText(title);
  });

  test("“Show more” of Activity is under no other text", async ({ page }) => {
    await waitForStoredChanges(page);
    const { roomId, key, secret } = parseLink(await ownerLinkFromDevice(page));
    const imported = await importKey(key);
    const by = await page.evaluate(() => (JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as { memberId: string }[])[0]!.memberId);
    const events = await Promise.all(Array.from({ length: 60 }, async (_, i) => ({
      id: newId(16),
      blob: await encryptPayload(imported, roomId, { v: 1, type: "room.renamed", by, at: Date.now(), data: { name: `Name ${i} ${mark()}` } }),
    })));
    const res = await fetch(`${baseUrl()}/api/v1/rooms/${roomId}/events/batch`, {
      method: "POST", headers: { Authorization: `Bearer ${b64u(secret)}`, "Content-Type": "application/json" }, body: JSON.stringify({ events }),
    });
    expect(res.status).toBe(201);
    await expect(page.locator(".board-name")).toHaveText(`Name 59 ${mark()}`);
    await roomMenu(page, "activity");
    const more = page.locator(".activity-more");
    const note = page.locator(".activity-note");
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 800 });
      await note.scrollIntoViewIfNeeded();
      await expectOnTop(more);
      const box = await boxOf(more);
      expect((await boxOf(note)).y).toBeGreaterThanOrEqual(box.y + box.height);
    }
    await more.click();
    await expect(page.locator(".activity-panel .activity-line")).toHaveCount(62);
  });
});
