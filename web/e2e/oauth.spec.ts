// oauth.spec.ts (P3-08c): an AI app sends a person to Kanished to sign in. The specs do what the app does with
// plain requests: register, open the page, take the code from the return address, exchange it, call /mcp. The AI
// app's own website is never reached: its address is answered here.
//
// The server takes 10 new AI connections a day from one address, and the whole suite is one address: the main test
// makes the only one of this file.
import { createHash, randomBytes } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { aiRow, baseUrl, collectRequests, createRoom, mark, roomMenu, waitForStoredChanges } from "./helpers";

const T = 10_000;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const STATE = "a state/with+signs&=";

// record puts what no file of the server may hold into the list that the teardown looks for.
async function record(...secrets: string[]): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file !== undefined && file !== "") await appendFile(file, `${secrets.join("\n")}\n`);
}

interface App {
  clientId: string;
  verifier: string;
  url: string; // of the page, with the request
}

// newApp registers an app and writes its authorization request.
async function newApp(redirectUri: string, name: string): Promise<App> {
  const res = await fetch(`${baseUrl()}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: name }),
  });
  expect(res.status).toBe(201);
  const { client_id: clientId } = (await res.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: STATE, resource: `${baseUrl()}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "boards",
  });
  return { clientId, verifier, url: `${baseUrl()}/oauth/authorize?${query}` };
}

// answers takes the place of the AI app's website and collects the addresses that the browser was sent to.
async function answers(page: Page, pattern: string): Promise<URL[]> {
  const got: URL[] = [];
  await page.context().route(pattern, (route) => {
    got.push(new URL(route.request().url()));
    return route.fulfill({ contentType: "text/html", body: "<h1>The AI app</h1>" });
  });
  return got;
}

async function exchange(app: App, code: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl()}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: app.clientId, code_verifier: app.verifier, redirect_uri: CLAUDE }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

// call sends one request to /mcp as the app does.
async function call(token: string, method: string, params: object = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl()}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, text: await res.text() };
}

// finish takes the code from the return address and gives the access token for it.
async function finish(app: App, back: URL): Promise<string> {
  expect(`${back.origin}${back.pathname}`).toBe(CLAUDE);
  expect(Object.fromEntries(back.searchParams)).toEqual({ code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as string, state: STATE, iss: baseUrl() });
  const code = back.searchParams.get("code") ?? "";
  const { status, body } = await exchange(app, code);
  expect(status, JSON.stringify(Object.keys(body))).toBe(200);
  const access = String(body.access_token);
  await record(code, access, String(body.refresh_token));
  expect(access).toMatch(/^kan_oa_/);
  return access;
}

const heading = (page: Page) => page.getByRole("heading", { level: 2 });

test.describe("An AI app signs in (P3-08c)", () => {
  test("choose boards, back to the app, use them; then the same boards again", async ({ page }) => {
    test.setTimeout(60_000);
    const sent = collectRequests(page);
    const errors: string[] = [];
    page.on("console", (m) => (m.type() === "error" || m.type() === "warning" ? errors.push(m.text()) : undefined));
    const alpha = `Alpha ${mark()}`;
    const beta = `Beta ${mark()}`;
    await createRoom(page, { roomName: alpha });
    await waitForStoredChanges(page);
    await createRoom(page, { roomName: beta });
    await waitForStoredChanges(page);
    const boardUrl = page.url();
    const got = await answers(page, "https://claude.ai/**");
    const name = `Claude ${mark()}`;
    const app = await newApp(CLAUDE, name);

    await page.goto(app.url);
    await expect(heading(page)).toHaveText("Connect this AI app?");
    await expect(page.locator(".consent-at")).toHaveText("claude.ai");
    await expect(page.locator(".consent-name")).toHaveText(`calls itself “${name}”`);
    await expect(page.locator(".ai-form select")).toHaveCount(2);
    for (const select of await page.locator(".ai-form select").all()) await expect(select).toHaveValue("none");
    await aiRow(page.locator(".ai-form"), alpha).locator("select").selectOption("read");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible({ timeout: T });
    expect(got).toHaveLength(1);
    // The app has the code, but it did not use it yet: nobody is signed in, and the page says so (P3-FIX-10).
    const beside = await page.context().newPage();
    await beside.goto(`${boardUrl}/tokens`);
    const line = beside.locator(".ai-app-line");
    const nobody = "claude.ai: Nobody is signed in now. If you just connected it, wait a minute. Otherwise start again in the AI app, or disconnect it here.";
    const signedIn = "Signed in from claude.ai. To sign in again, start in the AI app.";
    // back is the person who comes back to that tab: it says who is signed in now, without a reload.
    const back = (): Promise<void> => expect(async () => {
      await beside.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(line).toHaveText(signedIn, { timeout: 1000 });
    }).toPass({ timeout: T });
    await expect(line).toHaveText(nobody, { timeout: T });
    const access = await finish(app, got[0] as URL);
    await back();
    expect((await call(access, "tools/list")).text).toContain("list_boards");
    const boards = await call(access, "tools/call", { name: "list_boards", arguments: {} });
    expect(boards.text).toContain(alpha);
    expect(boards.text).not.toContain(beta);

    // The page is not in the history any more: Back goes to where the person was before.
    await page.goBack();
    await expect(page).toHaveURL(boardUrl);
    await expect(page.locator("main.board")).toBeVisible();

    // The app stands on the API tokens page, finished, and a new token is not offered.
    await roomMenu(page, "tokens");
    const card = page.locator(".ai-app");
    await expect(card.locator(".ai-app-name")).toHaveText(name);
    await expect(card.locator(".ai-app-line")).toHaveText(["Signed in from claude.ai. To sign in again, start in the AI app."]);
    await expect(card.locator(".ai-new-token")).toBeHidden();

    // The app asks again: one press, and the sign-in before stops.
    const again = await newApp(CLAUDE, name);
    await page.goto(again.url);
    await expect(page.locator(".consent-boards")).toHaveText(`${alpha} Read`);
    await expect(page.locator(".code-row .hint")).toHaveText(/^Connected: .+ · Last used: /);
    // A line stands between two connections, and nowhere else: a second one is put there for the look only.
    const lines = await page.locator(".code-row").evaluate((row) => {
      const copy = row.cloneNode(true) as HTMLElement;
      row.after(copy);
      const widths = [row, copy].map((el) => getComputedStyle(el).borderTopWidth);
      copy.remove();
      return widths;
    });
    expect(lines).toEqual(["0px", "1px"]);
    // The server does not answer at first. The buttons are locked meanwhile, and the keyboard is where it was after.
    let drop = (): void => undefined;
    const dropped = new Promise<void>((resolve) => (drop = resolve));
    await page.route("**/oauth/consent", (route) => dropped.then(() => route.abort()));
    await page.getByRole("button", { name: "Use these boards" }).press("Enter");
    const waiting = page.getByRole("button", { name: "Connecting…" });
    await expect(waiting).toBeDisabled();
    await expect(waiting).not.toBeFocused(); // a locked button loses the focus a moment later
    drop();
    const retry = page.getByRole("button", { name: "Try again" });
    await expect(retry).toBeFocused();
    await expect(page.locator(".code-row .field-error")).toContainText("Cannot reach the server");
    await page.unroute("**/oauth/consent");
    expect(errors.splice(0).every((e) => e.includes("ERR_FAILED")), "only the request that got no answer").toBe(true);
    await retry.press("Enter");
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible({ timeout: T });
    // The page that was open all the time says that the sign-in before has ended, and then that the new one is there.
    await expect(line).toHaveText(nobody, { timeout: T });
    const second = await finish(again, got[1] as URL);
    await back();
    await beside.close();
    expect((await call(second, "tools/list")).status).toBe(200);
    expect((await call(access, "tools/list")).status).toBe(401);
    const requests = sent.map((r) => r.url);
    expect(requests.filter((u) => u.endsWith("/api/v1/ai-connection/token"))).toHaveLength(1);
    // The code went into no address of Kanished, and the page asked nobody else.
    for (const u of requests) expect(new URL(u).origin === baseUrl() || u.startsWith(CLAUDE), u).toBe(true);
    for (const back of got) expect(requests.filter((u) => u.startsWith(baseUrl())).join("\n")).not.toContain(back.searchParams.get("code"));
    expect(errors).toEqual([]);

    // Clean up: the app has no access when the test ends.
    await page.goto(boardUrl);
    await roomMenu(page, "tokens");
    await page.locator(".ai-disconnect").click();
    await page.locator(".dialog .dialog-confirm").click();
    await expect(page.locator(".ai-app")).toHaveCount(0, { timeout: T });
    expect((await call(second, "tools/list")).status).toBe(401);
  });

  test("with 20 boards every message is in view, on a phone too, and also with very large text", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await createRoom(page);
    await waitForStoredChanges(page);
    // Nineteen more that only this browser knows: nothing here reaches the server for a board.
    await page.evaluate(() => {
      const [room] = JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as { roomId: string; link: string; name: string }[];
      if (room === undefined) throw new Error("no room");
      const more = Array.from({ length: 19 }, (_, i) => {
        const roomId = `${String.fromCharCode(65 + i)}${room.roomId.slice(1)}`;
        return { ...room, roomId, name: `Board ${i + 1}`, link: room.link.replace(room.roomId, roomId) };
      }).filter((r) => r.roomId !== room.roomId);
      localStorage.setItem("kanished.rooms.v1", JSON.stringify([room, ...more]));
    });
    await page.route("**/api/v1/rooms/*/tokens", (route) => route.fulfill({ status: 403, json: { error: { code: "token_limit_reached", message: "m" } } }));
    const { url } = await newApp(CLAUDE, `Claude ${mark()}`);
    await page.goto(url);
    const form = page.locator(".ai-form");
    const selects = form.locator("select");
    expect(await selects.count()).toBeGreaterThan(18);
    const connect = form.locator(".ai-submit");
    await connect.click();
    await expect(form.locator(".field-error")).toHaveText("Choose at least one board.");
    await expect(form.locator(".field-error")).toBeInViewport({ ratio: 1 });
    await expect(selects.first()).toBeFocused();
    // Also when the first board is half out of view already.
    await selects.first().evaluate((el) => {
      el.blur();
      window.scrollTo(0, window.scrollY + el.getBoundingClientRect().top - 2);
    });
    await connect.evaluate((el: HTMLButtonElement) => el.click());
    await expect(form.locator(".field-error")).toBeInViewport({ ratio: 1 });

    await selects.first().selectOption("read");
    await connect.click();
    const note = form.locator(".ai-row-note.is-error");
    await expect(note).toContainText("maximum number of API tokens");
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(selects.first()).toBeFocused();

    await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    const [card, box] = await Promise.all([form.boundingBox(), selects.first().boundingBox()]);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThan((card?.x ?? 0) + (card?.width ?? 0));
  });

  test("Cancel tells a program on this device that the person said no", async ({ page }) => {
    await createRoom(page);
    const got = await answers(page, "http://localhost:47999/**");
    const { url } = await newApp("http://localhost:47999/cb", `Program ${mark()}`);
    await page.goto(url);
    await expect(page.locator(".consent-at")).toHaveText("localhost:47999");
    await expect(page.locator(".consent-who")).toContainText("It is a program on this device.");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible();
    expect(Object.fromEntries(got[0]?.searchParams ?? [])).toEqual({ error: "access_denied", state: STATE, iss: baseUrl() });
    // A link with a mistake in it sends nobody there unasked: anybody can write one (P3-REVIEW).
    await page.goto(url.replace("code_challenge_method=S256", "code_challenge_method=plain"));
    const back = page.getByRole("button", { name: "Back to localhost:47999" });
    await expect(back).toBeVisible();
    await expect(page.locator(".problem-page")).toContainText("The AI app sent something wrong. Start again in the AI app.");
    expect(got).toHaveLength(1);
    await back.click();
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible();
    expect(got[1]?.searchParams.get("error")).toBe("invalid_request");
  });

  test("an app that Kanished does not know: a warning, a second question, and nobody is sent away unasked", async ({ page }) => {
    const { roomName } = await createRoom(page);
    const got = await answers(page, "https://claude.ai.example/**");
    const { url } = await newApp("https://claude.ai.example/cb", `Claude\u202e ${mark()}`);
    await page.goto(url);
    await expect(page.locator(".consent-at")).toHaveText("claude.ai.example");
    await expect(page.locator(".consent-name bdi")).toHaveText(`Claude ${mark()}`);
    await expect(page.locator(".ai-warning").first()).toContainText("Kanished does not know this address");
    await aiRow(page.locator(".ai-form"), roomName).locator("select").selectOption("edit");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const dialog = page.locator(".dialog");
    await expect(dialog).toContainText("Connect claude.ai.example?");
    await dialog.locator(".dialog-cancel").click();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(heading(page)).toHaveText("Nothing was connected");
    await expect(page.locator(".my-boards")).toContainText("You can close this page.");
    expect(got).toEqual([]);
    await page.getByRole("button", { name: "Back to claude.ai.example" }).click();
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible();
    expect(got[0]?.searchParams.get("error")).toBe("access_denied");
  });

  test("what only looks the same is told apart: an unknown address on a known website, and boards of one name (P3-FIX-10)", async ({ page }) => {
    const roomName = `Website ${mark()}`;
    await createRoom(page, { roomName });
    await waitForStoredChanges(page);
    await createRoom(page, { roomName });
    await waitForStoredChanges(page);
    const got = await answers(page, "https://claude.ai/**");
    const address = `https://claude.ai/some/${"long/".repeat(12)}page?next=x`;
    const { url } = await newApp(address, "Claude");
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(url);
    await expect(page.locator(".consent-at")).toHaveText(address);
    await expect(page.locator(".ai-warning").first()).toContainText("Kanished knows claude.ai, but not this address on it");
    const ids = await page.evaluate(() => (JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as { roomId: string }[]).map((r) => r.roomId));
    for (const id of ids) {
      const select = page.locator(`.ai-row[data-room-id="${id}"] select`);
      await expect(select).toHaveAccessibleName(new RegExp(`^${roomName} ?Opened .+, id ${id}$`));
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.locator(".ai-form select").first().selectOption("read");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const dialog = page.locator(".dialog");
    await expect(dialog.locator("h2")).toHaveText(`Connect ${address}?`);
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await dialog.locator(".dialog-cancel").click();
    expect(got).toEqual([]);
  });

  test("a browser without boards, a link that does not work, and a request with a mistake", async ({ page }) => {
    const got = await answers(page, "https://claude.ai/**");
    const app = await newApp(CLAUDE, `Claude ${mark()}`);
    await page.goto(app.url);
    await expect(heading(page)).toHaveText("This browser does not know your boards");
    await expect(page.locator(".my-boards")).toContainText("Start again in the browser where you use them");
    await page.getByRole("button", { name: "Open my boards here" }).click();
    await expect(page).toHaveURL(`${baseUrl()}/my-boards`);

    // A browser refuses this address although the server takes it.
    const odd = await newApp("com.example.app://x:99999/cb", "Odd");
    for (const url of [`${baseUrl()}/oauth/authorize`, app.url.replace("client_id=kc1_", "client_id=kc1_A"), odd.url]) {
      await page.goto(url);
      await expect(heading(page)).toHaveText("This sign-in link does not work");
      await expect(page.locator(".problem-page p")).not.toBeEmpty();
      await expect(page.getByRole("button", { name: "Back to start" })).toBeVisible();
    }
    expect(got).toEqual([]);

    // The mistake of a known app goes to the app, which can say what it is.
    await page.goto(app.url.replace("code_challenge_method=S256", "code_challenge_method=plain"));
    await expect(page.getByRole("heading", { name: "The AI app" })).toBeVisible();
    expect(got[0]?.searchParams.get("error")).toBe("invalid_request");
  });
});
