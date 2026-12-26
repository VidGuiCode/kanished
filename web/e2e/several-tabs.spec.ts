// several-tabs.spec.ts (P3-REVIEW, FR-LINK-03): a person opens several links at the same moment, for example the
// links of one message. Every tab writes its board into the same storage of the browser, and the key leaves the
// address when it did, so a board that another tab writes over is lost: nothing else in this browser has its key.
import { expect, test } from "@playwright/test";
import type { Browser } from "@playwright/test";
import { baseUrl, createRoom, mark } from "./helpers";

const TABS = 5;
const ROUNDS = 8; // how the writes fall differs each time

// viewLinks makes each board in a browser of its own, so that the browser of the test knows none of them.
async function viewLinks(browser: Browser): Promise<string[]> {
  const links: string[] = [];
  for (let i = 1; i <= TABS; i++) {
    const ctx = await browser.newContext();
    const { view } = await createRoom(await ctx.newPage(), { roomName: `Tab ${i} ${mark()}` });
    links.push(view);
    await ctx.close();
  }
  return links;
}

test("links that are opened at the same moment in several tabs: no board is lost", async ({ browser }) => {
  test.setTimeout(180_000); // Firefox needs 1 to 2 minutes for it
  const links = await viewLinks(browser);
  for (let round = 1; round <= ROUNDS; round++) {
    const ctx = await browser.newContext(); // a browser that knows no board
    // Every tab gets the answer about its room at the same moment, so that they write together.
    let asked = 0;
    let go = (): void => {};
    const all = new Promise<void>((resolve) => (go = resolve));
    await ctx.route(/\/api\/v1\/rooms\/[^/]+$/, async (route) => {
      if (++asked === TABS) go();
      await all;
      await route.continue();
    });
    const tabs = await Promise.all(links.map(() => ctx.newPage()));
    await Promise.all(tabs.map((tab, i) => tab.goto(links[i] ?? "")));
    for (const [i, tab] of tabs.entries()) {
      await expect(tab.locator("main.board"), `round ${round}, tab ${i + 1}`).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => new URL(tab.url()).hash, `round ${round}, tab ${i + 1}`).toBe(""); // the key left the address
    }
    const start = await ctx.newPage();
    await start.goto(`${baseUrl()}/`);
    await expect(start.locator(".device-rooms-item"), `round ${round}`).toHaveCount(TABS);
    for (const tab of tabs) await tab.reload(); // the address has no key any more, so the browser has to know it
    for (const [i, tab] of tabs.entries()) await expect(tab.locator("main.board"), `round ${round}, tab ${i + 1} again`).toBeVisible();
    await ctx.close();
  }
});
