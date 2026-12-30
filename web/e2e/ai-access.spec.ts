// ai-access.spec.ts (P3-19): the AI apps on the API tokens page against the real
// server. An AI app is connected in the browser and used the way an app does it: with requests to
// /mcp that hold nothing but the token that was shown once.
//
// The server takes 10 new connections a day from one address, and the whole suite is one address: a new
// test uses a connection that is there already where it can.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseAiToken } from "../src/crypto/ai";
import { check } from "./a11y";
import { addCard, aiRow, backToBoard, baseUrl, boxOf, collectRequests, connectAiApp, createRoom, mark, newAiToken, onLayer, openAndJoin, openWay, roomMenu, waitForStoredChanges } from "./helpers";

const T = 10_000;

// callTool sends one tool call to /mcp as an AI app does.
async function callTool(token: string, name: string, args: Record<string, string> = {}): Promise<{ status: number; text: string; failed: boolean }> {
  const res = await fetch(`${baseUrl()}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status !== 200) return { status: res.status, text: await res.text(), failed: true };
  const body = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  return { status: 200, text: (body.result?.content ?? []).map((c) => c.text ?? "").join("\n"), failed: body.result?.isError === true };
}

// everywhere is all a page keeps: its markup, its fields, the storage, the address, the title.
async function everywhere(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const fields = Array.from(document.querySelectorAll("input, textarea")).map((el) => (el as HTMLInputElement).value);
    const databases = (await indexedDB.databases()).map((d) => d.name ?? "");
    const caches_ = "caches" in window ? await caches.keys() : [];
    return [
      document.documentElement.outerHTML, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }),
      document.cookie, location.href, document.title, JSON.stringify(history.state), ...databases, ...caches_, ...fields,
    ].join("\n");
  });
}

// twoBoards makes the boards Alpha and Beta in this browser and stands on the API tokens page of Beta.
async function twoBoards(page: Page): Promise<{ alpha: string; beta: string; betaUrl: string }> {
  const alpha = `Alpha ${mark()}`;
  const beta = `Beta ${mark()}`;
  await createRoom(page, { roomName: alpha });
  await addCard(page, "To do", `Only in Alpha ${mark()}`);
  await waitForStoredChanges(page);
  await createRoom(page, { roomName: beta });
  await waitForStoredChanges(page);
  const betaUrl = page.url();
  await roomMenu(page, "tokens");
  await expect(page.locator(".ai-title")).toBeVisible();
  return { alpha, beta, betaUrl };
}

const card = (page: Page) => page.locator(".ai-app");

test.describe("AI apps (P3-19)", () => {
  test("connect, use, add a board, change rights, remove it, new token, disconnect", async ({ page }) => {
    test.setTimeout(60_000);
    const requests = collectRequests(page);
    const { alpha, beta } = await twoBoards(page);

    // Before anything is connected the page says what the server can read.
    await expect(page.locator(".ai-trade-off")).toHaveText(
      "With the private bridge, your key stays on your computer. With sign-in or a web token, the server can read the boards you select while the app works. It keeps no readable copy, but whoever runs the server could change that.",
    );
    await expect(page.locator(".ai-access .state-empty")).toHaveText("No AI app is connected in this browser.");

    // Nothing is chosen in advance.
    await openWay(page, "With a token");
    await page.click(".ai-connect");
    await expect(page.locator(".ai-form select")).toHaveCount(2);
    for (const select of await page.locator(".ai-form select").all()) await expect(select).toHaveValue("none");
    await page.click(".ai-submit");
    await expect(page.locator(".ai-form .field-error", { hasText: "Choose at least one board." })).toBeVisible();
    await page.click(".ai-cancel");
    await expect(page.locator(".ai-connect")).toBeFocused();

    // Connect with this board alone.
    const name = `Claude ${mark()}`;
    const token = await connectAiApp(page, name, { "This board": "edit" });
    expect(token).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    await expect(page.locator(".ai-trade-off")).toBeHidden();
    await expect(page.locator(".token-address")).toHaveValue(`${baseUrl()}/mcp`);
    await expect(page.locator(".token-once .token-snippet-text")).toHaveText(
      `claude mcp add --scope user --transport http kanished-web ${baseUrl()}/mcp --header "Authorization: Bearer ${token}"`,
    );
    await page.click(".token-done");
    await expect(card(page).locator(".ai-app-name")).toHaveText(name);
    await expect(aiRow(card(page), "This board").locator("select")).toHaveValue("edit");
    await expect(page.locator(".board-header .badge-ai")).toContainText("AI connector active");

    // After Done the token is nowhere: not on the page, in no storage, not in the address.
    const secret = b64u(parseAiToken(token));
    expect(await everywhere(page)).not.toContain(secret);
    await page.reload();
    await expect(aiRow(card(page), "This board").locator("select")).toHaveValue("edit", { timeout: T });
    expect(await everywhere(page)).not.toContain(secret);

    // The AI app works on the board; the other one is not there for it.
    const list = await callTool(token, "list_boards");
    expect(list.text).toContain(beta);
    expect(list.text).not.toContain(alpha);
    const title = `From the app ${mark()}`;
    const made = await callTool(token, "create_card", { title, column: "To do" });
    expect(made, made.text).toMatchObject({ status: 200, failed: false });

    // Add the other board to read. The same token opens it at once.
    await card(page).locator(".ai-others > summary").click();
    await aiRow(card(page), alpha).locator("select").selectOption("read");
    await expect(aiRow(card(page), alpha).locator(".ai-row-note")).toHaveText("Saved");
    await expect(card(page).locator(".ai-others-count")).toHaveText("1 open");
    await expect(card(page).locator(".ai-warning")).toBeVisible();
    expect((await callTool(token, "get_board", { board: alpha })).text).toContain(`Only in Alpha ${mark()}`);
    expect((await callTool(token, "create_card", { board: alpha, title: `No ${mark()}`, column: "To do" })).failed).toBe(true);

    // Change the rights: it counts from the next call.
    await aiRow(card(page), alpha).locator("select").selectOption("edit");
    await expect(aiRow(card(page), alpha).locator(".ai-row-note")).toHaveText("Saved");
    const now = await callTool(token, "create_card", { board: alpha, title: `Yes ${mark()}`, column: "To do" });
    expect(now, now.text).toMatchObject({ failed: false });

    // Remove it again. The row says what that means for the cards when it comes back (P3-FIX-10).
    await aiRow(card(page), alpha).locator("select").selectOption("none");
    await expect(aiRow(card(page), alpha).locator(".ai-row-note")).toHaveText("Saved. An app that gets a board back is a new member there: assign its cards again.");
    await expect(card(page).locator(".ai-warning")).toBeHidden();
    expect((await callTool(token, "get_board", { board: alpha })).failed).toBe(true);
    expect((await callTool(token, "get_board", { board: beta })).text).toContain(title);

    // A new token: the old one stops at once, the boards stay.
    await card(page).locator(".ai-new-token").click();
    await expect(page.locator(".dialog .dialog-body")).toContainText("The old token stops working at once.");
    await page.locator(".dialog .dialog-confirm").click();
    const second = await newAiToken(page);
    expect(second).not.toBe(token);
    await expect(page.locator(".token-once .token-snippet-steps li").first()).toHaveText("Remove the old entry: claude mcp remove kanished-web");
    await page.click(".token-done");
    expect((await callTool(token, "list_boards")).status).toBe(401);
    expect((await callTool(second, "get_board")).text).toContain(title);

    // The page says when it was used, and that removing it in Claude is not enough.
    await onLayer(page, 0);
    await page.reload();
    await expect(card(page).locator(".ai-app-used")).toContainText("Last used:", { timeout: T });
    await expect(page.locator(".ai-list-slot .hint")).toHaveText(
      "Removing Kanished in the AI app does not end access here. Disconnect it here too.",
    );

    // Without a connection a change leaves the person in its row: the token list below fails as well.
    const own = aiRow(card(page), "This board");
    const scrolled = await page.evaluate(() => window.scrollY);
    await page.context().setOffline(true);
    await own.locator("select").focus();
    await own.locator("select").selectOption("read");
    await expect(own.locator(".retry-button")).toBeVisible({ timeout: T });
    await expect(page.locator(".tokens-list-slot .state-error")).toBeVisible({ timeout: T });
    await expect(own.locator("select")).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
    await page.context().setOffline(false);
    await own.locator(".retry-button").click();
    await expect(own.locator(".ai-row-note")).toHaveText("Saved", { timeout: T });

    // Disconnect: the question starts on Cancel; then no board is open any more.
    await card(page).locator(".ai-disconnect").click();
    await expect(page.locator(".dialog h2")).toHaveText(`Disconnect “${name}”?`);
    await expect(page.locator(".dialog .dialog-cancel")).toBeFocused();
    await page.locator(".dialog .dialog-confirm").click();
    await expect(card(page)).toHaveCount(0, { timeout: T });
    await expect(page.locator(".ai-title")).toBeFocused();
    expect((await callTool(second, "list_boards")).status).toBe(401);
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.");
    await expect(page.locator(".board-header .badge-ai-used")).toContainText("AI connector was used since");

    // No request of the browser held a token, a secret of one, or a board's name in readable form.
    for (const r of requests) {
      for (const value of [r.url, r.postData ?? "", ...Object.values(r.headers)]) {
        for (const hidden of [token, secret, second, b64u(parseAiToken(second)), mark()]) expect(value).not.toContain(hidden);
      }
    }
  });

  test("a failure in the middle leaves nothing open, and what cannot be closed is named until it is", async ({ page }) => {
    const { alpha } = await twoBoards(page);
    // The last request fails: everything made before is taken back.
    await page.route("**/api/v1/ai-connection", (route) => route.fulfill({ status: 507, json: { error: { code: "storage_full", message: "full" } } }));
    await openWay(page, "With a token");
    await page.click(".ai-connect");
    await page.locator(".ai-others > summary").click();
    await aiRow(page.locator(".ai-form"), "This board").locator("select").selectOption("read");
    await aiRow(page.locator(".ai-form"), alpha).locator("select").selectOption("read");
    await page.click(".ai-submit");
    await expect(page.locator(".ai-form .state-error-inline, .ai-form .field-error").filter({ hasText: /\S/ })).toBeVisible();
    await expect(page.locator(".ai-submit")).toHaveText("Try again");
    await expect(page.locator(".ai-left")).toHaveCount(0);

    // Now taking it back fails too: the page names both boards.
    await page.route(/\/api\/v1\/rooms\/[^/]+\/tokens\/[^/]+$/, (route) => route.abort());
    await page.click(".ai-submit");
    await expect(page.locator(".ai-left > p").first()).toContainText("may still be open to an AI app", { timeout: T });
    await expect(page.locator(".ai-left > p").first()).toContainText(alpha);
    await page.locator(".ai-left-retry").click();
    await expect(page.locator(".ai-left-problem")).toHaveText("That did not work. Try again, or disconnect the app on that board.", { timeout: T });
    await page.unrouteAll();
    await page.locator(".ai-left-retry").click();
    await expect(page.locator(".ai-left")).toHaveCount(0, { timeout: T });
    await page.click(".ai-cancel");
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.");
  });

  test("two tabs change the boards of one app at once and both changes stay", async ({ page, context }) => {
    const { alpha } = await twoBoards(page);
    await createRoom(page, { roomName: `Gamma ${mark()}` });
    await waitForStoredChanges(page);
    await roomMenu(page, "tokens");
    const token = await connectAiApp(page, `Two ${mark()}`, { "This board": "read" });
    await page.click(".token-done");
    const other = await context.newPage();
    await other.goto(page.url());
    for (const p of [page, other]) await card(p).locator(".ai-others > summary").click({ timeout: T });
    await Promise.all([
      aiRow(card(page), alpha).locator("select").selectOption("read"),
      aiRow(card(other), `Beta ${mark()}`).locator("select").selectOption("edit"),
    ]);
    // Each tab shows what the other one did.
    for (const p of [page, other]) await expect(card(p).locator(".ai-others-count")).toHaveText("2 open", { timeout: T });
    const list = (await callTool(token, "list_boards")).text;
    for (const name of [alpha, `Beta ${mark()}`, `Gamma ${mark()}`]) expect(list).toContain(name);
    await other.close();
  });

  test("a member sees why it is not possible, and the reset question names the apps that stay", async ({ page, browser }) => {
    const { edit } = await createRoom(page, { roomName: `Shared ${mark()}` });
    await waitForStoredChanges(page);
    const ctx = await browser.newContext();
    const member = await ctx.newPage();
    await openAndJoin(member, edit, `Mem ${mark()}`);
    await roomMenu(member, "tokens");
    await expect(member.locator(".ai-start-note")).toHaveText("Only the owner of this board can connect claude.ai, ChatGPT and other web apps.");
    await expect(member.locator(".ai-access input")).toHaveCount(3);
    // A member who owns another board can connect that one; this one stays disabled.
    await createRoom(member, { roomName: `Own ${mark()}` });
    await waitForStoredChanges(member);
    await roomMenu(member, "tokens");
    await openWay(member, "With a token");
    await member.click(".ai-connect");
    await member.locator(".ai-others > summary").click();
    const row = aiRow(member.locator(".ai-form"), `Shared ${mark()}`);
    await expect(row.locator("select")).toBeDisabled();
    await expect(row.locator(".ai-row-note")).toHaveText("Only the owner can allow this");
    await ctx.close();

    await roomMenu(page, "tokens");
    const name = `Claude ${mark()}`;
    await connectAiApp(page, name, { "This board": "read" });
    await page.click(".token-done");
    await backToBoard(page);
    await page.click(".share-button");
    await page.locator('.share-row[data-role="edit"] .share-reset').click();
    const dialog = page.locator(".dialog", { hasText: "Reset the join link?" });
    await expect(dialog.locator(".share-reset-apps")).toHaveText(`The AI app ${name} stays connected. You can disconnect it under AI connections.`);
    await expect(dialog.locator(".share-reset-tokens")).toHaveCount(0);
    await dialog.locator(".dialog-cancel").click();

    // Whoever takes the board out of this browser hears that the app keeps its access (P3-REVIEW).
    await onLayer(page, 1); // Share is still open
    await page.goto(baseUrl());
    await page.locator(".device-rooms-remove").click();
    await expect(page.locator(".dialog")).toContainText(`The AI app “${name}” can still open this board. End its access first under AI connections.`);
    await page.locator(".dialog-cancel").click();
  });

  test("with the keyboard alone: connect, change, disconnect", async ({ page }) => {
    await createRoom(page, { roomName: `Keys ${mark()}` });
    await waitForStoredChanges(page);
    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toBeFocused();
    await page.getByRole("radio", { name: "Claude Code" }).focus();
    await page.keyboard.press("Space");
    // Sign in and Private stand before it.
    const summary = page.locator(".ai-ways summary", { hasText: "With a token" });
    await summary.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.locator(".ai-connect")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".ai-form .token-form-title")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator(".ai-name")).toBeFocused();
    await page.keyboard.press("Tab");
    const select = page.getByRole("combobox", { name: "This board" });
    await expect(select).toBeFocused();
    await page.keyboard.press("r");
    await expect(select).toHaveValue("read");
    await page.keyboard.press("Tab");
    await expect(page.locator(".ai-submit")).toBeFocused();
    await page.keyboard.press("Enter");
    await newAiToken(page);
    await expect(page.locator(".token-once-title")).toBeFocused();
    // Escape asks, because the token is not shown again.
    await page.keyboard.press("Escape");
    await expect(page.locator(".dialog h2")).toHaveText("Did you copy the token?");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Copy the token" })).toBeFocused();
    await page.locator(".token-done").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".ai-title")).toBeFocused();
    await expect(select).toHaveValue("read", { timeout: T });
    await select.focus();
    await page.keyboard.press("ArrowDown");
    await expect(select).toHaveValue("edit");
    await expect(page.locator(".ai-app .ai-row-note")).toHaveText("Saved");
    await expect(select).toBeFocused();
    await page.getByRole("button", { name: "Disconnect Claude Code" }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.locator(".ai-app")).toHaveCount(0, { timeout: T });
  });

  test("every step fits at 360 px with 44 px targets, light and dark", async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    const { alpha } = await twoBoards(page);
    const fits = async (): Promise<void> => {
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const found = await page.evaluate(() => {
          const out: string[] = [];
          if (document.documentElement.scrollWidth > 360) out.push(`page: ${document.documentElement.scrollWidth}`);
          const part = document.querySelector(".ai-access")?.getBoundingClientRect().right ?? 0;
          for (const card of document.querySelectorAll(".ai-app, .ai-form, .token-once")) {
            if (card.getBoundingClientRect().right > part + 0.5) out.push(`${card.className} is wider than the page`);
            const inside = card.getBoundingClientRect().right - parseFloat(getComputedStyle(card).paddingRight);
            for (const b of card.querySelectorAll("button, select, input")) {
              if (b.getBoundingClientRect().right > inside) out.push(`${b.className} stands out of ${card.className}`);
            }
          }
          for (const el of document.querySelectorAll<HTMLElement>(".ai-access button, .ai-access select, .ai-access input:not([type=radio]), .ai-access .token-option, .ai-access summary")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0) continue;
            if (r.height < 44 || r.width < 44 || r.left < 0 || r.right > 360.5) out.push(`${el.className || el.tagName}: ${Math.round(r.left)} ${Math.round(r.width)}x${Math.round(r.height)}`);
          }
          return out;
        });
        expect(found, colorScheme).toEqual([]);
      }
    };
    // belowBar checks that the heading a step gives the focus to is not under the bar.
    const belowBar = async (title: string): Promise<void> => {
      await expect(page.locator(title)).toBeFocused();
      const top = (await boxOf(page.locator(title))).y;
      const bar = await boxOf(page.locator(".board-header"));
      expect(top, title).toBeGreaterThanOrEqual(bar.y + bar.height);
    };
    await fits();
    await openWay(page, "With a token");
    await fits();
    await page.click(".ai-connect");
    await belowBar(".ai-form .token-form-title");
    await page.locator(".ai-others > summary").click();
    // Without a connection the page cannot know what is open. It knows again when the connection is back.
    await aiRow(page.locator(".ai-form"), alpha).locator("select").selectOption("read");
    await ctx.setOffline(true);
    await page.click(".ai-submit");
    await expect(page.locator(".ai-submit")).toHaveText("Try again", { timeout: T });
    await expect(page.locator(".ai-left")).toBeVisible();
    await ctx.setOffline(false);
    await expect(page.locator(".ai-left")).toHaveCount(0, { timeout: T });
    await aiRow(page.locator(".ai-form"), "This board").locator("select").selectOption("edit");
    await aiRow(page.locator(".ai-form"), alpha).locator("select").selectOption("read");
    await expect(page.locator(".ai-warning")).toBeVisible();
    await fits();
    await page.click(".ai-submit");
    await newAiToken(page);
    await belowBar(".token-once-title");
    await fits();
    await check(page, "token of an AI app");
    const text = await boxOf(page.locator(".token-once .token-snippet-text"));
    expect(text.x + text.width).toBeLessThanOrEqual(360.5);
    await page.click(".token-done");
    await belowBar(".ai-title");
    await card(page).locator(".ai-others > summary").click({ timeout: T });
    await fits();
    await check(page, "connected AI app");
    // "Saving…" and "Saved" come and go without moving what stands below.
    const place = (): Promise<number> => card(page).locator(".ai-disconnect").evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    const own = aiRow(card(page), "This board");
    const places = [await place()];
    await own.locator("select").selectOption("read");
    await expect(own.locator(".ai-row-note")).toHaveText("Saved");
    await card(page).locator(".ai-warning").waitFor({ state: "hidden" });
    places.push(await place());
    await expect(own.locator(".ai-row-note")).toHaveText("", { timeout: T });
    places.push(await place());
    expect(places[2]).toBe(places[1]);
    // The host of an app that signed in is a word of any length, which the app chose.
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem("kanished.ai.v1") ?? "") as { ai: { u: string; n: string }[] };
      for (const app of store.ai) Object.assign(app, { u: `https://${"a".repeat(60)}.${"b".repeat(60)}.example/cb`, n: `…${"b".repeat(31)}.example` });
      localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    });
    await page.reload();
    await expect(card(page).locator(".ai-app-line").first()).toContainText("aaaa", { timeout: T });
    await fits();
    // Its name also stands in the question before a board leaves the browser.
    await page.goto(baseUrl());
    await page.locator(".device-rooms-remove").first().click();
    const question = page.locator(".dialog-body");
    await expect(question).toContainText("can still open this board");
    expect(await question.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await ctx.close();
  });
});
