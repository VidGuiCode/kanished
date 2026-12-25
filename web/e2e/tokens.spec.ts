// tokens.spec.ts (P3-02): the API tokens page against the real server. An AI app that may use the board turns
// the "AI connector active" badge on in every open browser and leaves the lasting note when the
// last one is revoked; the token is shown once and stays out of every request and of the browser's
// storage; a member's local token is listed in the owner's reset dialog and revoked with the link.
import { appendFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseAiToken } from "../src/crypto/ai";
import { parseToken } from "../src/crypto/token";
import { collectRequests, connectAiApp, createRoom, deliveryMs, joinRoom, linksOf, mark, openWay, roomMenu } from "./helpers";

// recordToken adds the token string and its secret to the values the teardown looks for in the
// server's files and log: neither may ever be there.
async function recordToken(token: string): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file === undefined || file === "") return;
  await appendFile(file, `${token}\n${b64u(parseToken(token).secret)}\n`);
}

// createToken fills the form on the open tokens page and returns the token that is shown once.
async function createToken(page: Page, name: string, o: { read?: boolean } = {}): Promise<string> {
  await openWay(page, "Private");
  await page.fill(".token-name-input", name);
  if (o.read === true) await page.locator('.token-choice-rights input[value="read"]').check();
  await page.click(".token-create");
  await expect(page.locator(".token-once-title")).toHaveText("Copy your token now");
  const token = await page.locator(".token-value").inputValue();
  await recordToken(token);
  return token;
}

test.describe("API tokens page (P3-02)", () => {
  test("an AI app: its token shown once, badge in every browser, the lasting note after the revoke", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Tokens ${mark()}` });
    const { edit } = await linksOf(owner);
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await memberPage.goto(edit);
    await joinRoom(memberPage, `Mem ${mark()}`);

    // The room was never open to an AI app: the header says nothing about one.
    await expect(page.locator(".connector-status")).toBeEmpty();
    await expect(memberPage.locator(".connector-status")).toBeEmpty();

    await roomMenu(page, "tokens");
    await expect(page.locator(".tokens-title")).toHaveText("Connect an AI app");
    await expect(page.locator(".tokens-title")).toBeFocused();
    await expect(page.locator(".tokens-lead")).toHaveText(
      "Let AI apps read and change this board. Each one appears as a member of the room.",
    );
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.");
    await expect(page.locator("main.board")).toBeHidden();
    // The trade-off is on the page before the token exists.
    await expect(page.locator(".ai-trade-off")).toHaveText(
      "While an AI app works on a board, the server can read that board. It keeps no readable copy, but whoever runs the server could change that.",
    );

    const requests = collectRequests(page);
    const name = `Web ${mark()}`;
    let token = "";
    // The badge reaches the other browser within a second of the token's creation (PRD §5.5).
    const [ms] = await deliveryMs(
      page,
      { method: "POST", path: /^\/api\/v1\/rooms\/[^/]+\/tokens$/ },
      async () => {
        token = await connectAiApp(page, name, { "This board": "edit" });
      },
      [{ page: memberPage, selector: ".badge-ai", text: "AI connector active" }],
    );
    expect(ms).toBeLessThan(1000);
    await expect(memberPage.locator(".badge-ai")).toContainText("AI connector active");
    await expect(page.locator(".board-header .badge-ai")).toContainText("AI connector active");

    // The token names no server, room or key.
    expect(token).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    await expect(page.locator(".token-once-lead")).toHaveText(`Give it to “${name}”. It is shown only once, and anyone with it can use the boards you chose.`);

    // Only the hash of the secret went to the server: no request holds the secret or the token.
    const secret = b64u(parseAiToken(token));
    const post = requests.find((r) => r.method === "POST" && r.url.endsWith("/tokens"));
    expect(post).toBeDefined();
    const body = JSON.parse(post?.postData ?? "{}") as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["kind", "nameBlob", "rights", "secretHash"]);
    expect(body.kind).toBe("web");
    expect(body.rights).toBe("edit");
    expect(String(body.nameBlob)).not.toContain(mark());
    for (const r of requests) {
      expect(r.url).not.toContain(secret);
      expect(r.postData ?? "").not.toContain(secret);
      expect(r.postData ?? "").not.toContain(token);
      for (const value of Object.values(r.headers)) expect(value).not.toContain(secret);
    }

    // The token joined the board as a member: the other browser sees it in People.
    await roomMenu(memberPage, "people");
    await expect(memberPage.locator(".members-panel .member-name", { hasText: name })).toBeVisible();

    // The other browser does not manage the app: there it stands under the tokens, and can be ended for this board.
    await memberPage.click(".members-close");
    await roomMenu(memberPage, "tokens");
    const row = memberPage.locator(".token-row", { hasText: name });
    await expect(row.locator(".token-row-kind")).toHaveText("Web app");
    await expect(row.locator(".token-row-rights")).toHaveText("Read and edit");
    await expect(row.locator(".token-row-used")).toHaveText("Last used: Never");
    await row.locator(".token-revoke").click();
    const question = memberPage.locator(".dialog", { hasText: `Disconnect the AI app “${name}”?` });
    await expect(question.locator(".dialog-body")).toContainText("The AI app can't open this board any more.");
    await question.locator(".dialog-cancel").click();
    await memberPage.click(".tokens-back");

    // Done hides it for good: not on the page, not in the storage, not after a reload. Here the app stands once, among
    // the connected ones (P3-FIX-10).
    await page.click(".token-done");
    await expect(page.locator(".token-once")).toHaveCount(0);
    await expect(page.locator(".ai-app-name")).toHaveText(name);
    await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No other tokens.");
    const leftovers = async (): Promise<string> =>
      page.evaluate(() => {
        const fields = Array.from(document.querySelectorAll("input, textarea")).map((el) => (el as HTMLInputElement).value);
        return [document.documentElement.outerHTML, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, ...fields].join("\n");
      });
    expect(await leftovers()).not.toContain(secret);
    // A reload stays on the page, which has its own address (P3-FIX-03).
    await page.reload();
    await page.waitForSelector(".tokens-title");
    expect(await leftovers()).not.toContain(secret);
    await expect(page.locator(".board-header .badge-ai")).toContainText("AI connector active");

    // Disconnect: the confirm names the app; its card goes; every browser changes to the lasting note.
    await roomMenu(page, "tokens");
    await page.locator(".ai-disconnect").click();
    const confirm = page.locator(".dialog", { hasText: `Disconnect “${name}”?` });
    const [revokeMs] = await deliveryMs(
      page,
      { method: "DELETE", path: /^\/api\/v1\/rooms\/[^/]+\/tokens\/[^/]+$/ },
      async () => {
        await confirm.locator(".dialog-confirm").click();
        await expect(page.locator(".tokens-list-slot .state-empty")).toHaveText("No API tokens yet.");
      },
      [{ page: memberPage, selector: ".badge-ai-used", text: "AI connector was used since" }],
    );
    expect(revokeMs).toBeLessThan(1000);
    await expect(memberPage.locator(".badge-ai-used")).toContainText("AI connector was used since");
    await expect(memberPage.locator(".badge-ai")).toHaveCount(0);
    await expect(page.locator(".board-header .badge-ai-used")).toContainText("AI connector was used since");
    await expect(page.locator(".board-header .badge-ai")).toHaveCount(0);
    // The note has no way to dismiss it and is still there after a reload.
    await expect(page.locator(".connector-status button")).toHaveCount(0);
    await memberPage.reload();
    await memberPage.waitForSelector("main.board");
    await expect(memberPage.locator(".badge-ai-used")).toContainText("AI connector was used since");

    // Back to board returns to the board with the focus on the button that opened the page.
    await page.click(".tokens-back");
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".room-menu-button")).toBeFocused();

    await memberPage.close();
    await memberCtx.close();
  });

  test("a revoke that fails shows in its row and keeps the keyboard, also when the list was read again meanwhile (P3-REVIEW)", async ({ page }) => {
    await createRoom(page);
    await roomMenu(page, "tokens");
    const names = [`One ${mark()}`, `Two ${mark()}`] as const;
    await createToken(page, names[0]);
    await page.click(".token-done");
    const row = page.locator(".token-row", { hasText: names[0] });
    await expect(row).toBeVisible();
    // "Skip to board" leads nowhere here.
    await expect(page.locator(".skip-link")).toBeHidden();

    // The list is on its way while the person is asked.
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/v1/rooms/*/tokens", async (route) => {
      if (route.request().method() === "GET") await held;
      await route.continue();
    });
    await page.route("**/api/v1/rooms/*/tokens/*", (route) => route.abort());
    await createToken(page, names[1]);
    await page.click(".token-done");
    await row.locator(".token-revoke").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".dialog-cancel")).toBeFocused();
    answer();
    await expect(page.locator(".token-row")).toHaveCount(2);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const again = row.getByRole("button", { name: "Try again" });
    await expect(row.locator(".token-row-error")).toContainText("Cannot reach the server.");
    await expect(again).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(row.locator(".token-revoke")).toHaveText("Revoke");
    await expect(again).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("main.board")).toBeVisible();

    // With the server back it works, and the heading takes the focus of the row.
    await page.unrouteAll();
    await roomMenu(page, "tokens");
    await row.locator(".token-revoke").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.locator(".token-row")).toHaveCount(1);
    await expect(page.locator(".tokens-title")).toBeFocused();
  });

  test("a member creates a local token; the owner's reset dialog lists it and revokes it with the link", async ({ page, browser }) => {
    const { owner } = await createRoom(page, { roomName: `Tokens2 ${mark()}` });
    const { edit } = await linksOf(owner);
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await memberPage.goto(edit);
    await joinRoom(memberPage, `Mem ${mark()}`);

    // The join link may not open the board to an AI app; a local token works.
    await roomMenu(memberPage, "tokens");
    await expect(memberPage.locator(".ai-start-note")).toHaveText("Only the owner of this board can connect claude.ai, ChatGPT and other web apps.");
    await expect(memberPage.locator('.ai-access input[value="web"]')).toHaveCount(0);
    const name = `Local ${mark()}`;
    const token = await createToken(memberPage, name, { read: true });
    expect(token).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);
    await expect(memberPage.locator(".ai-connect")).toHaveCount(0);
    await expect(memberPage.locator(".token-once-lead")).toHaveText("It is shown only once. Anyone with this token can read this board.");
    await expect(memberPage.locator(".token-snippet-text").first()).toHaveText(`claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`);
    await memberPage.click(".token-done");
    await expect(memberPage.locator(".token-row", { hasText: name }).locator(".token-row-rights")).toHaveText("Read only");
    // A local token never turns the connector badge on.
    await expect(memberPage.locator(".connector-status")).toBeEmpty();
    await expect(page.locator(".connector-status")).toBeEmpty();

    // A token the owner made is not a token of the join link.
    await roomMenu(page, "tokens");
    const ownName = `Own ${mark()}`;
    await createToken(page, ownName);
    await page.click(".token-done");
    await expect(page.locator(".token-row")).toHaveCount(2);
    await page.click(".tokens-back");

    // Share → Reset link on the join row: the dialog names the member's token only.
    await page.click(".share-button");
    await page.locator('.share-row[data-role="edit"] .share-reset').click();
    const dialog = page.locator(".dialog", { hasText: "Reset the join link?" });
    await expect(dialog.locator(".share-reset-tokens")).toHaveText(`1 API token was created with the old link: ${name}.`);
    await expect(dialog.locator(".share-reset-actions button")).toHaveText(["Cancel", "Reset only", "Reset and revoke these"]);
    await dialog.locator(".dialog-confirm").click();
    await expect(page.locator(".share-revoke-status")).toHaveText("The API tokens of the old link were revoked.");
    await expect(page.locator('.share-row[data-role="edit"] .share-reset-note')).toContainText("New link — the old one no longer works.");
    await page.locator(".share-close").click();

    // The member's token is gone at once; the owner's own token stays.
    await roomMenu(page, "tokens");
    await expect(page.locator(".token-row")).toHaveCount(1);
    await expect(page.locator(".token-row .token-row-name")).toHaveText(ownName);

    await memberPage.close();
    await memberCtx.close();
  });
});
