// success-criteria.spec.ts (P5-07): what PRD §5 promises about the time from a join link to the first change (1), the
// text on the server's disk (4), how fast a change reaches the others (5) and a burned room (6), each measured once and
// printed. docs/TESTING.md §6.2 has the results.
import { randomBytes } from "node:crypto";
import { appendFile, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { parseToken } from "../src/crypto/token";
import { addCard, baseUrl, card, createRoom, deliveryMs, EVENT_POST, mark, openAndJoin, openViewer, openWay, roomMenu, waitForStoredChanges } from "./helpers";

const DATA = (): string => process.env.KANISHED_E2E_DATA ?? "";

// roomFiles names the files of the room of a link on the server's disk.
async function roomFiles(link: string): Promise<string[]> {
  return (await readdir(join(DATA(), "rooms"))).filter((n) => n.startsWith(parseLink(link).roomId)).sort();
}

test("C1: a new person opens the join link, types a name and adds a card in under 30 s", async ({ page, browser }) => {
  const { edit } = await createRoom(page, { roomName: `Criteria ${mark()}` });
  const ctx = await browser.newContext();
  try {
    const guest = await ctx.newPage();
    const title = `First ${mark()}`;
    const from = performance.now();
    await openAndJoin(guest, edit, `Bo ${mark()}`);
    await addCard(guest, "To do", title);
    await waitForStoredChanges(guest);
    const ms = Math.round(performance.now() - from);
    await expect(card(page, title)).toBeVisible();
    console.log(`C1 join link to a stored card: ${ms} ms`);
    expect(ms).toBeLessThan(30_000);
  } finally {
    await ctx.close();
  }
});

test("C4: no title, description, comment or name of a board is in the files of the server", async ({ page }) => {
  const text = `ZEBRA-PLAINTEXT-CHECK-${randomBytes(6).toString("hex")}`;
  const { owner } = await createRoom(page, { roomName: `Room ${text}`, displayName: `Ana ${text}` });
  await addCard(page, "To do", `Card ${text}`);
  await card(page, text).click();
  await page.locator(".card-panel-add-desc").click();
  await page.locator(".card-panel-desc-input").fill(`Description ${text}`);
  await page.locator(".card-panel-save").click();
  await page.locator(".comment-add-input").fill(`Comment ${text}`);
  await page.locator(".comment-add-button").click();
  await expect(page.locator(".comment-text")).toContainText(text);
  await waitForStoredChanges(page);

  const searched: string[] = [];
  let bytes = 0;
  for (const entry of await readdir(DATA(), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const buf = await readFile(join(entry.parentPath, entry.name));
    bytes += buf.length;
    searched.push(entry.name);
    for (const encoding of ["utf8", "utf16le"] as const) {
      expect(buf.includes(Buffer.from(text, encoding)), `${entry.name} has the text (${encoding})`).toBe(false);
    }
  }
  for (const name of await roomFiles(owner)) expect(searched).toContain(name); // the room itself was searched
  expect(searched).toContain(`${parseLink(owner).roomId}.db`);
  console.log(`C4 searched ${bytes} bytes of the data folder: no match`);
});

// notePress notes, in the page of the sender, when Enter was pressed last.
async function notePress(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (window as unknown as { pressed: number }).pressed = Date.now();
    }, true);
  });
}

test("C5: nine of ten changes of a title reach a member and a viewer within 1 s of the key press", async ({ page, browser }) => {
  test.setTimeout(60_000);
  const { edit, view } = await createRoom(page, { roomName: `Criteria ${mark()}`, displayName: `Ana ${mark()}` });
  await addCard(page, "To do", `Title 0 ${mark()}`);
  const memberCtx = await browser.newContext();
  const viewerCtx = await browser.newContext();
  try {
    const member = await memberCtx.newPage();
    await openAndJoin(member, edit, `Bo ${mark()}`);
    const viewer = await viewerCtx.newPage();
    await openViewer(viewer, view);
    for (const p of [member, viewer]) await expect(card(p, `Title 0 ${mark()}`)).toBeVisible();
    await waitForStoredChanges(member);
    await notePress(page);
    await card(page, `Title 0 ${mark()}`).click();

    const accepted: number[] = []; // from the answer of the server (deliveryMs)
    const pressed: number[] = []; // from the key press of the person who changes it, the longer way
    const slower: number[] = []; // of each change, the receiver that showed it later, from the key press
    for (let i = 1; i <= 10; i++) {
      const title = `Title ${i} ${mark()}`;
      await waitForStoredChanges(page);
      await page.locator(".card-panel-edit-title").click();
      await page.locator(".card-panel-title-input").fill(title);
      const receivers = [member, viewer].map((p) => ({ page: p, selector: "button.card-open", text: title }));
      accepted.push(...(await deliveryMs(page, EVENT_POST, () => page.locator(".card-panel-title-input").press("Enter"), receivers)));
      const from = await page.evaluate(() => (window as unknown as { pressed: number }).pressed);
      for (const p of [member, viewer]) {
        pressed.push((await p.evaluate(() => (window as unknown as { __kanShown: Promise<number> }).__kanShown)) - from);
      }
      slower.push(Math.max(...pressed.slice(-2)));
    }
    // Largest first: of 20 values the second is the 95th percentile, and the tenth is the larger one of the middle two.
    const down = (values: number[]): number[] => values.map(Math.ceil).sort((a, b) => b - a);
    const [press, answer, changes] = [down(pressed), down(accepted), down(slower)];
    console.log(`C5 from the key press until it shows: max ${press[0]} ms, p95 ${press[1]} ms, median ${press[9]} ms, ` +
      `slowest change but one ${changes[1]} ms; ` +
      `from the server's answer: max ${answer[0]} ms, p95 ${answer[1]} ms (20 values)`);
    expect(press).toHaveLength(20);
    expect(answer).toHaveLength(20);
    expect(changes).toHaveLength(10);
    // The promise is about the key press. Only this includes the time before the server publishes a change. A busy PC
    // can make a single change slow, so one of the ten may be; from the answer on, every value counts.
    expect(changes[1]).toBeLessThan(1000);
    expect(answer[0]).toBeLessThan(1000);
  } finally {
    await memberCtx.close();
    await viewerCtx.close();
  }
});

test("C6: after a burn the files are gone, and every link and token gets room_not_found", async ({ page }) => {
  const { owner, edit, view, roomName } = await createRoom(page, { roomName: `Criteria ${mark()}` });
  await addCard(page, "To do", `Card ${mark()}`);
  await waitForStoredChanges(page);
  await roomMenu(page, "tokens");
  await openWay(page, "Private");
  await page.fill(".token-name-input", `Agent ${mark()}`);
  await page.click(".token-create");
  await expect(page.locator(".token-once-title")).toHaveText("Copy your token now");
  const token = await page.locator(".token-value").inputValue();
  const secrets = { owner: parseLink(owner).secret, join: parseLink(edit).secret, view: parseLink(view).secret, token: parseToken(token).secret };
  await appendFile(process.env.KANISHED_E2E_SECRETS ?? "", `${token}\n${b64u(secrets.token)}\n`);
  await page.click(".token-done");
  await page.goto(owner);
  await page.waitForSelector("main.board");

  const { roomId } = parseLink(owner);
  const answers = async (): Promise<Record<string, string>> => {
    const got: Record<string, string> = {};
    for (const [name, secret] of Object.entries(secrets)) {
      const res = await fetch(`${baseUrl()}/api/v1/rooms/${roomId}`, { headers: { Authorization: `Bearer ${b64u(secret)}` } });
      const body = (await res.json()) as { error?: { code: string } };
      got[name] = `${res.status} ${body.error?.code ?? "ok"}`;
    }
    return got;
  };
  expect(await answers()).toEqual({ owner: "200 ok", join: "200 ok", view: "200 ok", token: "200 ok" });
  const before = await roomFiles(owner);
  expect(before).toContain(`${roomId}.db`);

  await roomMenu(page, "burn");
  await page.getByLabel("Room name").fill(roomName);
  await page.getByRole("button", { name: "Burn room", exact: true }).click();
  await expect(page.locator(".problem-page")).toContainText("You burned this room.");
  const gone = "404 room_not_found";
  expect(await answers()).toEqual({ owner: gone, join: gone, view: gone, token: gone });
  expect(await roomFiles(owner)).toEqual([]);
  console.log(`C6 ${before.length} files before the burn, 0 after; three links and one token: ${gone}`);
});
