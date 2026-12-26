// security.spec.ts (P1-13): during a full create + edit flow no secret or plaintext travels in a URL
// or a request body; wrong key / unknown room / incomplete link show the right plain-words errors;
// no uncaught page errors.
import { expect, test } from "@playwright/test";
import { addCard, baseUrl, collectRequests, createRoom, mark, openBoard, waitForStoredChanges } from "./helpers";

test.describe("security properties in the browser", () => {
  test("no key, secret or plaintext in any request URL or body; API calls are authorized", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    const reqs = collectRequests(page);

    const { owner } = await createRoom(page);
    await openBoard(page);
    // Edit: add a card whose title contains the marker.
    await addCard(page, "To do", `Secret card ${mark()}`);
    const col = page.locator("section.column").first();
    await expect(col.locator(".card", { hasText: mark() }).first()).toBeVisible();
    await waitForStoredChanges(page);
    await page.reload();
    await page.waitForSelector("main.board");
    await expect(page.locator(".card", { hasText: mark() }).first()).toBeVisible();

    const frag = new URL(owner).hash.replace(/^#/, "");
    const k = new URLSearchParams(frag).get("k") ?? "";
    const t = new URLSearchParams(frag).get("t") ?? "";
    const origin = baseUrl();
    expect(reqs.length).toBeGreaterThan(5);
    for (const r of reqs) {
      expect(r.url.startsWith(origin), `request left the origin: ${r.url}`).toBe(true);
      expect(r.url.includes("#"), `fragment in request URL: ${r.url}`).toBe(false);
      const params = new URL(r.url).searchParams;
      expect(params.has("k"), `k= in request URL: ${r.url}`).toBe(false);
      expect(params.has("t"), `t= in request URL: ${r.url}`).toBe(false);
      expect(r.url.includes(k)).toBe(false);
      expect(r.url.includes(t)).toBe(false);
      if (r.postData !== null) expect(r.postData.includes(mark()), `plaintext marker in body of ${r.url}`).toBe(false);
      // Every API call carries the bearer secret, except room creation (unauthenticated by design).
      const isCreate = r.method === "POST" && r.url.endsWith("/api/v1/rooms");
      if (r.url.includes("/api/v1/") && !isCreate) {
        const auth = r.headers.authorization ?? r.headers.Authorization;
        expect(auth, `missing Authorization on ${r.url}`).toMatch(/^Bearer /);
      }
    }
    expect(pageErrors).toEqual([]);
  });

  test("wrong key, unknown room and incomplete link show plain-words errors", async ({ page }) => {
    const { owner } = await createRoom(page);
    const url = new URL(owner);
    const frag = new URLSearchParams(url.hash.replace(/^#/, ""));
    const k = frag.get("k") ?? "";
    const t = frag.get("t") ?? "";

    // Wrong key: change one character of k.
    const badK = (k[0] === "A" ? "B" : "A") + k.slice(1);
    await page.goto(`${url.origin}${url.pathname}#k=${badK}&t=${t}`);
    await expect(page.locator(".problem-page h2")).toHaveText("This link's key does not match this room");
    await expect(page.locator(".problem-page p")).toHaveText("Ask for the link again and open all of it, including the part after #.");

    // Unknown room id (valid format, never created).
    const unknownRoom = "AAAAAAAAAAAAAAAAAAAAAA"; // valid (canonical) room id that was never created
    await page.goto(`${baseUrl()}/r/${unknownRoom}#k=${k}&t=${t}`);
    await expect(page.locator(".problem-page h2")).toHaveText("This room no longer exists");

    // Link without fragment in a browser that holds no record → "This link has no key".
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${url.origin}${url.pathname}`);
    await expect(page.locator(".problem-page h2")).toHaveText("This link has no key");
    await expect(page.locator(".problem-page p")).toHaveText("Open this room with its whole link, including the part after #. Or enter your personal code, if this room is in your list. If it was burned or moved, no link opens it any more.");

    // Malformed fragment → the incomplete-link error.
    await page.goto(`${url.origin}${url.pathname}#k=xyz`);
    await expect(page.locator(".problem-page h2")).toHaveText("This link is incomplete");
    await expect(page.locator(".problem-page p")).toHaveText("Copy the whole link, including the part after #, and open it again.");
  });
});
