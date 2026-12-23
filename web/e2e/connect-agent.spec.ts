// connect-agent.spec.ts (P3-FIX-03): the step after creating a room. The Room menu has an item for
// it, the API tokens page has its own address inside the room, a new token is not lost by leaving
// the page, and the setup blocks say one thing each. An address, the browser's Back button, a
// wrapped line and a focus exist only in a browser with the real router and stylesheet.
import { appendFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseToken } from "../src/crypto/token";
import {
  baseUrl,
  boxOf,
  collectRequests,
  createRoom,
  mark,
  openAndJoin,
  openRoomMenu,
  openViewer,
  roomMenu,
  roomMenuLabels,
  waitForStoredChanges,
} from "./helpers";

const T = 10_000;

// recordToken adds the token string and its secret to the values the teardown looks for in the
// server's files and log: neither may ever be there.
async function recordToken(token: string): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file === undefined || file === "") return;
  await appendFile(file, `${token}\n${b64u(parseToken(token).secret)}\n`);
}

// createToken fills the form on the open tokens page and returns the token that is shown once.
async function createToken(page: Page, name: string, o: { web?: boolean } = {}): Promise<string> {
  await page.fill(".token-name-input", name);
  if (o.web === true) await page.locator('.token-option-box input[value="web"]').check();
  await page.click(".token-create");
  await expect(page.locator(".token-once-title")).toHaveText("Copy your token now", { timeout: T });
  const token = await page.locator(".token-value").inputValue();
  await recordToken(token);
  return token;
}

const tokensUrl = /\/r\/[A-Za-z0-9_-]{22}\/tokens$/;
const boardUrl = /\/r\/[A-Za-z0-9_-]{22}$/;

// wrappedLine measures the line of the JSON block that holds the token: the left edge of its box,
// and the left edge of each of its rows of text (without the spaces the line starts with).
async function wrappedLine(page: Page, token: string): Promise<{ box: number; rows: number[]; indent: string }> {
  return page.evaluate((value) => {
    const lines = Array.from(document.querySelectorAll<HTMLElement>(".token-snippet-line"));
    const line = lines.filter((l) => (l.textContent ?? "").trim() === `"KANISHED_TOKEN": "${value}"`).pop();
    if (line === undefined) throw new Error("no line with the token");
    const text = line.firstChild as Text;
    const range = document.createRange();
    const start = text.data.length - text.data.trimStart().length;
    range.setStart(text, start);
    range.setEnd(text, text.data.trimEnd().length);
    // One rectangle per row of the wrapped text; a row can come as several pieces.
    const rows = new Map<number, number>();
    for (const r of Array.from(range.getClientRects())) {
      if (r.width === 0) continue;
      const y = Math.round(r.top);
      rows.set(y, Math.min(rows.get(y) ?? Infinity, r.left));
    }
    return { box: line.getBoundingClientRect().left, rows: Array.from(rows.values()), indent: line.style.getPropertyValue("--indent") };
  }, token);
}

test.describe("connecting an AI agent (P3-FIX-03)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  test("a new room has “API tokens” in its Room menu; the tokens page has its own address and the browser's Back returns", async ({ page }) => {
    const requests = collectRequests(page);
    const { owner } = await createRoom(page, { roomName: `Connect ${mark()}` });
    await waitForStoredChanges(page);
    const key = new URLSearchParams(new URL(owner).hash.replace(/^#/, "")).get("k") ?? "";
    expect(key.length).toBeGreaterThan(20);

    // The board has no card yet, and the way to the page is there: "API tokens" in the Room menu
    // (P2-FIX-39). The filter row has no button of its own for it any more.
    await expect(page.locator(".card")).toHaveCount(0);
    await expect(page.locator(".connect-agent")).toHaveCount(0);
    const room = page.locator(".room-menu-button");
    await expect(room).toHaveText("Room");
    const menu = await openRoomMenu(page);
    await expect(menu.locator(".menu-tokens .menu-label")).toHaveText("API tokens");
    await expect(menu.locator(".menu-tokens .menu-meta")).toHaveText("For AI agents");
    // The menu hangs under its button and stays inside the window.
    const item = await boxOf(menu.locator(".menu-tokens"));
    const opener = await boxOf(room);
    expect(item.y).toBeGreaterThan(opener.y + opener.height);
    expect(item.x + item.width).toBeLessThanOrEqual(1280);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
    await expect(page).toHaveURL(boardUrl);

    await menu.locator(".menu-tokens").click();
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-title")).toHaveText("API tokens");
    await expect(page.locator(".tokens-title")).toBeFocused();
    await expect(page.locator("main.board")).toBeHidden();
    await expect(page.locator(".filter-bar")).toBeHidden();
    // One recommended way, named first, and where the program comes from. No download link yet.
    await expect(page.locator(".tokens-recommended-title")).toHaveText("Recommended: Claude Code with the local bridge");
    await expect(page.locator(".tokens-recommended p").first()).toHaveText(
      "Create a local token below, then run the line it shows in a terminal. The room key stays on your computer.",
    );
    await expect(page.locator(".tokens-program")).toHaveText(
      "The line needs the kanished program, which is built from Kanished's source code: see “The kanished program” in the README.",
    );
    await expect(page.locator(".tokens-page a")).toHaveCount(0);
    const recommended = await boxOf(page.locator(".tokens-recommended"));
    const form = await boxOf(page.locator(".token-form"));
    expect(recommended.y + recommended.height).toBeLessThanOrEqual(form.y + 1);

    // The browser's Back button: the board, with the focus on the button that opened the page.
    await page.goBack();
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".tokens-page")).toHaveCount(0);
    await expect(room).toBeFocused();

    // Forward shows the page again, and a reload stays on it.
    await page.goForward();
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-title")).toBeVisible();
    await page.reload();
    await expect(page.locator(".tokens-title")).toHaveText("API tokens", { timeout: T });
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.", { timeout: T });

    // Back to board and Escape both leave the page.
    await page.click(".tokens-back");
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator("main.board")).toBeVisible();
    await roomMenu(page, "tokens");
    await expect(page).toHaveURL(tokensUrl);
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator("main.board")).toBeVisible();
    await expect(room).toBeFocused();

    // The page is a part of the path; the key never left the part after #. No request names it,
    // and the request for the page's address has no query.
    const pageLoads = requests.filter((r) => /\/r\/[A-Za-z0-9_-]{22}\/tokens$/.test(new URL(r.url).pathname));
    expect(pageLoads.length).toBeGreaterThanOrEqual(1); // the reload
    for (const r of requests) {
      expect(r.url).not.toContain(key);
      expect(r.url).not.toContain("#");
      expect(r.postData ?? "").not.toContain(key);
      for (const value of Object.values(r.headers)) expect(value).not.toContain(key);
    }
    for (const r of pageLoads) expect(new URL(r.url).search).toBe("");
  });

  test("a member has “API tokens” in the Room menu, a viewer has neither the item nor the page", async ({ page, browser }) => {
    const { edit, view } = await createRoom(page, { roomName: `Roles ${mark()}` });
    await waitForStoredChanges(page);

    const memberCtx = await browser.newContext();
    const member = await memberCtx.newPage();
    await member.setViewportSize({ width: 1280, height: 720 });
    await openAndJoin(member, edit, `Mem ${mark()}`);
    expect(await roomMenuLabels(member)).toEqual(["People", "Labels", "Archived", "API tokens"]);
    await roomMenu(member, "tokens");
    await expect(member).toHaveURL(tokensUrl);
    await expect(member.locator(".tokens-title")).toBeFocused();
    // A link opened at the page's address, key included: the page opens, the address loses the key.
    const withPage = (link: string): string => link.replace("#", "/tokens#");
    await member.goto(`${baseUrl()}/`);
    await member.goto(withPage(edit));
    await expect(member.locator(".tokens-title")).toHaveText("API tokens", { timeout: T });
    await expect(member).toHaveURL(tokensUrl);
    await member.click(".tokens-back");
    await expect(member).toHaveURL(boardUrl);
    await expect(member.locator("main.board")).toBeVisible();

    const viewerCtx = await browser.newContext();
    const viewer = await viewerCtx.newPage();
    await viewer.setViewportSize({ width: 1280, height: 720 });
    await openViewer(viewer, view);
    expect(await roomMenuLabels(viewer)).toEqual(["People", "Labels", "Archived"]);
    // The page's address with a view link is the board.
    await viewer.goto(`${baseUrl()}/`);
    await viewer.goto(withPage(view));
    await expect(viewer.locator("main.board")).toBeVisible({ timeout: T });
    await expect(viewer.locator(".tokens-page")).toHaveCount(0);
    await expect(viewer).toHaveURL(boardUrl);

    await member.close();
    await memberCtx.close();
    await viewer.close();
    await viewerCtx.close();
  });

  test("leaving while the new token is on screen asks first: Back to board, Escape and the browser's Back", async ({ page }) => {
    await createRoom(page, { roomName: `Leave ${mark()}` });
    await roomMenu(page, "tokens");
    await expect(page).toHaveURL(tokensUrl);
    const token = await createToken(page, `Agent ${mark()}`);
    const dialog = page.locator(".dialog", { hasText: "Did you copy the token?" });
    const stillThere = async (): Promise<void> => {
      await expect(dialog).toHaveCount(0, { timeout: T });
      await expect(page.locator(".token-value")).toHaveValue(token);
      await expect(page).toHaveURL(tokensUrl);
    };

    // Back to board.
    await page.click(".tokens-back");
    await expect(dialog.locator("h2")).toHaveText("Did you copy the token?");
    await expect(dialog.locator(".dialog-body p")).toHaveText("It is not shown again.");
    await expect(dialog.locator(".dialog-actions button")).toHaveText(["Go back to the token", "Leave"]);
    await expect(dialog.locator(".dialog-cancel")).toBeFocused();
    await page.keyboard.press("Enter"); // one Enter loses nothing
    await stillThere();
    await expect(page.locator(".token-once-field .token-copy")).toBeFocused();

    // Escape on the page asks; Escape in the question goes back to the token.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible({ timeout: T });
    await page.keyboard.press("Escape");
    await stillThere();

    // The browser's Back button: the page and its address stay, and the question comes.
    await page.goBack();
    await expect(dialog).toBeVisible({ timeout: T });
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".token-value")).toHaveValue(token);
    await dialog.locator(".dialog-cancel").click();
    await stillThere();

    // Rooms asks too.
    await page.click(".all-rooms-button");
    await expect(dialog).toBeVisible({ timeout: T });
    await dialog.locator(".dialog-cancel").click();
    await stillThere();

    // Leave: the board, and the token is nowhere on the page.
    await page.goBack();
    await expect(dialog).toBeVisible({ timeout: T });
    await dialog.locator(".dialog-confirm").click();
    await expect(page.locator("main.board")).toBeVisible({ timeout: T });
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator(".tokens-page")).toHaveCount(0);
    const secret = b64u(parseToken(token).secret);
    const left = await page.evaluate(() => {
      const fields = Array.from(document.querySelectorAll("input, textarea")).map((el) => (el as HTMLInputElement).value);
      return [document.documentElement.outerHTML, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, ...fields].join("\n");
    });
    expect(left).not.toContain(secret);

    // Forward shows the page without the token; the token exists and is listed.
    await page.goForward();
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".token-once")).toHaveCount(0);
    await expect(page.locator(".token-form")).toBeVisible();
    await expect(page.locator(".token-row")).toHaveCount(1, { timeout: T });
    // Without a token on screen the page leaves at once.
    await page.click(".tokens-back");
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".dialog")).toHaveCount(0);
  });

  test("the browser's Back while the token is being created asks, and the token is still shown (P2-FIX-53)", async ({ page }) => {
    await createRoom(page, { roomName: `Slow ${mark()}` });
    await roomMenu(page, "tokens");
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/v1\/rooms\/[^/]+\/tokens$/, async (route) => {
      if (route.request().method() === "POST") await held;
      await route.continue();
    });
    await page.fill(".token-name-input", `Agent ${mark()}`);
    await page.click(".token-create");
    await expect(page.locator(".token-create")).toHaveText("Creating…");
    await page.goBack();
    const dialog = page.locator(".dialog", { hasText: "Leave before the token is shown?" });
    await expect(dialog).toBeVisible({ timeout: T });
    await expect(page).toHaveURL(tokensUrl);
    await dialog.locator(".dialog-cancel").click();
    release();
    await expect(page.locator(".token-once-title")).toHaveText("Copy your token now", { timeout: T });
    await recordToken(await page.locator(".token-value").inputValue());
    await page.unroute(/\/api\/v1\/rooms\/[^/]+\/tokens$/);
    await page.click(".token-done");
    await expect(page.locator(".token-row")).toHaveCount(1, { timeout: T });
  });

  test("a local token: Creating…, two setup blocks without Docker, a wrapped JSON line keeps its indent, and Revoke names the token once", async ({ page }) => {
    await createRoom(page, { roomName: `Local ${mark()}` });
    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.", { timeout: T });

    // Hold the server's answer back, so that the working state can be seen.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/v1\/rooms\/[^/]+\/tokens$/, async (route) => {
      if (route.request().method() === "POST") await held;
      await route.continue();
    });
    const name = `Agent ${mark()}`;
    await page.fill(".token-name-input", name);
    await page.click(".token-create");
    await expect(page.locator(".token-create")).toHaveText("Creating…");
    await expect(page.locator(".token-create")).toBeDisabled();
    release();
    await expect(page.locator(".token-once-title")).toHaveText("Copy your token now", { timeout: T });
    await page.unroute(/\/api\/v1\/rooms\/[^/]+\/tokens$/);
    const token = await page.locator(".token-value").inputValue();
    await recordToken(token);
    expect(token).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);

    // The recommended line first, then the JSON config. No Docker block before the image exists.
    await expect(page.locator(".token-snippet-title")).toHaveText(["Claude Code (bridge)", "Other MCP clients (JSON config)"]);
    await expect(page.locator(".token-snippet-text").first()).toHaveText(`claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`);
    await expect(page.locator(".token-snippet-note")).toHaveText([
      "Needs the kanished program on this computer: see “The kanished program” in the README.",
    ]);
    expect((await page.locator(".tokens-page").innerText()).toLowerCase()).not.toContain("docker");
    await expect(page.locator(".token-snippet-steps")).toHaveCount(0);

    // The JSON config: the text is the config, and the token's line wraps under its own start.
    const json = await page.locator(".token-snippet-text").nth(1).evaluate((el) => el.textContent ?? "");
    expect(JSON.parse(json)).toEqual({ mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: token } } } });
    const line = await wrappedLine(page, token);
    expect(line.indent).toBe("8");
    expect(line.rows.length).toBeGreaterThanOrEqual(2); // the token is longer than the box
    const first = line.rows[0] ?? 0;
    expect(first - line.box).toBeGreaterThan(30); // eight characters of the monospace font
    for (const left of line.rows) expect(Math.abs(left - first)).toBeLessThan(1.5);
    // The box does not scroll sideways.
    const scrolls = await page.locator(".token-snippet-text").nth(1).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(scrolls).toBeLessThanOrEqual(1);

    // Done needs no question; Revoke names the token once, in its title.
    await page.click(".token-done");
    await expect(page.locator(".token-create")).toHaveText("Create token");
    await expect(page.locator(".token-create")).toBeEnabled();
    const row = page.locator(".token-row", { hasText: name });
    await row.locator(".token-revoke").click();
    const confirm = page.locator(".dialog");
    await expect(confirm.locator("h2")).toHaveText(`Revoke the token “${name}”?`);
    await expect(confirm.locator(".dialog-body p")).toHaveText("AI apps that use it stop working at once.");
    expect((await confirm.innerText()).split(name).length - 1).toBe(1);
    await expect(confirm.locator(".dialog-cancel")).toBeFocused();
    await confirm.locator(".dialog-confirm").click();
    await expect(row).toHaveCount(0, { timeout: T });
  });

  test("a web connector token: the claude.ai block shows its steps and Copy takes only the connector address", async ({ page }) => {
    // The page's own clipboard call is recorded: a test browser has no clipboard permission.
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { copied: string[] }).copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string): Promise<void> => {
            copied.push(text);
          },
        },
      });
    });
    await createRoom(page, { roomName: `Web ${mark()}` });
    await roomMenu(page, "tokens");
    const name = `Web ${mark()}`;
    const token = await createToken(page, name, { web: true });
    expect(token).toMatch(/^kan_web_[A-Za-z0-9_-]+$/);

    await expect(page.locator(".token-snippet-title")).toHaveText([
      "Claude Code (HTTP)",
      "claude.ai (custom connector)",
      "Other MCP clients (JSON config)",
    ]);
    const block = page.locator(".token-snippet", { hasText: "claude.ai (custom connector)" });
    await expect(block.locator(".token-snippet-steps li")).toHaveText([
      "In claude.ai, open Settings → Connectors → Add custom connector.",
      "Name: Kanished. URL: the address below.",
      "Click Connect. If the Kanished page that opens asks for a token, paste the token from above.",
    ]);
    await expect(page.locator(".token-snippet-steps")).toHaveCount(1);
    await expect(block.locator(".token-snippet-text")).toHaveText(`${baseUrl()}/mcp`);
    expect(await block.innerText()).not.toContain(token);
    // The steps are above the address they name.
    const steps = await boxOf(block.locator(".token-snippet-steps"));
    const address = await boxOf(block.locator(".token-snippet-text"));
    expect(steps.y + steps.height).toBeLessThanOrEqual(address.y + 1);

    const copy = block.locator(".token-copy");
    await expect(copy).toHaveAttribute("aria-label", "Copy the connector address");
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([`${baseUrl()}/mcp`]);

    // Clean up: the room has no active connector when the test ends.
    await page.click(".token-done");
    await page.locator(".token-row", { hasText: name }).locator(".token-revoke").click();
    await page.locator(".dialog .dialog-confirm").click();
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.", { timeout: T });
  });
});
