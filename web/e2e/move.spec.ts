// move.spec.ts (P4-09c): the owner moves the board to a fresh room, on a desktop and on a phone with a personal code.
// The new board is the old one, the old links show the page of a room that is gone, everybody who had the old board
// open sees that page at once, and nothing readable leaves the browser.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { importKey } from "../src/crypto/aead";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import { newId } from "../src/crypto/secrets";
import { encryptPayload } from "../src/model/codec";
import type { BoardState } from "../src/model/types";
import { addCard, baseUrl, boxOf, card, collectRequests, createRoom, mark, onLayer, openAndJoin, recordSecrets, roomMenu, saveCode, waitForStoredChanges } from "./helpers";

const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const GONE = "This room no longer exists";

const dialogOf = (page: Page, name: string): Locator => page.getByRole("dialog", { name });
const files = async (): Promise<string[]> => readdir(join(process.env.KANISHED_E2E_DATA ?? "", "rooms"));

type Device = { memberId: string; roomId: string; role: string; name: string; link: string };
const devices = (page: Page): Promise<Device[]> => page.evaluate(() => JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as Device[]);

type Post = (type: string, data: Record<string, unknown>) => Promise<void>;
// posterOf stores changes in the room of a link, as the person who has it open in page.
async function posterOf(page: Page, link: string): Promise<Post> {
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

// plain is a board without its ids, times and authors: what a move has to keep.
function plain(state: BoardState): unknown {
  const title = (id: string): string | undefined => state.cards[id]?.title;
  const cards = Object.values(state.cards).map(({ columnId, assignees, labels, checklist, comments, links, blockedBy, ...c }) => ({
    title: c.title, description: c.description, priority: c.priority, startDate: c.startDate, dueDate: c.dueDate, archived: c.archived,
    column: state.columns.find((col) => col.columnId === columnId)?.title,
    assignees: assignees.map((id) => state.members[id]?.name),
    labels: labels.map((id) => [state.labels[id]?.name, state.labels[id]?.color]),
    checklist: checklist.map((i) => [i.text, i.done]),
    links: links.map((l) => [l.url, l.title]),
    comments: comments.map((x) => (x.text.startsWith("**") ? x.text : `**${state.members[x.by]?.name}** · ${new Date(x.at).toISOString().slice(0, 16).replace("T", " ")} UTC\n\n${x.text}`)),
    blockedBy: blockedBy.map(title),
  }));
  return {
    name: state.name,
    columns: state.columns.map((c) => ({ title: c.title, done: c.done, limit: c.limit, cards: c.cards.map(title) })),
    cards: cards.sort((a, b) => a.title.localeCompare(b.title)),
  };
}

// exported is the board in the JSON file that a press on the button saves.
async function exported(page: Page, button: Locator): Promise<unknown> {
  const [file] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(file.suggestedFilename()).toMatch(/\.json$/);
  return plain((JSON.parse(await readFile(await file.path(), "utf-8")) as { state: BoardState }).state);
}

for (const phone of [false, true]) {
  test(`the whole board moves to a fresh room (${phone ? "phone, with a personal code" : "desktop"})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const ctx = await browser.newContext({ reducedMotion: "reduce", ...(phone ? PHONE : {}) });
    const memberCtx = await browser.newContext({ reducedMotion: "reduce" });
    const freshCtx = await browser.newContext({ reducedMotion: "reduce" });
    try {
      const page = await ctx.newPage();
      const { owner, edit, view, roomName } = await createRoom(page, { roomName: `Move ${mark()}` });
      await waitForStoredChanges(page);
      const member = await memberCtx.newPage();
      const memberName = `Bo ${mark()}`;
      await openAndJoin(member, edit, memberName);
      await waitForStoredChanges(member);
      const oldId = parseLink(owner).roomId;

      // A card with everything, one that waits for it, and one in the archive.
      const [ana, bo] = [await posterOf(page, owner), await posterOf(member, edit)];
      const [anaId, boId] = [(await devices(page))[0]!.memberId, (await devices(member))[0]!.memberId];
      const columnId = (await page.locator("[data-column-id]").first().getAttribute("data-column-id"))!;
      const [full, waits, gone, label, item] = [newId(8), newId(8), newId(8), newId(8), newId(8)];
      const [fullTitle, waitsTitle, goneTitle] = [`Full ${mark()}`, `Waits ${mark()}`, `Gone ${mark()}`];
      await ana("card.created", { cardId: full, columnId, title: fullTitle, after: null });
      await ana("card.created", { cardId: waits, columnId, title: waitsTitle, after: full });
      await ana("card.created", { cardId: gone, columnId, title: goneTitle, after: null });
      await ana("card.updated", { cardId: full, description: `# Why\n\n${mark()}`, priority: "high", startDate: "2026-12-28", dueDate: "2027-01-15" });
      await ana("card.assigned", { cardId: full, memberId: anaId });
      await bo("card.assigned", { cardId: full, memberId: boId });
      await ana("label.created", { labelId: label, name: `Label ${mark()}`, color: "green" });
      await ana("card.labeled", { cardId: full, labelId: label });
      await ana("checklist.added", { cardId: full, itemId: item, text: `First ${mark()}`, after: null });
      await ana("checklist.added", { cardId: full, itemId: newId(8), text: `Second ${mark()}`, after: item });
      await ana("checklist.updated", { cardId: full, itemId: item, done: true });
      await ana("link.added", { cardId: full, linkId: newId(8), url: "https://example.com/plan", title: `Plan ${mark()}` });
      await bo("comment.added", { cardId: full, commentId: newId(8), text: `From Bo ${mark()}` });
      await ana("dependency.added", { cardId: waits, blockedBy: full });
      await ana("column.updated", { columnId, limit: 4 });
      await ana("card.archived", { cardId: gone });
      await expect(card(page, waitsTitle)).toBeVisible();
      await expect(card(page, goneTitle)).toHaveCount(0);
      if (phone) {
        await saveCode(page);
        await page.locator(".device-rooms-open").click();
        await page.waitForSelector("main.board");
      }

      await roomMenu(page, "move");
      const question = dialogOf(page, "Move to a fresh room?");
      await expect(question.getByRole("button", { name: "Cancel" })).toBeFocused();
      if (phone) for (const el of await question.locator("button").all()) expect((await boxOf(el)).height).toBeGreaterThanOrEqual(44);
      const before = await exported(page, question.getByRole("button", { name: "Save an export first" }));
      const requests = collectRequests(page);
      const from = Date.now();
      await question.getByRole("button", { name: "Move to a fresh room" }).click();
      await expect(member.locator(".problem-page h2")).toHaveText(GONE, { timeout: 15_000 });
      await expect(page.locator(".moved-page h2")).toHaveText("Moved to a fresh room", { timeout: 2000 });
      test.info().annotations.push({ type: "time", description: `${Date.now() - from} ms` });
      await expect(member.locator(".problem-page")).toContainText("It was burned by its owner");
      await expect(page.getByRole("button", { name: "Open the new board" })).toBeFocused();

      const links = await page.locator(".share-link").evaluateAll((all) => all.map((el) => (el as HTMLInputElement).value));
      expect(links).toHaveLength(3);
      for (const link of links) await recordSecrets(link);
      const newRoom = parseLink(links[2]!);
      expect(newRoom.roomId).not.toBe(oldId);
      expect(b64u(newRoom.key)).not.toBe(b64u(parseLink(owner).key));
      expect(page.url()).toBe(`${baseUrl()}/r/${newRoom.roomId}`);
      expect((await devices(page)).map((d) => [d.roomId, d.role, d.link, d.name])).toEqual([[newRoom.roomId, "owner", links[2], roomName]]);
      expect((await files()).filter((n) => n.startsWith(oldId))).toEqual([]);
      if (phone) {
        for (const el of await page.locator(".moved-page button").all()) expect((await boxOf(el)).height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      }

      // Every request of the move had only encrypted text in it, and no key.
      const sent = JSON.stringify(requests);
      expect(requests.filter((r) => r.url.endsWith("/events/batch"))).toHaveLength(1);
      expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
      for (const text of [mark(), b64u(newRoom.key), "example.com"]) expect(sent).not.toContain(text);

      await page.getByRole("button", { name: "Open the new board" }).click();
      await expect(page.locator(".board-name")).toHaveText(roomName);
      await expect(card(page, waitsTitle)).toBeVisible();
      await expect(page.locator(".card", { hasText: waitsTitle }).locator(".card-blocked-badge")).toBeVisible();
      await roomMenu(page, "export");
      const after = await exported(page, dialogOf(page, "Export this room").getByRole("button", { name: "Download JSON" }));
      expect(after).toEqual(before);
      await dialogOf(page, "Export this room").getByRole("button", { name: "Close" }).click();
      // The new board works, also after a reload and for a person who joins with the new link.
      await onLayer(page, 0);
      await page.reload();
      await expect(card(page, fullTitle)).toBeVisible();
      const fresh = await freshCtx.newPage();
      await openAndJoin(fresh, links[0]!, `Cleo ${mark()}`);
      await expect(card(fresh, fullTitle)).toBeVisible();
      await fresh.goto(links[1]!);
      await expect(card(fresh, fullTitle)).toBeVisible();

      for (const old of [edit, view, owner]) {
        await fresh.goto("about:blank");
        await fresh.goto(old);
        await expect(fresh.locator(".problem-page h2")).toHaveText(GONE);
      }
      // Back does not lead to the old room.
      await page.goto(`${baseUrl()}/`);
      await expect(page.locator(".device-rooms-open")).toHaveText([roomName]);
    } finally {
      for (const c of [ctx, memberCtx, freshCtx]) await c.close();
    }
  });
}

test("a move that stops can be cancelled: the old board stays as it is, and nothing of the new room is left", async ({ page }) => {
  const { owner } = await createRoom(page, { roomName: `Move ${mark()}` });
  await waitForStoredChanges(page);
  const before = await files();
  // The server refuses the copy.
  await page.route("**/events/batch", (route) =>
    route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: { code: "storage_full", message: "The server's storage is full." } }) }));
  const post = await posterOf(page, owner);
  await post("card.created", { cardId: newId(8), columnId: await page.locator("[data-column-id]").first().getAttribute("data-column-id"), title: `Card ${mark()}`, after: null });
  await expect(card(page, `Card ${mark()}`)).toBeVisible();
  await roomMenu(page, "move");
  await dialogOf(page, "Move to a fresh room?").getByRole("button", { name: "Move to a fresh room" }).click();
  const dialog = dialogOf(page, "Move to a fresh room");
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeFocused();
  await expect(dialog.locator(".dialog-error")).toContainText("full");
  expect(await devices(page)).toHaveLength(2); // the new room is there, and says by its name that it is not finished
  // Back cancels the move and leaves nothing behind.
  await page.goBack();
  await expect(page.locator(".toast")).toContainText("The move was cancelled. The room is as it was.");
  await expect(page.locator(".dialog")).toHaveCount(0);
  await expect(card(page, `Card ${mark()}`)).toBeVisible();
  expect((await devices(page)).map((d) => d.roomId)).toEqual([parseLink(owner).roomId]);
  expect(new Set((await files()).map((n) => n.slice(0, 22)))).toEqual(new Set(before.map((n) => n.slice(0, 22))));
  await waitForStoredChanges(page);
});

// startMove answers the question before the move.
async function startMove(page: Page): Promise<Locator> {
  await roomMenu(page, "move");
  await dialogOf(page, "Move to a fresh room?").getByRole("button", { name: "Move to a fresh room" }).click();
  return dialogOf(page, "Move to a fresh room");
}

test("the old room goes while the copy is not whole: the copy can still be finished from this page", async ({ page }) => {
  const { owner, roomName } = await createRoom(page, { roomName: `Move ${mark()}` });
  await addCard(page, "To do", `Only here ${mark()}`);
  await waitForStoredChanges(page);
  let isFull = true;
  await page.route("**/events/batch", (route) => isFull
    ? route.fulfill({ status: 507, contentType: "application/json", body: JSON.stringify({ error: { code: "storage_full", message: "The server's storage is full." } }) })
    : route.fallback());
  const dialog = await startMove(page);
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  const { roomId, secret } = parseLink(owner);
  expect((await fetch(`${baseUrl()}/api/v1/rooms/${roomId}`, { method: "DELETE", headers: { Authorization: `Bearer ${b64u(secret)}` } })).status).toBe(204);
  await dialog.getByRole("button", { name: "Cancel move" }).click();
  await expect(dialog.locator(".dialog-error").first()).toContainText("Finish the copy, or you lose it.");
  expect(await exported(page, dialog.getByRole("button", { name: "Save an export" }))).toMatchObject({ name: roomName });
  isFull = false;
  await dialog.getByRole("button", { name: "Finish the copy" }).click();
  await expect(page.locator(".moved-page .dialog-warning")).toContainText("Somebody else burned the old room");
  await page.getByRole("button", { name: "Open the new board" }).click();
  await expect(card(page, `Only here ${mark()}`)).toBeVisible();
});

// holdBurn lets run finish while the delete of the old room is on its way, once.
async function holdBurn(page: Page, oldId: string, run: () => Promise<void>): Promise<void> {
  let isHeld = false;
  await page.route(`**/api/v1/rooms/${oldId}?ifLastSeq=*`, async (route) => {
    if (!isHeld) {
      isHeld = true;
      await run();
    }
    await route.fallback();
  });
}

test("Copy again leaves a first copy alone in which somebody works already", async ({ page, context }) => {
  const { owner } = await createRoom(page, { roomName: `Move ${mark()}` });
  await waitForStoredChanges(page);
  const oldId = parseLink(owner).roomId;
  const post = await posterOf(page, owner);
  const columnId = await page.locator("[data-column-id]").first().getAttribute("data-column-id");
  const late = (): Promise<void> => post("card.created", { cardId: newId(8), columnId, title: `Late ${mark()}`, after: null });
  await holdBurn(page, oldId, late);
  const dialog = await startMove(page);
  const again = dialog.getByRole("button", { name: "Copy again" });
  await expect(again).toBeVisible();
  const first = (await devices(page)).find((d) => d.roomId !== oldId)!.roomId;
  const tab = await context.newPage();
  await tab.goto(`${baseUrl()}/r/${first}`);
  await addCard(tab, "To do", `Work ${mark()}`);
  await waitForStoredChanges(tab);

  await again.click();
  await expect(dialog.locator(".dialog-error")).toContainText("somebody may work in it. It stays in Rooms on this device.");
  await again.click();
  await page.getByRole("button", { name: "Open the new board" }).click();
  await expect(card(page, `Late ${mark()}`)).toBeVisible();
  await tab.reload();
  await expect(card(tab, `Work ${mark()}`)).toBeVisible();
  const rooms = (await devices(page)).map((d) => d.roomId);
  expect(rooms).toHaveLength(2);
  expect(rooms).toContain(first);
  expect(rooms).not.toContain(oldId);
});

test("the new room is burned right before the old one: the board is not lost, and a time that changed meanwhile goes along", async ({ page }) => {
  const { owner } = await createRoom(page, { roomName: `Move ${mark()}` });
  await addCard(page, "To do", `Only here ${mark()}`);
  await waitForStoredChanges(page);
  const { roomId } = parseLink(owner);
  const ask = async (link: string, method: string, body?: unknown): Promise<Response> => {
    const to = parseLink(link);
    return fetch(`${baseUrl()}/api/v1/rooms/${to.roomId}`, {
      method, headers: { Authorization: `Bearer ${b64u(to.secret)}`, "Content-Type": "application/json" }, body: body === undefined ? null : JSON.stringify(body),
    });
  };
  await holdBurn(page, roomId, async () => {
    expect((await ask(owner, "PATCH", { inactivityDays: 180 })).status).toBe(200);
    expect((await ask((await devices(page)).find((d) => d.roomId !== roomId)!.link, "DELETE")).status).toBe(204);
  });
  const dialog = await startMove(page);
  await expect(dialog.locator(".dialog-error").first()).toContainText("The old room is gone, and the new one does not have the whole board.");
  await dialog.getByRole("button", { name: "Finish the copy" }).click();
  await expect(page.locator(".moved-page .dialog-warning")).toHaveCount(0);
  const link = await page.locator('[data-role="owner"] .share-link').inputValue();
  await page.getByRole("button", { name: "Open the new board" }).click();
  await expect(card(page, `Only here ${mark()}`)).toBeVisible();
  expect(await (await ask(link, "GET")).json()).toMatchObject({ inactivityDays: 180 });
});

test("the answer to the burn is lost and the new room is burned too: its button does not open a room that is gone, and the board is not lost", async ({ page }) => {
  const { owner } = await createRoom(page, { roomName: `Move ${mark()}` });
  await addCard(page, "To do", `Only here ${mark()}`);
  await waitForStoredChanges(page);
  const { roomId } = parseLink(owner);
  await page.route(`**/api/v1/rooms/${roomId}?ifLastSeq=*`, async (route) => {
    expect((await route.fetch()).status()).toBe(204);
    await route.abort();
  });
  const dialog = await startMove(page);
  const open = dialog.getByRole("button", { name: "Open the new board" });
  await expect(open).toBeVisible();
  const second = parseLink((await devices(page)).find((d) => d.roomId !== roomId)!.link);
  expect((await fetch(`${baseUrl()}/api/v1/rooms/${second.roomId}`, { method: "DELETE", headers: { Authorization: `Bearer ${b64u(second.secret)}` } })).status).toBe(204);
  await open.click();
  await expect(dialog.locator(".dialog-error").first()).toContainText("Finish the copy, or you lose it.");
  await dialog.getByRole("button", { name: "Finish the copy" }).click();
  await page.getByRole("button", { name: "Open the new board" }).click();
  await expect(card(page, `Only here ${mark()}`)).toBeVisible();
});

test("the old room goes while the person leaves the board: the start page offers an export", async ({ page }) => {
  const { owner, roomName } = await createRoom(page, { roomName: `Move ${mark()}` });
  await waitForStoredChanges(page);
  const { roomId, secret } = parseLink(owner);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/events/batch", async (route) => {
    await held;
    await route.abort();
  });
  const dialog = await startMove(page);
  await expect(dialog.getByRole("status")).toContainText("Copying");
  await page.evaluate(() => history.go(-2));
  await expect(page.locator(".device-rooms-open").first()).toBeVisible();
  expect((await fetch(`${baseUrl()}/api/v1/rooms/${roomId}`, { method: "DELETE", headers: { Authorization: `Bearer ${b64u(secret)}` } })).status).toBe(204);
  release();
  await expect(page.locator(".toast-text")).toContainText("Save an export, or you lose it.");
  await page.locator(".toast-action").click();
  expect(await exported(page, dialogOf(page, "Export this room").getByRole("button", { name: "Download JSON" }))).toMatchObject({ name: roomName });
});

test("a text of somebody else that an own change replaced stops the move, and can be copied", async ({ page, browser }) => {
  test.setTimeout(60_000);
  const { edit } = await createRoom(page, { roomName: `Move ${mark()}` });
  const title = `Card ${mark()}`;
  await addCard(page, "To do", title);
  await waitForStoredChanges(page);
  const ctx = await browser.newContext({ reducedMotion: "reduce" });
  try {
    const bo = await ctx.newPage();
    await openAndJoin(bo, edit, `Bo ${mark()}`);
    await waitForStoredChanges(bo);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/events", async (route) => {
      if (route.request().method() === "POST") await held;
      await route.fallback();
    });
    const describe = async (p: Page, text: string): Promise<void> => {
      await card(p, title).click();
      await p.locator(".card-panel-add-desc").click();
      await p.locator(".card-panel-desc-input").fill(text);
      await p.locator(".card-panel-save").click();
      await expect(p.locator(".card-panel-desc-input")).toHaveCount(0);
      await p.keyboard.press("Escape");
      await expect(p.locator(".card-panel")).toHaveCount(0);
    };
    const boText = `A long text that only Bo wrote ${mark()}`;
    await describe(page, `Short ${mark()}`);
    await describe(bo, boText);
    await waitForStoredChanges(bo);
    const dialog = await startMove(page);
    release();
    await expect(dialog.locator(".dialog-error")).toContainText("Your change replaced a text that you had not seen");
    await dialog.getByRole("button", { name: "Cancel move" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".unsaved-text-value")).toHaveValue(boText);
    await expect(bo.locator("main.board")).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test("on a small phone the reason of a failure is in sight, above the new links; Back after the move leads to no dead link", async ({ browser }) => {
  const ctx = await browser.newContext({ reducedMotion: "reduce", viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
  try {
    const page = await ctx.newPage();
    await createRoom(page, { roomName: `Move ${mark()}` });
    await waitForStoredChanges(page);
    await roomMenu(page, "tokens");
    let isDown = true;
    await page.route("**/api/v1/rooms/*?ifLastSeq=*", (route) => (isDown ? route.abort() : route.fallback()));
    const dialog = await startMove(page);
    await expect(dialog.locator(".share-row")).toHaveCount(3);
    await expect(dialog.getByRole("button", { name: "Try again" })).toBeFocused();
    await expect(dialog.locator(".dialog-error")).toBeInViewport({ ratio: 1 });
    isDown = false;
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(".moved-page")).toBeVisible();
    await expect(page.locator('body > .sr-only[aria-live="polite"]')).toContainText("Moved to a fresh room. Send the new join link to everyone.");
    await page.goBack();
    await expect(page.locator(".problem-page")).toContainText("If it was burned or moved, no link opens it any more.");
  } finally {
    await ctx.close();
  }
});
