// A room whose log is several megabytes: the server ends every page after about 1 MB
// (PROTOCOL.md §6.1), so the board is only complete when the app follows lastSeq, and the stream
// has to catch up over several of its own pages after a break.
import { expect, test } from "@playwright/test";
import { importKey } from "../src/crypto/aead";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { newId } from "../src/crypto/secrets";
import { encryptPayload } from "../src/model/codec";
import type { Payload } from "../src/model/types";
import { baseUrl, card, createRoom, mark, openViewer, waitForStoredChanges } from "./helpers";

test("a board with megabytes of events opens complete and catches up after a break", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const links = await createRoom(page);
  await waitForStoredChanges(page);
  const link = parseLink(links.edit);
  const key = await importKey(link.key);
  const events = `${baseUrl()}/api/v1/rooms/${link.roomId}/events`;
  const headers = { Authorization: `Bearer ${b64u(link.secret)}`, "Content-Type": "application/json" };

  const first = (await (await fetch(events, { headers })).json()) as { events: unknown[]; lastSeq: number };
  const columnId = await page.locator("[data-column-id]").first().getAttribute("data-column-id");
  expect(columnId).not.toBeNull();
  // addLargeCards stores cards whose descriptions are the longest the app allows.
  const addLargeCards = async (from: number, to: number): Promise<void> => {
    for (let i = from; i <= to; i++) {
      const cardId = newId(8);
      const post = async (type: string, data: Record<string, unknown>): Promise<void> => {
        const payload: Payload = { v: 1, type, by: "AAAAAAAAAAA", at: Date.now(), data };
        const body = JSON.stringify({ id: newId(16), blob: await encryptPayload(key, link.roomId, payload) });
        expect((await fetch(events, { method: "POST", headers, body })).status).toBe(201);
      };
      await post("card.created", { cardId, columnId, title: `Big ${i} ${mark()}`, after: null });
      await post("card.updated", { cardId, description: "é".repeat(20_000) });
    }
  };
  await addLargeCards(1, 45);

  const page1 = (await (await fetch(`${events}?limit=1000`, { headers })).json()) as { events: { seq: number }[]; lastSeq: number };
  expect(page1.lastSeq).toBe(first.lastSeq + 90);
  expect(page1.events.at(-1)?.seq).toBeLessThan(page1.lastSeq); // one page does not hold the log

  const ctx = await browser.newContext();
  try {
    const viewer = await ctx.newPage();
    await openViewer(viewer, links.view);
    for (const i of [1, 20, 45]) await expect(card(viewer, `Big ${i} ${mark()}`)).toHaveCount(1);
    await expect(viewer.locator("button.card-open", { hasText: "Big " })).toHaveCount(45);

    await ctx.setOffline(true);
    await expect(viewer.locator(".banner-offline-title")).toBeVisible();
    await addLargeCards(46, 60);
    await ctx.setOffline(false);
    await expect(viewer.locator("button.card-open", { hasText: "Big " })).toHaveCount(60, { timeout: 20_000 });
    await expect(viewer.locator(".banner-offline-title")).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
