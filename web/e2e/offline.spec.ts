// offline.spec.ts (P2-20, FR-SYNC-03, FR-SYNC-01): the app shows "offline", keeps working, reconnects
// by itself and catches up on what it missed. Three failures are tested: the browser goes offline,
// one POST fails at the network layer, and the server itself goes away and comes back.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { addCard, baseUrl, card, createRoom, linksOf, mark, openAndJoin, openBoard, restartServer, roomMenu, waitForStoredChanges } from "./helpers";

const OFFLINE_TEXT = "Offline — reconnecting…";

// twoUsers creates a room and returns a second browser context that joined with the edit link.
async function twoUsers(page: Page, browser: Browser): Promise<{ b: Page; ctx: BrowserContext; roomId: string; ownerAuth: string }> {
  const { owner } = await createRoom(page, { roomName: `Offline ${mark()}`, displayName: `Ana ${mark()}` });
  const { edit } = await linksOf(owner);
  const ctx = await browser.newContext();
  const b = await ctx.newPage();
  await openAndJoin(b, edit, `Bo ${mark()}`);
  const parsed = parseLink(owner);
  return { b, ctx, roomId: parsed.roomId, ownerAuth: `Bearer ${b64u(parsed.secret)}` };
}

// titlesOf returns the tile titles of a column, in board order.
async function titlesOf(page: Page, columnTitle: string): Promise<string[]> {
  const col = page.locator("section.column", { has: page.locator(".column-title", { hasText: columnTitle }) }).first();
  return col.locator("button.card-open").allInnerTexts();
}

test.describe("offline and catch-up (P2-20)", () => {
  test("the offline banner shows, edits wait, and the missed cards arrive on reconnect", async ({ page, browser }) => {
    const { b, ctx } = await twoUsers(page, browser);
    try {
      await ctx.setOffline(true);
      await expect(b.locator(".banner-offline-title")).toHaveText(OFFLINE_TEXT, { timeout: 5000 });
      // No edit is offered while offline: the button is there and disabled (FR-SYNC-03).
      await expect(b.locator(".add-card").first()).toBeDisabled({ timeout: 5000 });

      const first = `While offline 1 ${mark()}`;
      const second = `While offline 2 ${mark()}`;
      await addCard(page, "To do", first);
      await addCard(page, "To do", second);
      await expect(card(b, first)).toHaveCount(0);

      await ctx.setOffline(false);
      await expect(b.locator(".banner-offline")).toHaveCount(0, { timeout: 10_000 });
      await expect(card(b, first)).toBeVisible({ timeout: 10_000 });
      await expect(card(b, second)).toBeVisible({ timeout: 10_000 });
      // Catch-up applies the events in the server's order, so the two cards sit in A's order.
      const titles = await titlesOf(b, "To do");
      expect(titles.indexOf(first)).toBeGreaterThanOrEqual(0);
      expect(titles.indexOf(second)).toBe(titles.indexOf(first) + 1);
    } finally {
      await ctx.close();
    }
  });

  test("the header says “You are offline” instead of who is online while the stream is offline (P2-FIX-24)", async ({ page, browser }) => {
    const { b, ctx } = await twoUsers(page, browser);
    try {
      // Presence can take a heartbeat to arrive, so one person is online (only Bo) or two (Bo and
      // Ana). The avatar stack says it in its name (P2-FIX-39).
      const count = /^People: 2 members, [12] online: /;
      const stack = b.locator(".people-stack-button");
      await expect(stack).toHaveAttribute("aria-label", count);
      await expect(stack.locator(".avatar.is-online").first()).toBeVisible();
      await ctx.setOffline(true);
      await expect(b.locator(".banner-offline-title")).toHaveText(OFFLINE_TEXT, { timeout: 5000 });
      await expect(stack).toHaveAttribute("aria-label", "People: 2 members. You are offline.", { timeout: 5000 });
      // Who is online is not known: no avatar carries the dot.
      await expect(stack.locator(".avatar.is-online")).toHaveCount(0);
      // The other browser is still connected and keeps its count.
      await expect(page.locator(".people-stack-button")).toHaveAttribute("aria-label", count);

      await ctx.setOffline(false);
      await expect(b.locator(".banner-offline")).toHaveCount(0, { timeout: 10_000 });
      await expect(stack).toHaveAttribute("aria-label", count, { timeout: 10_000 });
    } finally {
      await ctx.setOffline(false);
      await ctx.close();
    }
  });

  test("“You are offline” goes when the connection is back, also in a card, a panel, a dialog, the header and a toast (P3-FIX-13)", async ({ page, context }) => {
    const REFUSED = "You are offline. Changes are paused until the connection returns.";
    await createRoom(page, { roomName: `Refused ${mark()}` });
    await openBoard(page);
    const title = `Card ${mark()}`;
    await addCard(page, "To do", title);
    await waitForStoredChanges(page);
    // saves does something while the browser is offline, and lets the connection come back.
    const saves = async (line: Locator, act: () => Promise<void>, spoken = REFUSED): Promise<void> => {
      await context.setOffline(true);
      await expect(page.locator("#app .banner-offline-title")).toHaveText(OFFLINE_TEXT, { timeout: 5000 });
      await act();
      await expect(line).toHaveText(REFUSED);
      await expect(page.locator(".alert-region")).toHaveText(spoken);
      await context.setOffline(false);
      await expect(page.locator("#app .banner-offline")).toHaveCount(0, { timeout: 10_000 });
      await expect(line.filter({ hasText: REFUSED })).toHaveCount(0);
      await expect(page.locator(".alert-region")).toHaveText("");
    };

    await card(page, title).click();
    await page.locator(".card-panel-add-desc").click();
    await page.locator(".card-panel-desc-input").fill("Typed while offline");
    await saves(page.locator(".card-panel .state-error"), () => page.locator(".card-panel-save").click());
    await expect(page.locator(".card-panel-desc-input")).toHaveValue("Typed while offline");
    await page.locator(".card-panel-save").click();
    await waitForStoredChanges(page);
    await page.keyboard.press("Escape");

    await roomMenu(page, "labels");
    await page.locator(".labels-panel .label-name-input").fill("Urgent");
    await saves(page.locator(".labels-panel .panel-error"), () => page.locator(".labels-panel .label-name-input").press("Enter"));
    await page.keyboard.press("Escape");

    await roomMenu(page, "rename");
    await page.locator("#rename-input").fill("Another name");
    await saves(page.locator(".dialog-error"), () => page.locator("#rename-input").press("Enter"), ""); // the line itself is an alert
    await page.locator("#rename-input").press("Enter");
    await expect(page.locator(".board-name")).toHaveText("Another name");
    await waitForStoredChanges(page);

    // The menu of a card and the toast with Undo were there before the connection went.
    const archive = (): Promise<void> => page.locator(".menu .menu-item", { hasText: "Archive" }).click();
    await page.locator(".card-actions").click();
    await saves(page.locator(".save-line"), archive, ""); // this line speaks by itself
    await page.locator(".card-actions").click();
    await archive();
    await waitForStoredChanges(page);
    await saves(page.locator(".toast"), () => page.locator(".toast-action").click());
    await expect(page.locator(".toast")).toHaveCount(0);
  });

  test("a POST that fails at the network layer is retried with the same id and stored once", async ({ page, browser }) => {
    const { b, ctx, roomId, ownerAuth } = await twoUsers(page, browser);
    try {
      let aborted: string | null = null;
      await b.route("**/api/v1/rooms/*/events", async (route) => {
        const req = route.request();
        if (req.method() === "POST" && aborted === null) {
          aborted = req.postData();
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      const title = `Retried ${mark()}`;
      await addCard(b, "To do", title);
      await expect(card(page, title)).toBeVisible({ timeout: 5000 });
      // This wait only gives the client time to send its retry (the backoff starts at one second).
      // The assertion is the server check below: exactly one stored event carries the id of the
      // aborted request. The tile count is the browser-side view of the same fact.
      await page.waitForTimeout(2000);
      expect(await page.locator("button.card-open", { hasText: title }).count()).toBe(1);
      expect(aborted).not.toBeNull();

      const sent = JSON.parse(aborted ?? "{}") as { id?: string };
      expect(typeof sent.id).toBe("string");
      const res = await fetch(`${baseUrl()}/api/v1/rooms/${roomId}/events?after=0`, {
        headers: { Authorization: ownerAuth },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { events: Array<{ id: string }> };
      // One stored event with the id of the aborted request: the retry reused it (idempotent POST).
      expect(body.events.filter((e) => e.id === sent.id).length).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  test("both browsers ride out a server restart and stay in step", async ({ page, browser }) => {
    test.setTimeout(120_000); // two reconnects with backoff plus the three-context setup
    const { b, ctx } = await twoUsers(page, browser);
    try {
      const before = `Before restart ${mark()}`;
      await addCard(page, "To do", before);
      await expect(card(b, before)).toBeVisible({ timeout: 5000 });
      await waitForStoredChanges(page);
      await waitForStoredChanges(b);

      await restartServer(async () => {
        await expect(page.locator(".banner-offline-title")).toHaveText(OFFLINE_TEXT, { timeout: 15_000 });
        await expect(b.locator(".banner-offline-title")).toHaveText(OFFLINE_TEXT, { timeout: 15_000 });
      });

      await expect(page.locator(".banner-offline")).toHaveCount(0, { timeout: 30_000 });
      await expect(b.locator(".banner-offline")).toHaveCount(0, { timeout: 30_000 });
      // Still one board with the same content on both sides.
      await expect(card(page, before)).toBeVisible({ timeout: 5000 });
      await expect(card(b, before)).toBeVisible({ timeout: 5000 });
      const after = `After restart ${mark()}`;
      await addCard(page, "To do", after);
      await expect(card(b, after)).toBeVisible({ timeout: 5000 });
      expect(await titlesOf(page, "To do")).toEqual(await titlesOf(b, "To do"));
    } finally {
      await ctx.close();
    }
  });

  // The backup lacks a title that the server had answered; the person corrected it meanwhile.
  test("after an older backup was restored, a corrected title stays the last one for everyone", async ({ page, browser }) => {
    test.setTimeout(120_000);
    const dataDir = process.env.KANISHED_E2E_DATA ?? "";
    expect(dataDir).not.toBe("");
    const tmp = await mkdtemp(join(tmpdir(), "kanished-backup-"));
    // While muted, the page gets nothing from its stream, so it does not see its own change come back.
    await page.addInitScript(() => {
      const w = window as unknown as { muted?: boolean };
      const real = window.fetch;
      window.fetch = async (...args) => {
        const res = await real(...args);
        const url = args[0] instanceof Request ? args[0].url : String(args[0]);
        if (!url.includes("/stream") || res.body === null) return res;
        const body = res.body.pipeThrough(new TransformStream({ transform: (chunk, out) => (w.muted === true ? undefined : out.enqueue(chunk)) }));
        return new Response(body, { status: res.status, headers: res.headers });
      };
    });
    const { b, ctx } = await twoUsers(page, browser);
    const setTitle = async (title: string): Promise<void> => {
      await page.locator(".card-panel .card-panel-edit-title").click();
      await page.locator(".card-panel-title-input").fill(title);
      await page.keyboard.press("Enter");
    };
    try {
      const first = `First title ${mark()}`;
      await addCard(page, "To do", first);
      await waitForStoredChanges(page);
      await restartServer(() => cp(dataDir, tmp, { recursive: true }));
      for (const p of [page, b]) await expect(p.locator(".banner-offline")).toHaveCount(0, { timeout: 30_000 });
      const extra = `Lost card ${mark()}`; // the page is ahead of the backup
      await expect(page.locator(".add-card").first()).toBeEnabled({ timeout: 30_000 });
      await addCard(page, "To do", extra);
      await waitForStoredChanges(page);

      const posts: string[] = [];
      page.on("response", (res) => {
        if (res.request().method() === "POST" && res.url().endsWith("/events") && res.ok()) posts.push(res.request().postData() ?? "");
      });
      await page.evaluate(() => ((window as unknown as { muted?: boolean }).muted = true));
      await card(page, first).click();
      await setTitle(`Older title ${mark()}`);
      await expect.poll(() => posts.length, { timeout: 5000 }).toBe(1);
      // The correction does not reach the server any more.
      const newer = `Newer title ${mark()}`;
      const events = "**/api/v1/rooms/*/events";
      await page.route(events, (route) => (route.request().method() === "POST" ? route.abort("failed") : route.continue()));
      await setTitle(newer);
      await expect(page.locator('main.board[data-pending="2"]')).toBeAttached({ timeout: 5000 });
      await restartServer(async () => {
        await page.unroute(events);
        await rm(dataDir, { recursive: true });
        await cp(tmp, dataDir, { recursive: true });
        await page.evaluate(() => ((window as unknown as { muted?: boolean }).muted = false));
      });
      await waitForStoredChanges(page);
      await expect(page.locator(".card-panel")).toContainText(newer);
      await expect(card(page, extra)).toHaveCount(0); // the backup is what the server has now
      await expect(page.locator(".toast-alert, .msg-bar")).toHaveCount(0);
      await b.reload(); // what the server has for everyone who opens the room
      await expect(card(b, newer)).toBeVisible({ timeout: 10_000 });
      // The missing change was sent again as it was, and the correction after it. When the correction's
      // own retry ran before the stream was back, the correction is there twice.
      expect(posts.lastIndexOf(posts[0]!)).toBe(posts.length - 2);
    } finally {
      await ctx.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
