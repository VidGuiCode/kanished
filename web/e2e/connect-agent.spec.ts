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
  back,
  backToBoard,
  baseUrl,
  boxOf,
  collectRequests,
  connectAiApp,
  createRoom,
  mark,
  newAiToken,
  onLayer,
  openAndJoin,
  openRoomMenu,
  openViewer,
  openWay,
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
async function createToken(page: Page, name: string, kind?: "code" | "codex" | "other"): Promise<string> {
  await openWay(page, "Private", kind);
  await page.fill(".token-name-input", name);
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

  test("a new room has “AI connections” in its Room menu; the tokens page has its own address and the browser's Back returns", async ({ page }) => {
    const requests = collectRequests(page);
    const { owner } = await createRoom(page, { roomName: `Connect ${mark()}` });
    await waitForStoredChanges(page);
    const key = new URLSearchParams(new URL(owner).hash.replace(/^#/, "")).get("k") ?? "";
    expect(key.length).toBeGreaterThan(20);

    // The board has no card yet, and the way to the page is there: "AI connections" in the Room menu
    // (P2-FIX-39). The filter row has no button of its own for it any more.
    await expect(page.locator(".card")).toHaveCount(0);
    await expect(page.locator(".connect-agent")).toHaveCount(0);
    const room = page.locator(".room-menu-button");
    await expect(room).toHaveText("Room");
    const menu = await openRoomMenu(page);
    await expect(menu.locator(".menu-tokens .menu-label")).toHaveText("AI connections");
    await expect(menu.locator(".menu-tokens .menu-meta")).toHaveText("API tokens");
    // The menu hangs under its button and stays inside the window.
    const item = await boxOf(menu.locator(".menu-tokens"));
    const opener = await boxOf(room);
    expect(item.y).toBeGreaterThan(opener.y + opener.height);
    expect(item.x + item.width).toBeLessThanOrEqual(1280);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
    await expect(page).toHaveURL(boardUrl);

    await menu.locator(".menu-tokens").click();
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app");
    await expect(page.locator(".tokens-title")).toBeFocused();
    await expect(page.locator("main.board")).toBeHidden();
    await expect(page.locator(".filter-bar")).toBeHidden();
    // One question first, and only the steps of the answer: nobody has to know the ways before (P3-FIX-10).
    const ask = page.locator(".ai-access fieldset");
    await expect(ask.locator("legend")).toHaveText("Which AI app do you want to connect?");
    await expect(ask.locator("label")).toHaveText(["claude.ai, ChatGPT or another web app", "Claude Code", "Codex", "Another program"]);
    await expect(ask.locator("input:checked")).toHaveCount(0);
    await expect(page.locator(".ai-access details")).toHaveCount(0);
    const summaries = page.locator(".ai-ways > details > summary");
    const text = page.locator(".ai-ways .token-snippet-text");
    await page.getByRole("radio", { name: "claude.ai, ChatGPT or another web app" }).check();
    await expect(summaries).toHaveText(["Sign in, without a token"]);
    await expect(text).toHaveText(`${baseUrl()}/mcp`);
    // With the keyboard the next answer is one arrow away, and its steps replace the ones before.
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("radio", { name: "Claude Code" })).toBeFocused();
    await expect(summaries).toHaveText(["Sign in, without a token", "Private: the server never reads the board", "With a token"]);
    await expect(text).toHaveText(`claude mcp add --scope user --transport http kanished-web ${baseUrl()}/mcp\nclaude mcp login kanished-web`);
    await expect(page.locator(".token-form")).toBeHidden();
    await page.keyboard.press("ArrowDown");
    await expect(text).toHaveText(`codex mcp add kanished-web --url ${baseUrl()}/mcp`);
    await openWay(page, "Private");
    await expect(page.locator(".ai-ways .hint")).toHaveText("Download it first: see “The kanished program” in the README.");
    await expect(page.locator(".token-form")).toBeVisible();
    await expect(page.locator(".tokens-page a")).toHaveAttribute("href", "https://github.com/VidGuiCode/kanished#the-kanished-program");

    // The browser's Back button: the board, with the focus on the button that opened the page.
    await back(page, 0);
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".tokens-page")).toHaveCount(0);
    await expect(room).toBeFocused();

    // Forward shows the page again, and a reload stays on it.
    await page.goForward();
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-title")).toBeVisible();
    await page.reload();
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app", { timeout: T });
    await expect(page).toHaveURL(tokensUrl);
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.", { timeout: T });

    // Back to board and Escape both leave the page.
    await backToBoard(page);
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

  test("a member has “AI connections” in the Room menu, a viewer has neither the item nor the page", async ({ page, browser }) => {
    const { edit, view } = await createRoom(page, { roomName: `Roles ${mark()}` });
    await waitForStoredChanges(page);

    const memberCtx = await browser.newContext();
    const member = await memberCtx.newPage();
    await member.setViewportSize({ width: 1280, height: 720 });
    await openAndJoin(member, edit, `Mem ${mark()}`);
    expect(await roomMenuLabels(member)).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]);
    await roomMenu(member, "tokens");
    await expect(member).toHaveURL(tokensUrl);
    await expect(member.locator(".tokens-title")).toBeFocused();
    // A link opened at the page's address, key included: the page opens, the address loses the key.
    const withPage = (link: string): string => link.replace("#", "/tokens#");
    await member.goto(`${baseUrl()}/`);
    await member.goto(withPage(edit));
    await expect(member.locator(".tokens-title")).toHaveText("Connect an AI app", { timeout: T });
    await expect(member).toHaveURL(tokensUrl);
    await backToBoard(member);
    await expect(member).toHaveURL(boardUrl);
    await expect(member.locator("main.board")).toBeVisible();

    const viewerCtx = await browser.newContext();
    const viewer = await viewerCtx.newPage();
    await viewer.setViewportSize({ width: 1280, height: 720 });
    await openViewer(viewer, view);
    expect(await roomMenuLabels(viewer)).toEqual(["People", "Labels", "Archived", "Export…"]);
    // The page's address with a view link is the board.
    await onLayer(viewer, 0);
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
    await waitForStoredChanges(page);
    await back(page, 0);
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
    await back(page, 0);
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
    await expect(page.locator(".ai-access input:checked")).toHaveCount(0);
    await expect(page.locator(".token-row")).toHaveCount(1, { timeout: T });
    // Without a token on screen the page leaves at once.
    await backToBoard(page);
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
    await openWay(page, "Private");
    await page.fill(".token-name-input", `Agent ${mark()}`);
    await page.click(".token-create");
    await expect(page.locator(".token-create")).toHaveText("Creating…");
    await back(page, 0);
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

  test("a local token: Creating…, one setup block for the chosen program without Docker, a wrapped JSON line keeps its indent, and Revoke names the token once", async ({ page }) => {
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
    await openWay(page, "Private");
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

    // The line for the chosen program, for which folder it is, and what to do about a board that is connected there
    // already (P3-FIX-10). No Docker block before the image exists.
    const once = page.locator(".token-once");
    await expect(once.locator(".token-snippet-title")).toHaveText(["Claude Code"]);
    await expect(once.locator(".token-snippet-text")).toHaveText(`claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`);
    await expect(once.locator(".token-snippet-steps li")).toHaveText([
      "Open a terminal in the folder where you use Claude Code. The line works only there.",
      "Is a board connected there already, or an old token? First run: claude mcp remove kanished",
      "Run the line below in a terminal.",
    ]);
    await expect(page.getByRole("radio", { name: "Codex" })).toBeDisabled(); // until Done
    expect((await page.locator(".tokens-page").innerText()).toLowerCase()).not.toContain("docker");

    // Another program gets a JSON config: the text is the config, and the token's line wraps under its own start.
    await page.click(".token-done");
    const other = await createToken(page, `Other ${mark()}`, "other");
    await waitForStoredChanges(page);
    const json = await once.locator(".token-snippet-text").evaluate((el) => el.textContent ?? "");
    expect(JSON.parse(json)).toEqual({ mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: other } } } });
    const line = await wrappedLine(page, other);
    expect(line.indent).toBe("8");
    expect(line.rows.length).toBeGreaterThanOrEqual(2); // the token is longer than the box
    const first = line.rows[0] ?? 0;
    expect(first - line.box).toBeGreaterThan(30); // eight characters of the monospace font
    for (const left of line.rows) expect(Math.abs(left - first)).toBeLessThan(1.5);
    // The box does not scroll sideways.
    const scrolls = await once.locator(".token-snippet-text").evaluate((el) => el.scrollWidth - el.clientWidth);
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

  test("the token of an AI app: Copy takes the address, the token and each setup text, one at a time", async ({ page }) => {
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
    const token = await connectAiApp(page, `Web ${mark()}`, { "This board": "read" });

    // The block of the chosen program alone.
    const blocks = page.locator(".token-once .token-snippet-title");
    await expect(blocks).toHaveText(["Claude Code"]);
    const json = (t: string): string =>
      JSON.stringify({ mcpServers: { "kanished-web": { type: "http", url: `${baseUrl()}/mcp`, headers: { Authorization: `Bearer ${t}` } } } }, null, 2);
    const line = (t: string): string => `claude mcp add --scope user --transport http kanished-web ${baseUrl()}/mcp --header "Authorization: Bearer ${t}"`;
    const copies = async (all: [string, string][]): Promise<void> => {
      for (const [button, text] of all) {
        const copy = page.getByRole("button", { name: button, exact: true });
        await copy.click();
        await expect(copy).toHaveText("Copied");
        expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied.pop())).toBe(text);
      }
    };
    await copies([["Copy the address", `${baseUrl()}/mcp`], ["Copy the token", token], ["Copy the line for Claude Code", line(token)]]);

    // A new token: the page does not know any more which program has the old one, so it shows all blocks.
    await page.click(".token-done");
    await page.locator(".ai-new-token").click();
    await page.locator(".dialog .dialog-confirm").click();
    const second = await newAiToken(page);
    await expect(blocks).toHaveText(["Claude Code", "Codex", "Other apps"]);
    for (const n of [1, 2]) await blocks.nth(n).click();
    await copies([
      ["Copy the line for Claude Code", line(second)],
      ["Copy: Codex", `[mcp_servers.kanished-web]\nurl = "${baseUrl()}/mcp"\nhttp_headers = { Authorization = "Bearer ${second}" }`],
      ["Copy the settings for other apps", json(second)],
    ]);
    // claude.ai signs in by itself (oauth.spec.ts): nobody is told to give it a token.
    await expect(page.locator(".token-once")).not.toContainText("claude.ai");

    // Clean up: the room has no AI app when the test ends.
    await page.click(".token-done");
    await page.locator(".ai-disconnect").click();
    await page.locator(".dialog .dialog-confirm").click();
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.", { timeout: T });
  });
});
