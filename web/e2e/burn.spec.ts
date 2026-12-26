// burn.spec.ts (P4-04): the owner burns the room, once with a request of the test and once in the Room menu, on a
// desktop and on a phone. Every open board switches to the page of a room that is gone, asks the server for nothing
// more, and hands back what somebody typed. No link opens the room again, and its files are gone.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { addCard, back, baseUrl, boxOf, collectRequests, createRoom, mark, onLayer, openAndJoin, roomMenu, saveCode, waitForStoredChanges } from "./helpers";

const TITLE = "This room no longer exists";

// send makes a request about the room of a link, with the secret of that link.
function send(link: string, method: "GET" | "DELETE"): Promise<Response> {
  const { roomId, secret } = parseLink(link);
  return fetch(`${baseUrl()}/api/v1/rooms/${roomId}`, { method, headers: { Authorization: `Bearer ${b64u(secret)}` } });
}

async function filesOf(link: string): Promise<string[]> {
  const names = await readdir(join(process.env.KANISHED_E2E_DATA ?? "", "rooms"));
  return names.filter((n) => n.startsWith(parseLink(link).roomId));
}

const title = (page: Page) => page.locator(".problem-page h2");

test("a burn: open boards switch to the page at once and stay silent, no link opens the room, its files are gone", async ({ page, browser }) => {
  const { owner, edit, view, roomName } = await createRoom(page, { roomName: `Burn ${mark()}` });
  const card = `Card ${mark()}`;
  await addCard(page, "To do", card);
  await waitForStoredChanges(page);
  const memberCtx = await browser.newContext({ reducedMotion: "reduce" });
  const viewCtx = await browser.newContext({ reducedMotion: "reduce" });
  try {
    const member = await memberCtx.newPage();
    await openAndJoin(member, edit, `Mem ${mark()}`);
    await waitForStoredChanges(member);
    const viewer = await viewCtx.newPage();
    await viewer.goto(view);
    await expect(viewer.locator(".card", { hasText: card })).toBeVisible();
    // The member is writing when the room goes.
    const text = `Long text ${mark()}`;
    await member.locator(".card", { hasText: card }).click();
    await member.locator(".card-panel-add-desc").click();
    await member.locator(".card-panel-desc-input").fill(text);

    const pages = [page, member, viewer];
    for (const p of pages) await p.evaluate(() => ((window as unknown as { stayed: boolean }).stayed = true));
    const requests = pages.map((p) => collectRequests(p));
    expect(await filesOf(owner)).not.toEqual([]);
    expect((await send(edit, "DELETE")).status).toBe(403);
    expect((await send(owner, "DELETE")).status).toBe(204);

    await Promise.all(pages.map((p) => expect(title(p)).toHaveText(TITLE, { timeout: 2000 })));
    for (const reqs of requests) reqs.length = 0; // what a board had on its way when the room went, like who writes where
    for (const p of pages) {
      expect(await p.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true); // no reload
      await expect(p.locator("main.board, .card-panel, .toast-alert")).toHaveCount(0);
      expect(await p.locator("body").innerText()).not.toContain(roomName);
      // What makes a board ask again: the tab comes back, and the network does.
      await p.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
      });
    }
    await expect(member.locator(".unsaved-text-value")).toHaveValue(text);
    expect(await filesOf(owner)).toEqual([]);

    // Every former link gets the same answer and the same page, in the browser that knew the room and in a new one.
    for (const link of [owner, edit, view]) expect((await send(link, "GET")).status).toBe(404);
    const freshCtx = await browser.newContext();
    const fresh = await freshCtx.newPage();
    for (const link of [edit, view, owner]) {
      await fresh.goto(link);
      await expect(title(fresh)).toHaveText(TITLE);
      await fresh.goto("about:blank");
    }
    await expect(fresh.locator(".link-replaced-remove")).toHaveCount(0);
    await freshCtx.close();
    for (const [i, reqs] of requests.entries()) {
      expect(reqs.filter((r) => r.url.includes("/api/")).map((r) => `${i}: ${r.method} ${r.url}`)).toEqual([]);
    }

    await viewer.reload();
    await expect(title(viewer)).toHaveText(TITLE);
    await viewer.getByRole("button", { name: "Remove from this device" }).click();
    await expect(viewer.locator(".toast")).toContainText("Removed from this device.");
    await expect(viewer.getByRole("button", { name: "Back to start" })).toBeFocused();
    expect(await viewer.evaluate(() => localStorage.getItem("kanished.rooms.v1"))).toBe("[]");

    // The owner never saved the key, and a backup of the server can bring the room back: that is asked first.
    const removeButton = page.getByRole("button", { name: "Remove from this device" });
    await removeButton.click();
    await expect(page.locator(".dialog")).toContainText("You have not saved the owner key.");
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
    await back(page, 1); // the question is a layer: Back closes it and nothing else
    await expect(page.locator(".dialog")).toHaveCount(0);
    await expect(title(page)).toHaveText(TITLE);
    await removeButton.click();
    await page.locator(".dialog-confirm").click();
    await expect(removeButton).toHaveCount(0);
    // No word about a room that this browser does not keep.
    await expect(page.locator("body")).not.toContainText("you can lose the room");
    await page.getByRole("button", { name: "Back to start" }).click();
    await expect(page).toHaveURL(`${baseUrl()}/`);
  } finally {
    await memberCtx.close();
    await viewCtx.close();
  }
});

const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };

for (const phone of [false, true]) {
  test(`the owner burns the room in the Room menu (${phone ? "phone, with a personal code" : "desktop"})`, async ({ browser }) => {
    const ctx = await browser.newContext({ reducedMotion: "reduce", ...(phone ? PHONE : {}) });
    const memberCtx = await browser.newContext({ reducedMotion: "reduce" });
    try {
      const page = await ctx.newPage();
      const kept = `Kept ${mark()}`;
      const { owner, edit, view, roomName } = await createRoom(page, { roomName: `Burn  me ${mark()}` });
      const card = `Card ${mark()}`;
      await addCard(page, "To do", card);
      await waitForStoredChanges(page);
      if (phone) {
        await createRoom(page, { roomName: kept });
        await saveCode(page);
        await page.locator(".device-rooms-open", { hasText: "Burn" }).click();
        await page.waitForSelector("main.board");
      }
      const member = await memberCtx.newPage();
      await openAndJoin(member, edit, `Mem ${mark()}`);
      await waitForStoredChanges(member);

      await roomMenu(page, "burn");
      const dialog = page.getByRole("dialog", { name: "Burn this room?" });
      const save = dialog.getByRole("button", { name: "Save an export first" });
      await expect(save).toBeFocused(); // on a phone no keyboard covers the offer
      const burn = dialog.getByRole("button", { name: "Burn room" });
      const field = dialog.getByLabel("Room name");
      if (phone) for (const el of await dialog.locator("button, input").all()) expect((await boxOf(el)).height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

      // The export comes first, and Back closes one dialog at a time.
      await save.click();
      const exported = page.getByRole("dialog", { name: "Export this room" });
      const [file] = await Promise.all([page.waitForEvent("download"), exported.getByRole("button", { name: "Download JSON" }).click()]);
      expect(file.suggestedFilename()).toMatch(/\.json$/);
      await back(page, 2);
      await expect(exported).toHaveCount(0);
      await expect(field).toBeFocused();

      await field.fill(roomName.toLowerCase());
      await expect(burn).toBeDisabled();
      await field.fill(roomName.replace(/ +/g, " ")); // as the page shows it
      await expect(burn).toBeEnabled();
      expect(await filesOf(owner)).not.toEqual([]);
      const from = Date.now();
      await burn.click();
      await expect(title(member)).toHaveText(TITLE, { timeout: 2000 });
      expect(Date.now() - from).toBeLessThan(2000);
      await expect(page.locator(".problem-page")).toContainText("You burned this room.");
      await expect(member.locator(".problem-page")).toContainText("It was burned by its owner, or it expired");
      await expect(page.locator(".dialog")).toHaveCount(0);

      for (const link of [owner, edit, view]) {
        const answer = await send(link, "GET");
        expect(answer.status).toBe(404);
        expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("room_not_found");
      }
      expect(await filesOf(owner)).toEqual([]);

      // The room is not in the list of this browser any more, and not in the one of the code.
      await expect(page.getByRole("button", { name: "Remove from" })).toHaveCount(0);
      await page.getByRole("button", { name: "Back to start" }).click();
      await expect(page.locator(".create-form, #room-name").first()).toBeVisible();
      await expect(page.locator(".device-rooms-open")).toHaveText(phone ? [kept] : []);
      await page.reload();
      await expect(page.locator(".create-form, #room-name").first()).toBeVisible();
      await expect(page.locator(".device-rooms-open")).toHaveText(phone ? [kept] : []);
    } finally {
      await ctx.close();
      await memberCtx.close();
    }
  });
}

test("the answer to the burn is lost: the page looks whether the room is gone, and says that this person burned it", async ({ page }) => {
  const { owner, roomName } = await createRoom(page, { roomName: `Burn ${mark()}` });
  await waitForStoredChanges(page);
  await page.route("**/api/v1/rooms/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await roomMenu(page, "burn");
  await page.getByLabel("Room name").fill(roomName);
  await page.keyboard.press("Enter");
  await expect(page.locator(".problem-page")).toContainText("You burned this room.");
  expect(await filesOf(owner)).toEqual([]);
});

test("a reload after the burn says again that this person burned the room", async ({ page }) => {
  const { roomName } = await createRoom(page, { roomName: `Ana\u2019s \u201cplan\u201d ${mark()}` });
  await waitForStoredChanges(page);
  await roomMenu(page, "burn");
  const dialog = page.getByRole("dialog", { name: "Burn this room?" });
  // A phone puts in curly signs by itself; a keyboard has the straight ones.
  await dialog.getByLabel("Room name").pressSequentially(`Ana's "plan" ${mark()}`.toUpperCase());
  await expect(dialog.getByRole("alert")).toHaveText("This is not the name of the room.");
  await expect(dialog.getByRole("button", { name: "Burn room" })).toBeDisabled();
  await dialog.getByLabel("Room name").fill(roomName.replace("\u2019", "'").replace(/[\u201c\u201d]/g, '"'));
  await expect(dialog.getByRole("alert")).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(page.locator(".problem-page")).toContainText("You burned this room.");
  await onLayer(page, 0); // the entry of the page says who burned it, for the reload
  await page.reload();
  await expect(page.locator(".problem-page")).toContainText("You burned this room.");
  await page.getByRole("button", { name: "Back to start" }).click();
  await expect(page).toHaveURL(`${baseUrl()}/`);
});

test("a burn without an answer: when the room turns out to be there, a later burn by somebody else is not called the own one", async ({ page, context }) => {
  const { owner, roomName } = await createRoom(page, { roomName: `Burn ${mark()}` });
  await waitForStoredChanges(page);
  await roomMenu(page, "burn");
  await context.setOffline(true);
  await page.getByLabel("Room name").fill(roomName);
  await page.keyboard.press("Enter");
  await expect(page.locator(".dialog-error")).toContainText("the room may be burned already");
  await page.getByRole("button", { name: "Cancel" }).click();
  await context.setOffline(false);
  await expect(page.locator("main.board")).not.toHaveAttribute("data-offline", "true");
  await addCard(page, "To do", `Still used ${mark()}`);
  await waitForStoredChanges(page);
  expect((await send(owner, "DELETE")).status).toBe(204);
  await expect(page.locator(".problem-page")).toContainText("It was burned by its owner, or it expired");
  await expect(page.getByRole("button", { name: "Remove from this device" })).toBeVisible(); // it is asked first
});
