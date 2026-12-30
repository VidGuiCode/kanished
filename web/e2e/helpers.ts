// Shared e2e helpers (P2-03): base URL and marker from globalSetup, room creation through the real
// UI (the board opens at once, no key card), the links read from the device record and derived
// with the same derivation as the app, and secret recording for the teardown scan. P2-20 adds the
// multi-browser pieces: opening a join or view link, a tile by its title, a timed `within`, and
// `restartServer`, which brings the server back on the same port and data dir.
import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, open, readFile, writeFile } from "node:fs/promises";
import { kill } from "node:process";
import { promisify } from "node:util";
import { expect, type Locator, type Page, type Request } from "@playwright/test";
import { importKey } from "../src/crypto/aead";
import { b64u } from "../src/crypto/b64u";
import { parseAiToken } from "../src/crypto/ai";
import { codeAuth, codeListKey, parseCode } from "../src/crypto/code";
import { formatLink, parseLink } from "../src/crypto/link";
import { deriveLinkSecret, newId } from "../src/crypto/secrets";
import { parseToken } from "../src/crypto/token";
import { encryptPayload } from "../src/model/codec";

const execFileP = promisify(execFile);

export function baseUrl(): string {
  const url = process.env.KANISHED_E2E_URL;
  if (url === undefined || url === "") throw new Error("KANISHED_E2E_URL is not set (globalSetup did not run)");
  return url;
}

// mark is the unique per-run marker. The specs put it in every room name, member name, card title,
// column name, description and comment they type, so a plaintext copy of any of those fails the
// teardown scan. Some typed strings carry no marker and the scan cannot see them: the fixed titles,
// drafts and column name of live-edit.spec.ts, the item texts of checklist.spec.ts and the filter
// text of multi-user.spec.ts.
export function mark(): string {
  const m = process.env.KANISHED_E2E_MARK;
  if (m === undefined || m === "") throw new Error("KANISHED_E2E_MARK is not set (globalSetup did not run)");
  return m;
}

export type RoomLinks = { owner: string; edit: string; view: string };

// recordSecrets appends the k and t values of a room link (one per line) to the secrets file the
// teardown scans for.
export async function recordSecrets(link: string): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file === undefined || file === "") return;
  const frag = new URL(link).hash.replace(/^#/, "");
  const params = new URLSearchParams(frag);
  const k = params.get("k") ?? "";
  const t = params.get("t") ?? "";
  await appendFile(file, `${k}\n${t}\n`);
}

// recordCode appends a personal code to the secrets file the teardown scans for (P3-21): as it is shown, without
// its dashes, the secret itself, the key of the list, and the value the server gets as the proof.
export async function recordCode(code: string): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file === undefined || file === "") return;
  const secret = await parseCode(code);
  const values = [code, code.replaceAll("-", ""), b64u(secret), b64u(await codeListKey(secret)), b64u(await codeAuth(secret))];
  await appendFile(file, `${values.join("\n")}\n`);
}

// SAVE_CODE is the button on the start page that starts a personal code (P3-21).
export const SAVE_CODE = "Save one code for all your boards";

// shownCode reads and records the code of the open dialog.
export async function shownCode(page: Page): Promise<string> {
  await expect(page.locator(".code-box")).toBeVisible({ timeout: 10_000 });
  const code = (await page.locator(".code-box").textContent()) ?? "";
  expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
  await recordCode(code);
  return code;
}

// saveCode saves one code for the boards of this browser, by writing it down.
export async function saveCode(page: Page): Promise<string> {
  const button = (name: string): Locator => page.getByRole("button", { name, exact: true });
  await page.goto(`${baseUrl()}/`);
  await button(SAVE_CODE).click();
  const code = await shownCode(page);
  await button("I wrote it down").click();
  await button("Done").click();
  await expect(page.locator(".dialog")).toHaveCount(0);
  await expect(page.locator(".device-rooms h2")).toHaveText("My boards");
  return code;
}

// ownerLinkFromDevice reads the owner link of the (single) room from the device record the app
// saved under "kanished.rooms.v1" (P2-03).
export async function ownerLinkFromDevice(page: Page): Promise<string> {
  const raw = await page.evaluate(() => localStorage.getItem("kanished.rooms.v1"));
  if (raw === null) throw new Error("no kanished.rooms.v1 record on this device");
  const arr = JSON.parse(raw) as Array<{ link?: string; role?: string }>;
  const rec = arr.find((r) => r.role === "owner") ?? arr[0];
  if (typeof rec?.link !== "string") throw new Error("device record has no link");
  return rec.link;
}

// linksOf derives the edit and view links from the owner link with the same derivation as the app
// (PROTOCOL.md §2, link version 1) and records all three secrets for the teardown scan.
export async function linksOf(owner: string): Promise<RoomLinks> {
  const parsed = parseLink(owner);
  const edit = formatLink({
    host: parsed.host,
    roomId: parsed.roomId,
    key: parsed.key,
    secret: await deriveLinkSecret(parsed.secret, "edit", 1),
  });
  const view = formatLink({
    host: parsed.host,
    roomId: parsed.roomId,
    key: parsed.key,
    secret: await deriveLinkSecret(parsed.secret, "view", 1),
  });
  const links: RoomLinks = { owner, edit, view };
  for (const link of [links.owner, links.edit, links.view]) await recordSecrets(link);
  return links;
}

// createRoom drives the start page: fills room name + display name, submits and waits for the
// board (P2-03: it opens at once, no key card), then reads the owner link from the device record.
// All names contain the marker.
export async function createRoom(
  page: Page,
  opts: { roomName?: string; displayName?: string } = {},
): Promise<RoomLinks & { roomName: string; displayName: string }> {
  const roomName = opts.roomName ?? `Project ${mark()}`;
  const displayName = opts.displayName ?? `Ana ${mark()}`;
  await page.goto(`${baseUrl()}/`);
  await page.fill("#room-name", roomName);
  await page.fill("#display-name", displayName);
  await page.click('button[type="submit"]');
  await page.waitForSelector("main.board"); // the board opens at once (P2-03)
  await waitForStoredChanges(page);
  const links = await linksOf(await ownerLinkFromDevice(page));
  return { ...links, roomName, displayName };
}

// openBoard waits for the board view (kept for the specs that create and open in two steps).
export async function openBoard(page: Page): Promise<void> {
  await page.waitForSelector("main.board");
}

// joinRoom fills the P2-05 join prompt and waits for the board.
export async function joinRoom(page: Page, displayName: string): Promise<void> {
  await page.fill("#join-name", displayName);
  await page.click('button[type="submit"]');
  await page.waitForSelector("main.board");
  await waitForStoredChanges(page);
}

// addCard adds a card to the column with the given title. The add-card form stays open after an
// add, so the button only exists when the form is closed. It waits for the server's answer, which builds the
// board again: what a test finds before it can be gone when the test measures it. A test in which no answer comes, or that wants to be quick, says so.
export async function addCard(page: Page, columnTitle: string, title: string, withoutWaiting?: "without waiting"): Promise<void> {
  const col = page.locator("section.column", { has: page.locator(".column-title", { hasText: columnTitle }) }).first();
  if ((await col.locator(".add-card-input").count()) === 0) {
    await col.locator(".add-card").click();
  }
  await col.locator(".add-card-input").fill(title);
  await col.locator(".add-card-submit").click();
  await expectVisible(col.locator(".card", { hasText: title }).first());
  if (!withoutWaiting) await waitForStoredChanges(page);
}

// waitForStoredChanges waits until this tab has no change waiting for the server: the board root
// carries data-pending, the count of own events the server has not confirmed yet
// (web/src/views/board.ts). The header's "Saved" lasts two seconds and can hide a newer queued
// change, so it cannot be used before a reload: with a change still unsent the board asks before
// the page unloads (P2-FIX-03b) and the reload hangs, or the change is lost (P2-FIX-14).
//
// A change counts only when it is encrypted, a moment after the click. So the page encrypts something too before the
// count is read: that ends after the small change that was asked for just before (P5-FIX-06). The browser does not promise this order.
// After several changes at once, wait first for what the last one shows.
export async function waitForStoredChanges(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // Not setTimeout, which a test can stop with page.clock.
    const task = (): Promise<void> =>
      new Promise((done) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
          port1.close();
          done();
        };
        port2.postMessage(0);
      });
    await task(); // what the click started has asked for its encryption
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, key, new Uint8Array(65_536));
    await task(); // and it is counted
  });
  await page.locator('main.board[data-pending="0"]').waitFor({ state: "attached" });
}

// onLayer waits until the entry that the browser stands on in its history belongs to the open layer with this number,
// 0 for the page itself (ui/layers.ts, P3-FIX-12). A person is never fast enough to press Back, or to load another page,
// before that; a test is, and then the step that the page still takes ends the one of the test. A layer that closed, or
// was open before a reload, leaves its entry for a moment: wait for 0 before the next layer opens and Back is pressed.
export async function onLayer(page: Page, n: number): Promise<void> {
  await expect.poll(() => page.evaluate(() => (history.state as { kanishedLayer?: number } | null)?.kanishedLayer ?? 0)).toBe(n);
}

// backToBoard leaves the API tokens page by its button and waits until the board is there: the button takes a step
// back in the history, which ends later. Before that a click opens its layer on the page that goes.
export async function backToBoard(page: Page): Promise<void> {
  await page.locator(".tokens-back").click();
  await expect(page.locator(".tokens-title")).toHaveCount(0);
  await expect(page.locator("main.board")).toBeVisible();
  await onLayer(page, 0);
}

// back presses the browser's Back button while n layers are open. It closes the one on top; with 0 it leaves the page.
export async function back(page: Page, n: number): Promise<void> {
  await onLayer(page, n);
  await page.goBack();
}

// backOverLayers goes to the page before this one while n layers are open, as a person does who holds Back down and
// chooses from the list.
export async function backOverLayers(page: Page, n: number): Promise<void> {
  await onLayer(page, n);
  await page.evaluate((steps) => history.go(steps), -1 - n);
}

// expectVisible waits for the locator to be visible (small local helper to keep the specs short).
async function expectVisible(loc: import("@playwright/test").Locator): Promise<void> {
  await loc.waitFor({ state: "visible" });
}

// isOnTop reports whether loc is what a click at its centre would hit: the element at that point is
// the locator's element or inside it. It is the e2e check for the layer order (P2-FIX-05). The box
// and the hit test are read in one step inside the page: the card panel rebuilds its content on
// every session change, so a box read first and tested later can belong to a button that is
// already gone (P2-FIX-26).
export async function isOnTop(loc: Locator): Promise<boolean> {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit !== null && (hit === el || el.contains(hit));
  });
}

// expectOnTop waits until loc is on top (isOnTop). A one-shot read right after the element became
// visible fails on a busy machine while the page still re-renders (the server confirms an event a
// moment later), so a positive layer check polls until it holds (P2-FIX-26).
export async function expectOnTop(loc: Locator, timeout = 5000): Promise<void> {
  await expect.poll(() => isOnTop(loc), { timeout }).toBe(true);
}

// Device is a record of a room that this browser remembers.
export type Device = { memberId: string; roomId: string; role: string; name: string; link: string };
export const devices = (page: Page): Promise<Device[]> => page.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as Device[]);

export type Post = (type: string, data: Record<string, unknown>) => Promise<void>;
// posterOf stores changes in the room of a link, as the person who has it open in page.
export async function posterOf(page: Page, link: string): Promise<Post> {
  const { roomId, key, secret } = parseLink(link);
  const by = (await devices(page)).find((d) => d.roomId === roomId)!.memberId;
  const imported = await importKey(key);
  return async (type, data) => {
    const blob = await encryptPayload(imported, roomId, { v: 1, type, by, at: Date.now(), data });
    const res = await fetch(`${baseUrl()}/api/v1/rooms/${roomId}/events`, {
      method: "POST", headers: { Authorization: `Bearer ${b64u(secret)}`, "Content-Type": "application/json" }, body: JSON.stringify({ id: newId(16), blob }),
    });
    expect(res.status, type).toBe(201);
  };
}

export const OAUTH_STATE = "a state/with+signs&=";

// OAuthApp is an AI app that asks to sign in, and the page it sends the person to.
export interface OAuthApp {
  clientId: string;
  verifier: string;
  url: string; // of the page, with the request
}

// newApp registers an app and writes its authorization request.
export async function newApp(redirectUri: string, name: string): Promise<OAuthApp> {
  const res = await fetch(`${baseUrl()}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: name }),
  });
  expect(res.status).toBe(201);
  const { client_id: clientId } = (await res.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: OAUTH_STATE, resource: `${baseUrl()}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "boards",
  });
  return { clientId, verifier, url: `${baseUrl()}/oauth/authorize?${query}` };
}

// openWay answers the question of the API tokens page, which AI app to connect, and opens one of the ways to do it
// (P3-FIX-10). kind is the value of the answer.
export async function openWay(page: Page, way: "Private" | "With a token", kind: "code" | "codex" | "other" = "code"): Promise<void> {
  await page.locator(`.ai-access input[value="${kind}"]`).check();
  const summary = page.locator(".ai-ways > details > summary", { hasText: way });
  if (!(await summary.evaluate((el) => (el.parentElement as HTMLDetailsElement).open))) await summary.click();
}

// recordToken adds the token string and its secret to the values the teardown looks for in the
// server's files and log: neither may ever be there.
export async function recordToken(token: string): Promise<void> {
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file === undefined || file === "") return;
  await appendFile(file, `${token}\n${b64u(parseToken(token).secret)}\n`);
}

// createToken fills the form on the open tokens page and returns the token that is shown once.
export async function createToken(page: Page, name: string, o: { read?: boolean } = {}): Promise<string> {
  await openWay(page, "Private");
  await page.fill(".token-name-input", name);
  if (o.read === true) await page.locator('.token-choice-rights input[value="read"]').check();
  await page.click(".token-create");
  await expect(page.locator(".token-once-title")).toHaveText("Copy your token now");
  const token = await page.locator(".token-value").inputValue();
  await recordToken(token);
  return token;
}

// connectAiApp presses "Connect with a token" on the API tokens page and returns the token that
// is shown once (P3-19). boards names the rows: "This board" or the name of another board. The token and
// its secret are recorded for the teardown scan.
export async function connectAiApp(page: Page, name: string, boards: Record<string, "read" | "edit">): Promise<string> {
  await openWay(page, "With a token");
  await page.click(".ai-connect");
  await page.fill(".ai-name", name);
  if (Object.keys(boards).some((b) => b !== "This board")) await page.locator(".ai-others > summary").click();
  for (const [board, access] of Object.entries(boards)) await aiRow(page.locator(".ai-form"), board).locator("select").selectOption(access);
  await page.click(".ai-submit");
  return newAiToken(page);
}

// newAiToken reads and records the token of an AI app that is on screen.
export async function newAiToken(page: Page): Promise<string> {
  await expect(page.locator(".token-once-title")).toHaveText("Copy your token now", { timeout: 10_000 });
  const token = await page.locator(".token-value").inputValue();
  const file = process.env.KANISHED_E2E_SECRETS;
  if (file !== undefined && file !== "") await appendFile(file, `${token}\n${b64u(parseAiToken(token))}\n`);
  return token;
}

// aiRow is the row of one board, in the form or in the card of a connected AI app.
export function aiRow(within: Locator, board: string): Locator {
  return within.locator(".ai-row").filter({ has: within.page().locator(".ai-row-name", { hasText: board }) });
}

// withConnectorNote makes the page believe, from its next load on, that an AI app had access to the board and
// lost it: the server takes only a few new AI connections a day from one address (P3-FIX-13). The room info and
// the "room" message of the stream both say it.
export async function withConnectorNote(page: Page): Promise<void> {
  await page.addInitScript((since) => {
    const real = window.fetch;
    window.fetch = async (...args) => {
      const res = await real(...args);
      if (!/\/api\/v1\/rooms\/[^/]+(\/stream\?.*)?$/.test(res.url) || res.body === null) return res;
      const words = new TransformStream<string, string>({
        transform: (text, out) => out.enqueue(text.replace('"webConnectorSince":null', `"webConnectorSince":${since}`)),
      });
      return new Response(res.body.pipeThrough(new TextDecoderStream()).pipeThrough(words).pipeThrough(new TextEncoderStream()), res);
    };
  }, Date.UTC(2026, 11, 25, 12));
}

// The Room menu of the board header (P2-FIX-39): People, Labels, Archived, Activity, API tokens,
// Rename room, Save owner key, Keep this room…, Export…, Move to a fresh room… and Burn room… are its items; on a phone also Filters and Sort. The button that
// opens it is "Room" on the desktop layout and the three-line button on a phone.
export type RoomMenuItem = "people" | "labels" | "archived" | "activity" | "tokens" | "filters" | "sort" | "rename" | "owner-key" | "keep" | "export" | "move" | "burn";

// isPhone says whether the page has the phone layout (ui/media.ts PHONE_QUERY: at most 640 px).
export function isPhone(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) <= 640;
}

// roomMenuButton is the selector of the button that opens the Room menu in the page's layout.
export function roomMenuButton(page: Page): string {
  return isPhone(page) ? ".header-menu-button" : ".room-menu-button";
}

// openRoomMenu opens the Room menu and waits until it is on screen.
export async function openRoomMenu(page: Page): Promise<Locator> {
  await page.click(roomMenuButton(page));
  const menu = page.locator(".menu.room-menu");
  await expect(menu).toBeVisible();
  return menu;
}

// roomMenu opens the Room menu and presses one item, the way a person does.
export async function roomMenu(page: Page, item: RoomMenuItem): Promise<void> {
  const menu = await openRoomMenu(page);
  await menu.locator(`.menu-${item}`).click();
}

// roomMenuLabels opens the Room menu, reads the names of its items and closes it with Escape.
export async function roomMenuLabels(page: Page): Promise<string[]> {
  const menu = await openRoomMenu(page);
  const labels = await menu.locator(".menu-item .menu-label").allTextContents();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  return labels;
}

// checklistMenu opens the menu of a checklist item of the open card (its "⋯" button, named after
// the item's text as it was typed) and presses one entry, the way a person does (P2-FIX-40).
export type ChecklistAction = "Edit" | "Move up" | "Move down" | "Delete";
export async function checklistMenu(page: Page, item: string, action: ChecklistAction): Promise<void> {
  await page.getByRole("button", { name: `Actions for: ${item}`, exact: true }).click();
  const menu = page.getByRole("menu", { name: `Actions for: ${item}`, exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: action, exact: true }).click();
}

// labelMenu opens the "⋯" menu of a label row of the open Labels panel and presses one entry, the
// way a person does (P2-FIX-54).
export type LabelAction = "Rename" | "Colour" | "Delete";
export async function labelMenu(page: Page, label: string, action: LabelAction): Promise<void> {
  await page.getByRole("button", { name: `Actions for: ${label}`, exact: true }).click();
  const menu = page.getByRole("menu", { name: `Actions for: ${label}`, exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: action, exact: true }).click();
}

// roomMenuYou opens the Room menu, reads its head line (who you are) and closes it.
export async function roomMenuYou(page: Page): Promise<string> {
  const menu = await openRoomMenu(page);
  const name = (await menu.locator(".menu-head-name").textContent()) ?? "";
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  return name;
}

// The side panels the Room menu opens (P2-FIX-29): the menu item, the panel, and the element that
// has the focus once the panel is open (the Labels panel starts in its name field, on a phone on its
// close button like the others). The list holds the owner's four panels.
const SIDE_PANELS = [
  { name: "People", item: "people", panel: ".members-panel", focus: ".members-close" },
  { name: "Labels", item: "labels", panel: ".labels-panel", focus: ".label-name-input" },
  { name: "Archived", item: "archived", panel: ".archived-panel", focus: ".archived-close" },
  { name: "Activity", item: "activity", panel: ".activity-panel", focus: ".activity-close" },
] as const;

// openSidePanel opens a side panel the way a person does: the Room menu, then the item. Nothing
// covers the header while no drawer is open.
async function openSidePanel(page: Page, p: (typeof SIDE_PANELS)[number]): Promise<void> {
  await roomMenu(page, p.item);
}

// outOfReach reads why a person cannot use an element under an open drawer (P2-FIX-30): it is
// inert, which takes it away from the keyboard and from a screen reader, and a click at its centre
// would hit something else (the drawer or its backdrop). Both are read in one step in the page.
async function outOfReach(loc: Locator): Promise<{ inert: boolean; covered: boolean }> {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { inert: el.closest("[inert]") !== null, covered: hit === null || !(hit === el || el.contains(hit)) };
  });
}

// closeSidePanel closes the open side panel in one of the three ways, in turn: Escape, the Close
// button, and a click on the dimmed page. On a phone the drawer covers the whole screen, so there
// is no dimmed page to click and the third way is the Close button again.
async function closeSidePanel(page: Page, panel: string, n: number, phone: boolean): Promise<void> {
  const way = n % 3;
  if (way === 0) {
    await page.keyboard.press("Escape");
  } else if (way === 1 || phone) {
    await page.locator(`${panel} button[aria-label="Close"]`).click();
  } else {
    // The bottom left corner of the window: every drawer is at the right edge.
    const height = page.viewportSize()?.height ?? 600;
    await page.mouse.click(10, height - 10);
  }
}

// expectOneSidePanelPerPair goes through every ordered pair of side panels (P2-FIX-29). Since
// P2-FIX-30 a side panel is a modal drawer, so the pair can no longer be open together: with the
// first panel open, the way to the second one (the button of the Room menu) is inert and covered,
// which is checked. The first panel is then closed, the second one opened, and exactly one side
// panel is on the page: the second one, visible, with the focus. Closing it leaves nothing open,
// and the focus is back on the button of the Room menu, which opened it. The three ways to close
// take turns. Every check is an expect that waits for the final state; nothing sleeps.
export async function expectOneSidePanelPerPair(page: Page, phone: boolean): Promise<void> {
  expect(isPhone(page)).toBe(phone);
  // No side panel is missing from the list: the owner's menu has these four, then "AI connections",
  // which is a page, and what follows opens no panel.
  const labels = await roomMenuLabels(page);
  expect(labels.slice(0, SIDE_PANELS.length + 1)).toEqual([...SIDE_PANELS.map((p) => p.name), "AI connections"]);
  const opener = page.locator(roomMenuButton(page));
  let n = 0;
  // No panel opens the keyboard of a phone (P2-FIX-54).
  const focusOf = (p: (typeof SIDE_PANELS)[number]): string => (phone ? 'button[aria-label="Close"]' : p.focus);
  for (const first of SIDE_PANELS) {
    for (const second of SIDE_PANELS) {
      if (first === second) continue;
      const what = `${first.name} then ${second.name}`;
      await openSidePanel(page, first);
      await expect(page.locator(`aside.side-panel${first.panel}`), what).toBeVisible();
      await expect(page.locator(`${first.panel} ${focusOf(first)}`), what).toBeFocused();
      // The second panel cannot be opened over the first: the way to it is out of reach.
      expect(await outOfReach(opener), what).toEqual({ inert: true, covered: true });
      await closeSidePanel(page, first.panel, n, phone);
      await expect(page.locator(".side-panel"), what).toHaveCount(0);
      await expect(page.locator(".drawer-backdrop"), what).toHaveCount(0);

      await openSidePanel(page, second);
      await expect(page.locator(`aside.side-panel${second.panel}`), what).toBeVisible();
      await expect(page.locator(".side-panel"), what).toHaveCount(1);
      await expect(page.locator(`${second.panel} ${focusOf(second)}`), what).toBeFocused();
      // The menu is closed again.
      await expect(page.locator(".menu"), what).toHaveCount(0);

      await closeSidePanel(page, second.panel, n + 1, phone);
      await expect(page.locator(".side-panel"), what).toHaveCount(0);
      await expect(opener, what).toBeFocused();
      n++;
    }
  }
  expect(n).toBe(12); // four panels, every ordered pair
}

// boxOf reads a bounding box that survives a re-render: the board and the card panel redraw on
// every change, so the element can be briefly detached and boundingBox() returns null. Poll until
// the box is there instead of throwing (P2-FIX-12, shared since P2-FIX-26).
export async function boxOf(loc: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  let box: Awaited<ReturnType<Locator["boundingBox"]>> = null;
  await expect.poll(async () => (box = await loc.boundingBox())).not.toBeNull(); // this box: a second look can miss it
  return box as unknown as { x: number; y: number; width: number; height: number };
}

// ringOutside says by how many px the focus ring of a control reaches over the edge of the board, which cuts it
// there (P3-FIX-13).
export async function ringOutside(loc: Locator): Promise<number> {
  return loc.evaluate((el) => {
    const { outlineStyle, outlineOffset, outlineWidth } = getComputedStyle(el);
    if (outlineStyle === "none") throw new Error("no focus ring");
    const ring = parseFloat(outlineOffset) + parseFloat(outlineWidth);
    const box = el.getBoundingClientRect();
    const board = (el.closest("main.board") as Element).getBoundingClientRect();
    return Math.max(board.left - box.left, box.right - board.right, board.top - box.top) + ring;
  });
}

export type CollectedRequest = { url: string; method: string; postData: string | null; headers: Record<string, string> };

// collectRequests records every request the page makes (url, method, postData, headers).
export function collectRequests(page: Page): CollectedRequest[] {
  const reqs: CollectedRequest[] = [];
  page.on("request", (r: Request) => {
    reqs.push({ url: r.url(), method: r.method(), postData: r.postData(), headers: r.headers() });
  });
  return reqs;
}

// openAndJoin opens a join link in a page and answers the name prompt (P2-20): joinRoom only works
// on the prompt, so a link that asked nothing fails here.
export async function openAndJoin(page: Page, link: string, displayName: string): Promise<void> {
  await page.goto(link);
  await joinRoom(page, displayName);
}

// openViewer opens a view link and waits for the read-only board (P2-20). A view link asks no name
// (OQ-02), so the badge is the first thing that proves the board is up.
export async function openViewer(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await page.waitForSelector("main.board");
  await expectVisible(page.locator(".role-badge", { hasText: "View only" }));
}

// card returns the tile's open button for a card title (P2-20). The tile's accessible name is the
// title plus its badges, so the title is matched as text inside the button.
export function card(page: Page, title: string): Locator {
  return page.locator("button.card-open", { hasText: title }).first();
}

// Accept names the request whose answer means "the server accepted the change": its method and the
// pattern of its URL path (P3-FIX-02).
export type Accept = { method: "POST" | "PATCH" | "DELETE"; path: RegExp };

// EVENT_POST is POST /api/v1/rooms/{id}/events, the request that stores one board change.
export const EVENT_POST: Accept = { method: "POST", path: /^\/api\/v1\/rooms\/[^/]+\/events$/ };

// Shown describes what a receiving page shows once the change has arrived: an element that matches
// selector, contains text and is visible, inside the column with that title when column is set.
export type Shown = { page: Page; selector: string; text: string; column?: string };

// SHOWN_WAIT_MS bounds how long the pages wait for the answer and for the change to show. It is not
// the live limit: the caller asserts the measured delivery time against the PRD's one second.
const SHOWN_WAIT_MS = 5000;

// watchAccept starts recording, inside the sender page, the requests that match accept: the page's
// fetch notes each call (method, URL, start), and a PerformanceObserver keeps the resource timing of
// the matching URLs. A call made earlier is forgotten.
async function watchAccept(page: Page, accept: Accept): Promise<void> {
  await page.evaluate(
    ({ method, source }) => {
      type Call = { url: string; at: number };
      type State = { method: string; path: RegExp; calls: Call[]; entries: PerformanceResourceTiming[]; obs: PerformanceObserver };
      const w = window as unknown as { __kanAccept?: State; __kanFetchWrapped?: boolean };
      w.__kanAccept?.obs.disconnect();
      const path = new RegExp(source);
      const entries: PerformanceResourceTiming[] = [];
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries() as PerformanceResourceTiming[]) {
          if (path.test(new URL(e.name).pathname)) entries.push(e);
        }
      });
      obs.observe({ type: "resource" });
      w.__kanAccept = { method, path, calls: [], entries, obs };
      if (w.__kanFetchWrapped === true) return;
      w.__kanFetchWrapped = true;
      // The app's API client calls globalThis.fetch at each request (src/api/client.ts), so the
      // wrapper sees every request the page sends from now on.
      const original = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const s = w.__kanAccept;
        if (s !== undefined) {
          const req = input instanceof Request ? input : null;
          const url = new URL(req !== null ? req.url : String(input), location.href);
          const m = (init?.method ?? req?.method ?? "GET").toUpperCase();
          if (m === s.method && s.path.test(url.pathname)) s.calls.push({ url: url.href, at: performance.now() });
        }
        return original(input, init);
      };
    },
    { method: accept.method, source: accept.path.source },
  );
}

// acceptedAt returns the wall-clock time (Date.now() scale) at which the answer to the first
// matching request arrived in the sender page: the resource timing's responseEnd of that request,
// read by the browser's network stack and not delayed by a busy page script.
async function acceptedAt(page: Page): Promise<number> {
  const r = await page.evaluate(async (waitMs) => {
    type State = { calls: Array<{ url: string; at: number }>; entries: PerformanceResourceTiming[]; obs: PerformanceObserver };
    const s = (window as unknown as { __kanAccept?: State }).__kanAccept;
    if (s === undefined) return { error: "no request watch in the sender page" };
    const end = performance.now() + waitMs;
    for (;;) {
      const call = s.calls[0];
      if (call !== undefined) {
        const e = s.entries
          .filter((x) => x.name === call.url && x.startTime >= call.at - 1)
          .sort((a, b) => a.startTime - b.startTime)[0];
        if (e !== undefined) {
          s.obs.disconnect();
          const status = (e as PerformanceResourceTiming & { responseStatus?: number }).responseStatus ?? 0;
          if (status !== 0 && (status < 200 || status > 299)) return { error: `the server answered ${status}` };
          return { at: Date.now() - performance.now() + e.responseEnd };
        }
      }
      if (performance.now() > end) {
        s.obs.disconnect();
        return { error: call === undefined ? "the action sent no matching request" : "the matching request got no answer" };
      }
      await new Promise((res) => setTimeout(res, 20));
    }
  }, SHOWN_WAIT_MS);
  if ("error" in r) throw new Error(`deliveryMs: ${r.error} within ${SHOWN_WAIT_MS} ms`);
  return r.at;
}

// watchShown starts a MutationObserver in the receiving page that notes the wall-clock time
// (Date.now()) at which the described element first exists and is visible. The element must not be
// there yet: a measurement that starts with the result already on the page would prove nothing.
async function watchShown(s: Shown): Promise<void> {
  await s.page.evaluate(
    ({ selector, text, column, waitMs }) => {
      const shownNow = (): boolean =>
        Array.from(document.querySelectorAll(selector)).some((el) => {
          if (!(el.textContent ?? "").includes(text)) return false;
          if (column !== null) {
            const title = el.closest("section.column")?.querySelector(".column-title")?.textContent ?? "";
            if (!title.includes(column)) return false;
          }
          return el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0;
        });
      if (shownNow()) throw new Error(`"${selector}" with the text is already shown before the change`);
      const w = window as unknown as { __kanShown?: Promise<number | null> };
      w.__kanShown = new Promise<number | null>((resolve) => {
        const obs = new MutationObserver(() => {
          if (!shownNow()) return;
          const at = Date.now();
          obs.disconnect();
          clearTimeout(timer);
          resolve(at);
        });
        obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
        const timer = setTimeout(() => {
          obs.disconnect();
          resolve(null);
        }, waitMs);
      });
    },
    { selector: s.selector, text: s.text, column: s.column ?? null, waitMs: SHOWN_WAIT_MS + 1000 },
  );
}

// shownAt waits for the receiving page's watch and returns its time.
async function shownAt(s: Shown): Promise<number> {
  const at = await s.page.evaluate(() => (window as unknown as { __kanShown?: Promise<number | null> }).__kanShown ?? null);
  if (at === null) throw new Error(`deliveryMs: "${s.selector}" did not show within ${SHOWN_WAIT_MS} ms`);
  return at;
}

// deliveryMs measures the app's own delivery time of one change (P3-FIX-02, PRD §5.5): from the
// moment the server's answer to the sender's request (accept) reaches the sender page, to the moment
// each receiving page shows the change. Both moments are taken inside the pages on the machine's
// wall clock, so Playwright's round trips, its polling interval and the time the sender page needs
// before it sends do not count — they grew with the machine's load and failed the 1 s checks on a
// busy PC (OQ-33). The server publishes a change before it answers, so a receiver can show it a
// few ms before the answer arrives: a value at or below zero is a fast delivery. One number per
// receiver, in the order given; the caller asserts each against the 1 s limit.
export async function deliveryMs(sender: Page, accept: Accept, act: () => Promise<void>, receivers: Shown[]): Promise<number[]> {
  await watchAccept(sender, accept);
  for (const r of receivers) await watchShown(r);
  await act();
  const accepted = await acceptedAt(sender);
  const shown: number[] = [];
  for (const r of receivers) shown.push(await shownAt(r));
  return shown.map((t) => t - accepted);
}

// envOrThrow reads a value globalSetup published.
function envOrThrow(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set (globalSetup did not run)`);
  return value;
}

// sleep waits ms milliseconds.
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// stopPid ends a server process and waits until the pid is gone (at most 5 s). Windows kills the
// process tree, like globalTeardown does. Anything but a positive integer returns at once: on POSIX
// kill(0) — and a NaN pid, which becomes 0 — signals the worker's own process group, and a missing
// or empty PID file reads as 0 or NaN.
async function stopPid(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === "win32") await execFileP("taskkill", ["/F", "/T", "/PID", String(pid)]);
    else kill(pid);
  } catch {
    // already gone
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      kill(pid, 0);
    } catch {
      return;
    }
    await sleep(100);
  }
}

// waitHealth polls /healthz until it answers like `up` wants, or the deadline passes (P2-20).
async function waitHealth(url: string, up: boolean, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    let healthy = false;
    try {
      const res = await fetch(`${url}/healthz`);
      healthy = res.ok;
    } catch {
      // not reachable at all: down
    }
    if (healthy === up) return;
    if (Date.now() > deadline) throw new Error(`/healthz was still ${healthy ? "up" : "down"} after ${deadlineMs} ms`);
    await sleep(100);
  }
}

// restartServer stops the e2e server, runs the test's checks while it is down, then starts the same
// binary again on the same port and data dir (P2-20, FR-SYNC-03). globalSetup publishes the binary,
// the address, the data dir, the log and the PID file, and the config runs one worker, so nothing
// else talks to the server meanwhile. The new process appends to the log the teardown scans.
//
// `detached: true` is required, not a preference: Playwright ends a project's worker process tree
// when the project is done, so a server spawned as a plain child dies with it and the next project
// (the phone one) cannot reach it. Detached, it outlives the worker; the teardown still stops it by
// the PID in the PID file.
export async function restartServer(stopFor: () => Promise<void>): Promise<void> {
  const bin = envOrThrow("KANISHED_E2E_BIN");
  const addr = envOrThrow("KANISHED_E2E_ADDR");
  const pidFile = envOrThrow("KANISHED_E2E_PIDFILE");
  const dataDir = envOrThrow("KANISHED_E2E_DATA");
  const logPath = envOrThrow("KANISHED_E2E_LOG");
  const url = baseUrl();

  await stopPid(Number((await readFile(pidFile, "utf-8")).trim()));
  await waitHealth(url, false, 10_000);
  await stopFor();

  // The port is free once the process is gone; the pause keeps the new bind from racing the old
  // listener's teardown on Windows.
  await sleep(500);
  const logFd = await open(logPath, "a");
  let pid: number | undefined;
  try {
    const child = spawn(bin, ["serve"], {
      env: {
        ...process.env,
        KANISHED_ADDR: addr,
        KANISHED_DATA_DIR: dataDir,
        KANISHED_LOG_LEVEL: "info",
        // The specs create many rooms from 127.0.0.1; limits have their own tests.
        KANISHED_ROOMS_PER_IP_PER_DAY: "100000",
        KANISHED_RATE_LIMIT_TOKEN: "100000/min",
        KANISHED_RATE_LIMIT_LINK: "100000/min",
        KANISHED_RATE_LIMIT_ADDRESS: "100000/min",
        KANISHED_RATE_LIMIT_PRESENCE: "100000/min",
        KANISHED_RATE_LIMIT: "100000/min",
      },
      stdio: ["ignore", logFd.fd, logFd.fd],
      detached: true,
    });
    pid = child.pid;
    // Nothing here waits for the server's exit; the worker must not stay alive for it.
    child.unref();
  } finally {
    // The child holds its own copy of the handle; the parent's handle is closed here so it is not
    // closed by the garbage collector (a deprecation Node warns about, and an error later).
    await logFd.close();
  }
  if (pid === undefined) throw new Error("could not spawn kanished serve again");
  // The PID file is written before the health wait: a server that never becomes healthy is still
  // detached and running, and this file is the only handle the teardown has on it.
  await writeFile(pidFile, String(pid));
  await waitHealth(url, true, 20_000);
}

// twoFrames waits until the browser has drawn: Safari scrolls one frame after the focus.
export async function twoFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

// movedByFocus scrolls the page ("html") or a panel to a place, gives a control the focus, and says how far this moved it.
export async function movedByFocus(page: Page, scroller: string, top: number, control: Locator): Promise<number> {
  const box = page.locator(scroller);
  await expect(control, "it gets the focus only now").not.toBeFocused();
  const from = await box.evaluate((el, y) => ((el.scrollTop = y), el.scrollTop), top);
  expect(from, "there is something to scroll").toBeGreaterThan(0);
  await twoFrames(page);
  await control.focus();
  await twoFrames(page);
  return Math.abs((await box.evaluate((el) => el.scrollTop)) - from);
}

// largeText sets the text size of the browser, 200 % if nothing else is asked for. Only Chromium lets a test do that. In the others the
// page gets the size. There "rem" keeps the size of the browser in two places, in media queries and, in WebKit, on the page itself, so
// they get the lengths they have with that size.
export async function largeText(page: Page, px = 32): Promise<void> {
  if (page.context().browser()?.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: px } });
    return;
  }
  await page.evaluate((size) => {
    // The texts of the style sheet, for a second size.
    const texts = ((window as { sheetTexts?: Map<CSSRule, string> }).sheetTexts ??= new Map());
    const inPx = (rule: CSSRule, now: string): string => {
      if (!texts.has(rule)) texts.set(rule, now);
      return texts.get(rule)!.replace(/([\d.]+)r?em\b/g, (_, n) => `${Number(n) * size}px`);
    };
    const correct = (rules: CSSRuleList): void => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) rule.media.mediaText = inPx(rule, rule.media.mediaText);
        const bar = rule instanceof CSSStyleRule ? rule.style.getPropertyValue("--bar") : "";
        if (bar) (rule as CSSStyleRule).style.setProperty("--bar", inPx(rule, bar)); // the scroll-padding of the page
        if ("cssRules" in rule) correct(rule.cssRules as CSSRuleList);
      }
    };
    for (const sheet of document.styleSheets) correct(sheet.cssRules);
    document.documentElement.style.fontSize = `${size}px`;
  }, px);
}

// typeDate types the parts of a date (month, day, year) into the date field that has the focus. WebKit stays in a
// part until an arrow key moves on; the others go on by themselves when a part is full.
export async function typeDate(page: Page, ...parts: string[]): Promise<void> {
  const webkit = page.context().browser()?.browserType().name() === "webkit";
  for (const part of parts) {
    await page.keyboard.type(part, { delay: 30 });
    if (webkit && part.length === 2) await page.keyboard.press("ArrowRight");
  }
}
