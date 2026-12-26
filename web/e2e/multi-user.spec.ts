// multi-user.spec.ts (P2-20, FR-SYNC-01/02, FR-LINK-01/04/06, FR-ROOM-04, PRD §5.1 and §5.5):
// three browsers on one board at once — owner A, member B on the join link and viewer C on the view
// link — prove what Phase 2 promises: a change is visible to the others within one second, both
// concurrent edits survive in the same order everywhere, the viewer cannot write even with a direct
// request, presence lists everyone, a filter never reaches the URL, and a member reopens the room
// from "Rooms on this device".
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { parseLink } from "../src/crypto/link";
import type { RoomLinks } from "./helpers";
import {
  addCard,
  card,
  createRoom,
  deliveryMs,
  EVENT_POST,
  mark,
  openAndJoin,
  openViewer,
  roomMenu,
  roomMenuLabels,
  roomMenuYou,
  waitForStoredChanges,
} from "./helpers";

const LIVE_MS = 1000; // PRD §5.5: a change by one member appears for everyone within one second.
const T = 5000; // every other wait is 5 s or less
const CONVERGE_MS = 3000; // FR-SYNC-02: both concurrent edits have landed, in one order everywhere

// inColumn is the tile of a card inside the column with that title.
function inColumn(page: Page, columnTitle: string, cardTitle: string): Locator {
  const col = page.locator("section.column", { has: page.locator(".column-title", { hasText: columnTitle }) }).first();
  return col.locator("button.card-open", { hasText: cardTitle }).first();
}

// moveCard moves a card with the tile's "⋯" menu and the "Move to…" dialog, the keyboard path that
// also works while the board is sorted (P2-16).
async function moveCard(page: Page, title: string, toColumn: string): Promise<void> {
  const tile = card(page, title);
  const id = await tile.getAttribute("data-card-id");
  await page.locator(`button.card-actions[data-focus-key="card-actions:${id}"]`).click();
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const dialog = page.locator(".dialog", { hasText: "Move “" });
  await dialog.locator(".dialog-select").first().selectOption({ label: toColumn });
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
}

test.describe("three browsers on one board (P2-20)", () => {
  let b: Page;
  let c: Page;
  let ctxB: BrowserContext | null = null;
  let ctxC: BrowserContext | null = null;
  let links: RoomLinks;
  let roomId: string;
  let roomName: string;
  let ownerAuth: string;
  let viewAuth: string;

  test.beforeEach(async ({ page, browser }: { page: Page; browser: Browser }) => {
    roomName = `Together ${mark()}`;
    const created = await createRoom(page, { roomName, displayName: `Ana ${mark()}` });
    links = { owner: created.owner, edit: created.edit, view: created.view };
    roomId = parseLink(links.owner).roomId;
    ownerAuth = `Bearer ${b64u(parseLink(links.owner).secret)}`;
    viewAuth = `Bearer ${b64u(parseLink(links.view).secret)}`;
    // Two contexts: separate storage, so B and C are different devices with different links.
    ctxB = await browser.newContext();
    b = await ctxB.newPage();
    await openAndJoin(b, links.edit, `Bo ${mark()}`);
    ctxC = await browser.newContext();
    c = await ctxC.newPage();
    await openViewer(c, links.view);
  });

  test.afterEach(async () => {
    await ctxB?.close();
    await ctxC?.close();
    ctxB = null;
    ctxC = null;
  });

  test("join asks for a name once; the member is in People; a reload skips the prompt", async ({ page }) => {
    // openAndJoin filled #join-name, so the prompt existed (joinRoom fails on a board without one).
    await expect(b.locator(".role-badge")).toHaveText("Can edit");

    const stored = await b.evaluate(() => (JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as Array<{ memberName?: string }>)[0]?.memberName ?? "");
    expect(stored).toBe(`Bo ${mark()}`);

    await waitForStoredChanges(b);
    await b.reload();
    await expect(b.locator("main.board")).toBeVisible({ timeout: T });
    await expect(b.locator("#join-name")).toHaveCount(0);
    expect(await roomMenuYou(b)).toBe(`Bo ${mark()}`);

    // A's People panel lists the member (FR-LINK-06, the stored member list).
    await roomMenu(page, "people");
    await expect(page.locator(".members-panel .member-row", { hasText: `Bo ${mark()}` })).toBeVisible({ timeout: T });
  });

  test("a card created by the owner appears for the member and the viewer within 1 s", async ({ page }) => {
    const title = `Realtime ${mark()}`;
    const [toB, toC] = await deliveryMs(page, EVENT_POST, () => addCard(page, "To do", title), [
      { page: b, selector: "button.card-open", text: title },
      { page: c, selector: "button.card-open", text: title },
    ]);
    expect(toB).toBeLessThan(LIVE_MS);
    expect(toC).toBeLessThan(LIVE_MS);
    await expect(card(b, title)).toBeVisible();
    await expect(card(c, title)).toBeVisible();
    test.info().annotations.push({ type: "A → B/C card", description: `${toB} ms / ${toC} ms` });
  });

  test("a move by the member appears for the owner and the viewer within 1 s", async ({ page }) => {
    const title = `Moved ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: T });
    await expect(card(c, title)).toBeVisible({ timeout: T });

    const [toA, toC] = await deliveryMs(b, EVENT_POST, () => moveCard(b, title, "Doing"), [
      { page, selector: "button.card-open", text: title, column: "Doing" },
      { page: c, selector: "button.card-open", text: title, column: "Doing" },
    ]);
    expect(toA).toBeLessThan(LIVE_MS);
    expect(toC).toBeLessThan(LIVE_MS);
    await expect(inColumn(page, "Doing", title)).toBeVisible();
    await expect(inColumn(c, "Doing", title)).toBeVisible();
    test.info().annotations.push({ type: "B → A/C move", description: `${toA} ms / ${toC} ms` });
  });

  test("a card deleted by someone else takes its open column menu with it (P2-FIX-50)", async ({ page }) => {
    const title = `Short-lived ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: T });
    await card(b, title).click();
    await b.locator("button.card-panel-column").click();
    await expect(b.locator(".menu")).toBeVisible();
    // Another change builds the card again: its button still says that the menu is open.
    await card(page, title).click();
    await page.locator(".checklist-add-input").fill("Step");
    await page.locator(".checklist-add-input").press("Enter");
    await expect(b.locator(".card-panel")).toContainText("Step", { timeout: T });
    await expect(b.locator("button.card-panel-column")).toHaveAttribute("aria-expanded", "true");
    await page.locator(".card-panel-delete").click();
    await page.locator(".dialog-confirm").click();
    await expect(b.locator(".card-panel")).toHaveCount(0, { timeout: T });
    await expect(b.locator(".menu")).toHaveCount(0);
  });

  test("a comment from the member and a checklist item from the owner appear live", async ({ page }) => {
    const title = `Live ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: T });

    // Both panels open on the same card, so each one shows the other's change.
    await card(page, title).click();
    await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
    await card(b, title).click();
    await expect(b.locator(".card-panel")).toBeVisible({ timeout: T });

    const comment = `hello ${mark()}`;
    const [commentMs] = await deliveryMs(
      b,
      EVENT_POST,
      async () => {
        await b.locator(".comment-add-input").fill(comment);
        await b.locator(".comment-add-button").click();
      },
      [{ page, selector: ".comment-text", text: comment }],
    );
    expect(commentMs).toBeLessThan(LIVE_MS);
    await expect(page.locator(".comment-text", { hasText: comment })).toBeVisible();

    const item = `Item ${mark()}`;
    const [itemMs] = await deliveryMs(
      page,
      EVENT_POST,
      async () => {
        await page.locator(".checklist-add-input").fill(item);
        await page.locator(".checklist-add-button").click();
      },
      [{ page: b, selector: ".checklist-item", text: item }],
    );
    expect(itemMs).toBeLessThan(LIVE_MS);
    await expect(b.locator(".checklist-item", { hasText: item })).toBeVisible();
    test.info().annotations.push({ type: "comment / checklist", description: `${commentMs} ms / ${itemMs} ms` });
  });

  test("concurrent renames of one card converge on the same title", async ({ page }) => {
    const title = `Race ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: T });

    const id = await card(page, title).getAttribute("data-card-id");
    expect(id).not.toBeNull();
    const titleOf = async (p: Page): Promise<string> => p.locator(`button.card-open[data-card-id="${id}"]`).innerText();

    // Both editors open the title field of the same card and commit at the same moment (FR-SYNC-02:
    // the server orders the events, both clients apply them in order, last write wins per field).
    const openEditor = async (p: Page): Promise<void> => {
      await card(p, title).click();
      await p.locator(".card-panel-edit-title").click();
      await expect(p.locator(".card-panel-title-input")).toBeVisible({ timeout: T });
    };
    await openEditor(page);
    await openEditor(b);
    const fromA = `From A ${mark()}`;
    const fromB = `From B ${mark()}`;
    await Promise.all([
      (async () => {
        await page.locator(".card-panel-title-input").fill(fromA);
        await page.locator(".card-panel-title-input").press("Enter");
      })(),
      (async () => {
        await b.locator(".card-panel-title-input").fill(fromB);
        await b.locator(".card-panel-title-input").press("Enter");
      })(),
    ]);

    // Both pages reach one title and neither keeps its own (a lost event would leave them apart).
    await expect
      .poll(async () => {
        const [x, y] = [await titleOf(page), await titleOf(b)];
        return x === y && (x === fromA || x === fromB);
      }, { timeout: CONVERGE_MS })
      .toBe(true);
    const finalA = await titleOf(page);
    expect(await titleOf(b)).toBe(finalA);
    expect([fromA, fromB]).toContain(finalA);
    // The viewer got the same final title: one order, applied everywhere.
    await expect(c.locator(`button.card-open[data-card-id="${id}"]`)).toHaveText(finalA, { timeout: T });
  });

  test("the viewer cannot edit, and a write with the view secret is refused", async ({ page }) => {
    const title = `Readonly ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(c, title)).toBeVisible({ timeout: T });

    for (const sel of [".add-card", ".add-column-button", ".card-actions"]) {
      await expect(c.locator(sel)).toHaveCount(0);
    }
    expect(await roomMenuLabels(c)).toEqual(["People", "Labels", "Archived", "Export…"]); // no Rename room
    await card(c, title).click();
    await expect(c.locator(".card-panel")).toBeVisible({ timeout: T });
    await expect(
      c.locator(".card-panel input, .card-panel textarea, .card-panel-edit-title, .card-panel-delete"),
    ).toHaveCount(0);

    // A request written by hand does not get past the role either: the credential, not the UI, is
    // what keeps a view link read-only (FR-LINK-01).
    const status = await c.evaluate(
      async (o: { roomId: string; auth: string }): Promise<number> => {
        const res = await fetch(`/api/v1/rooms/${o.roomId}/events`, {
          method: "POST",
          headers: { Authorization: o.auth, "Content-Type": "application/json" },
          body: JSON.stringify({ id: "AAAAAAAAAAAAAAAAAAAAAA", blob: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }),
        });
        return res.status;
      },
      { roomId, auth: viewAuth },
    );
    expect(status).toBe(403);
    // The same route answers the owner's credential, so the refusal above is the view role and not
    // a broken request. A GET keeps the room free of an event nobody could decrypt.
    const again = await page.evaluate(
      async (o: { roomId: string; auth: string }): Promise<number> => {
        const res = await fetch(`/api/v1/rooms/${o.roomId}/events`, {
          method: "GET",
          headers: { Authorization: o.auth },
        });
        return res.status;
      },
      { roomId, auth: ownerAuth },
    );
    expect(again).toBe(200);
  });

  test("presence lists everyone on the board", async ({ page }) => {
    test.setTimeout(60_000); // the 25 s presence window plus the three-context setup
    // The avatar stack of the header (P2-FIX-39, FR-LINK-06): its name says how many are online
    // and who, the viewer without a name included.
    const stack = page.locator(".people-stack-button");
    await expect(stack).toHaveAttribute("aria-label", /^People: 2 members, 3 online: /, { timeout: 25_000 });
    const label = (await stack.getAttribute("aria-label")) ?? "";
    expect(label).toContain("(you)");
    expect(label).toContain("Bo ");
    expect(label).toContain("Viewer");
    await expect(stack.locator(".avatar.is-online")).toHaveCount(3);

    // Under the pointer and under the keyboard focus the stack names the same three people.
    const names = page.locator(".people-tip .people-tip-name");
    await expect(page.locator(".people-tip")).toBeHidden();
    await stack.hover();
    await expect(page.locator(".people-tip")).toBeVisible({ timeout: T });
    await expect(names.filter({ hasText: "Bo " })).toHaveCount(1, { timeout: T });
    await expect(names.filter({ hasText: "Viewer" })).toHaveCount(1, { timeout: T });
    await expect(names).toHaveCount(3, { timeout: T });
    await page.mouse.move(5, 400);
    await expect(page.locator(".people-tip")).toBeHidden();
    await page.locator(".share-button").focus();
    await page.keyboard.press("Shift+Tab");
    await expect(stack).toBeFocused();
    await expect(page.locator(".people-tip")).toBeVisible({ timeout: T });
    // Escape puts the names away and leaves the focus where it is.
    await page.keyboard.press("Escape");
    await expect(page.locator(".people-tip")).toBeHidden();
    await expect(stack).toBeFocused();

    // A press opens the People panel, which marks who is online: both members, and the viewer
    // in a row of its own.
    await page.keyboard.press("Enter");
    const rows = page.locator(".members-panel .member-row");
    await expect(rows).toHaveCount(3, { timeout: T });
    await expect(rows.locator(".member-online")).toHaveCount(3);
    await expect(rows.locator(".member-online").first()).toHaveText("Online");
    await expect(page.locator(".members-panel .member-row.is-viewer .member-name")).toHaveText("Viewer");
    await expect(page.locator(".members-panel .member-row.is-viewer .member-kind")).toHaveText("View only");
    await page.keyboard.press("Escape");
    await expect(page.locator(".members-panel")).toHaveCount(0);
    await expect(stack).toBeFocused();
  });

  test("a filter never reaches the URL", async ({ page }) => {
    await addCard(page, "To do", `Keep ${mark()}`);
    const hidden = `Hide ${mark()}`;
    await addCard(page, "To do", hidden);
    const before = page.url();

    await page.locator(".filter-search").fill("Keep");
    await expect(card(page, hidden)).toHaveCount(0, { timeout: T });
    await expect(card(page, "Keep")).toHaveCount(1, { timeout: T });

    const after = page.url();
    expect(new URL(after).search).toBe("");
    expect(new URL(after).hash).toBe(new URL(before).hash);
    expect(new URL(after).pathname).toBe(new URL(before).pathname);
  });

  test("the member reopens the room from Rooms on this device", async ({ page }) => {
    const title = `Device ${mark()}`;
    await addCard(page, "To do", title);
    await expect(card(b, title)).toBeVisible({ timeout: T });
    // Nothing of the member's is unsent before it leaves the board (P2-FIX-14): a queued change
    // makes the unload guard ask, and the navigation would hang.
    await waitForStoredChanges(b);

    await b.getByRole("button", { name: "Rooms", exact: true }).click();
    await expect(b.locator(".device-rooms h2")).toHaveText("Rooms on this device", { timeout: T });
    const item = b.locator(".device-rooms-item", { hasText: roomName });
    await expect(item).toBeVisible({ timeout: T });
    await expect(item.locator(".role-badge")).toHaveText("Can edit");
    await item.locator(".device-rooms-open").click();
    await expect(b.locator("main.board")).toBeVisible({ timeout: T });
    await expect(card(b, title)).toBeVisible({ timeout: T });
  });
});
