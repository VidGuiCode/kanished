// live-edit.spec.ts (P2-FIX-04a/04b, FR-SYNC-01/02/03, FR-UI-04, PRD §7): a change by another
// person rebuilds the card panel and the board but never commits, closes or steals the field being
// edited — the text, the focus and the caret stay. Closing the panel after a remote change puts the
// focus back on the card's tile, and a dialog or a menu returns it to its rebuilt button. Only
// Playwright can show this: jsdom fires no blur when a focused node is removed.
import { expect, test } from "@playwright/test";
import type { Browser, Locator, Page } from "@playwright/test";
import { addCard, createRoom, joinRoom, linksOf, mark } from "./helpers";

const T = 5000; // every wait is an expect with a timeout of 5 s or less
const PING_COLUMN = "Doing";

// twoUsers creates a room with one card in "To do" and returns a second browser page that joined
// with the edit link, plus the title of the card.
async function twoUsers(page: Page, browser: Browser) {
  const { owner } = await createRoom(page, { roomName: `Live edit ${mark()}` });
  const { edit } = await linksOf(owner);
  const cardTitle = `Card ${mark()}`;
  await addCard(page, "To do", cardTitle);
  const other = await browser.newContext();
  const page2 = await other.newPage();
  await page2.goto(edit);
  await joinRoom(page2, `Bo ${mark()}`);
  return { page2, cardTitle, done: () => other.close() };
}

// setCaret puts the caret into the focused field. It asks the page for the field in the same step: the board can
// draw itself again at any moment, for example when B's name arrives, and a field found before that is off the page.
async function setCaret(field: Locator, at: number): Promise<void> {
  await expect(field).toBeFocused({ timeout: T });
  await field.page().evaluate((n) => (document.activeElement as HTMLInputElement).setSelectionRange(n, n), at);
}

// ping makes B add a card, so A's open panel rebuilds from a remote change; it waits until A
// shows the new tile.
async function ping(a: Page, b: Page, n: number): Promise<string> {
  const title = `Ping ${mark()} ${n}`;
  await addCard(b, PING_COLUMN, title);
  await expect(a.locator(".card", { hasText: title }).first()).toBeVisible({ timeout: T });
  return title;
}

test.describe("live edits in the card panel (P2-FIX-04a)", () => {
  test.describe.configure({ timeout: 60_000 });

  // watchRebuilds counts the panel rebuilds from then on: every rebuild empties the panel first,
  // which is one mutation batch with removed nodes. The counter goes into the run report.
  async function watchRebuilds(page: Page): Promise<() => Promise<number>> {
    await page.evaluate(() => {
      const panel = document.querySelector(".card-panel");
      const w = window as unknown as { __panelRebuilds: number };
      w.__panelRebuilds = 0;
      if (panel === null) return;
      const obs = new MutationObserver((records) => {
        if (records.some((r) => r.removedNodes.length > 0)) w.__panelRebuilds++;
      });
      obs.observe(panel, { childList: true });
    });
    return () =>
      page.evaluate(() => (window as unknown as { __panelRebuilds: number }).__panelRebuilds);
  }

  test("panel title edit survives a remote change", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      await page.locator(".card", { hasText: cardTitle }).first().click();
      await page.locator(".card-panel-edit-title").click();
      const input = page.locator(".card-panel-title-input");
      await expect(input).toBeVisible({ timeout: T });
      await input.fill("Alpha beta gamma");
      await setCaret(input, 5);
      await expect(input).toBeFocused({ timeout: T });

      const rebuilds = await watchRebuilds(page);
      await ping(page, page2, 1);

      await expect(input).toBeVisible({ timeout: T });
      await expect(input).toBeFocused({ timeout: T });
      await expect(input).toHaveValue("Alpha beta gamma");
      expect(await input.evaluate((el) => (el as HTMLInputElement).selectionStart)).toBe(5);
      // Nothing was saved early: no tile shows the half-typed title in either browser.
      await expect(page.locator(".card", { hasText: "Alpha beta gamma" })).toHaveCount(0);
      await expect(page2.locator(".card", { hasText: "Alpha beta gamma" })).toHaveCount(0);

      // The edit still works: End, " delta", Enter → the other browser shows the new title.
      await input.press("End");
      await input.pressSequentially(" delta");
      await input.press("Enter");
      await expect(page2.locator(".card", { hasText: "Alpha beta gamma delta" }).first()).toBeVisible({ timeout: T });

      const panelRebuilds = await rebuilds();
      test.info().annotations.push({ type: "panel rebuilds while typing", description: String(panelRebuilds) });
      expect(panelRebuilds).toBeGreaterThan(0); // the rebuild still happens; it just costs nothing
    } finally {
      await done();
    }
  });

  test("description edit survives a remote change", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      await page.locator(".card", { hasText: cardTitle }).first().click();
      await page.locator(".card-panel-add-desc").click();
      const ta = page.locator(".card-panel-desc-input");
      await expect(ta).toBeVisible({ timeout: T });
      await ta.fill("first line\nsecond line");
      await setCaret(ta, 3);
      await expect(ta).toBeFocused({ timeout: T });

      await ping(page, page2, 2);

      await expect(ta).toBeVisible({ timeout: T });
      await expect(ta).toBeFocused({ timeout: T });
      await expect(ta).toHaveValue("first line\nsecond line");
      expect(await ta.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)).toBe(3);
    } finally {
      await done();
    }
  });

  test("comment draft survives a remote comment", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      await page.locator(".card", { hasText: cardTitle }).first().click();
      const box = page.locator(".comment-add-input");
      await expect(box).toBeVisible({ timeout: T });
      await box.fill("Draft comment");
      await setCaret(box, 6);
      await expect(box).toBeFocused({ timeout: T });

      // B opens the same card and posts a comment; A's panel rebuilds when it arrives.
      await page2.locator(".card", { hasText: cardTitle }).first().click();
      const posted = `Remote ${mark()}`;
      await page2.locator(".comment-add-input").fill(posted);
      await page2.locator(".comment-add-button").click();
      await expect(page.locator(".comment-text", { hasText: posted })).toBeVisible({ timeout: T });

      await expect(box).toBeFocused({ timeout: T });
      await expect(box).toHaveValue("Draft comment");
      expect(await box.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)).toBe(6);
    } finally {
      await done();
    }
  });

  test("closing the panel returns focus to the tile after a remote change", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      await page.locator(".card", { hasText: cardTitle }).first().click();
      await expect(page.locator(".card-panel")).toBeVisible({ timeout: T });
      await ping(page, page2, 4); // the board rebuilds every tile while the panel is open

      await page.keyboard.press("Escape");
      await expect(page.locator(".card-panel")).toHaveCount(0, { timeout: T });
      await expect(page.locator(".card-open", { hasText: cardTitle }).first()).toBeFocused({ timeout: T });
    } finally {
      await done();
    }
  });
});

// P2-FIX-04b: the same rules on the board. A column rename, the add-card box and the add-column
// box keep their text, focus and caret while someone else changes the board, and a dialog or a
// menu returns the focus to its rebuilt button.
test.describe("live edits on the board (P2-FIX-04b)", () => {
  test.describe.configure({ timeout: 60_000 });

  // column finds the column section by its title.
  function column(page: Page, title: string) {
    return page.locator("section.column", { has: page.locator(".column-title", { hasText: title }) }).first();
  }

  test("column rename survives a remote change", async ({ page, browser }) => {
    const { page2, done } = await twoUsers(page, browser);
    try {
      await column(page, "To do").locator(".column-menu").click();
      await page.locator(".menu [role='menuitem']", { hasText: "Rename" }).first().click();
      const input = page.locator(".column-rename");
      await expect(input).toBeVisible({ timeout: T });
      await expect(input).toBeFocused({ timeout: T }); // the menu asked for the focus
      await input.fill("Backlog X");
      await setCaret(input, 3);

      await ping(page, page2, 1);

      await expect(input).toBeVisible({ timeout: T });
      await expect(input).toBeFocused({ timeout: T });
      await expect(input).toHaveValue("Backlog X");
      expect(await input.evaluate((el) => (el as HTMLInputElement).selectionStart)).toBe(3);
      // Nothing was committed early: B still shows the old name.
      await expect(page2.locator(".column-title", { hasText: "Backlog X" })).toHaveCount(0);
      await expect(page2.locator(".column-title", { hasText: "To do" })).toHaveCount(1);

      await input.press("Enter");
      await expect(page2.locator(".column-title", { hasText: "Backlog X" })).toBeVisible({ timeout: T });
    } finally {
      await done();
    }
  });

  test("add-card box survives a remote change", async ({ page, browser }) => {
    const { page2, done } = await twoUsers(page, browser);
    try {
      const doneColumn = column(page, "Done");
      await doneColumn.locator(".add-card").click();
      const box = doneColumn.locator(".add-card-input"); // the "To do" form may still be open
      await expect(box).toBeVisible({ timeout: T });
      await box.fill("New one");
      await setCaret(box, 2);
      await expect(box).toBeFocused({ timeout: T });

      await ping(page, page2, 2);

      await expect(box).toBeVisible({ timeout: T });
      await expect(box).toBeFocused({ timeout: T });
      await expect(box).toHaveValue("New one");
      expect(await box.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)).toBe(2);
      // Nothing was sent: no browser shows the half-typed card.
      await expect(page.locator(".card", { hasText: "New one" })).toHaveCount(0);
      await expect(page2.locator(".card", { hasText: "New one" })).toHaveCount(0);
    } finally {
      await done();
    }
  });

  test("dialog returns focus to its rebuilt button after a remote change", async ({ page, browser }) => {
    const { page2, done } = await twoUsers(page, browser);
    try {
      // A column with a card asks before it is deleted (an empty one deletes at once).
      await addCard(page, "Doing", `Doomed ${mark()}`);
      await column(page, "Doing").locator(".column-menu").click();
      await page.locator(".menu [role='menuitem']", { hasText: "Delete" }).first().click();
      const dialog = page.locator(".dialog-backdrop");
      await expect(dialog).toBeVisible({ timeout: T });

      await ping(page, page2, 3); // the board rebuilds behind the dialog

      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0, { timeout: T });
      await expect(column(page, "Doing").locator(".column-menu")).toBeFocused({ timeout: T });
    } finally {
      await done();
    }
  });
});

// The room keeps the last text it gets, so an editor must not send an old one back, and must ask
// before it replaces a text that changed meanwhile.
test.describe("a text that someone else changes while it is open in an editor", () => {
  test.describe.configure({ timeout: 60_000 });

  // eventPosts lists the changes page sends from now on.
  function eventPosts(page: Page): string[] {
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/events")) posts.push(r.url());
    });
    return posts;
  }

  test("leaving an untouched title or column name keeps the other person's new one", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      const posts = eventPosts(page);
      await page.locator(".card", { hasText: cardTitle }).first().click();
      await page.locator(".card-panel-edit-title").click();
      const input = page.locator(".card-panel-title-input");
      await expect(input).toBeFocused({ timeout: T });
      const newTitle = `Renamed ${mark()}`;
      await page2.locator(".card", { hasText: cardTitle }).first().click();
      await page2.locator(".card-panel-edit-title").click();
      await page2.locator(".card-panel-title-input").fill(newTitle);
      await page2.locator(".card-panel-title-input").press("Enter");
      await expect(input).toHaveValue(newTitle, { timeout: T });
      await input.press("Tab");
      await expect(page.locator(".card-panel-title")).toHaveText(newTitle, { timeout: T });
      await page.locator(".card-panel-close").click();
      await page2.locator(".card-panel-close").click();

      await page.locator(".column-title", { hasText: "Doing" }).click();
      const rename = page.locator(".column-rename");
      await expect(rename).toBeFocused({ timeout: T });
      await page2.locator(".column-title", { hasText: "Doing" }).click();
      await page2.locator(".column-rename").fill("Under way");
      await page2.locator(".column-rename").press("Enter");
      await expect(rename).toHaveValue("Under way", { timeout: T });
      await rename.press("Tab");
      await expect(page.locator(".column-title", { hasText: "Under way" })).toBeVisible({ timeout: T });

      // A change of the first browser arrives after everything it sent before.
      const last = `Last ${mark()}`;
      await addCard(page, "Under way", last);
      await expect(page2.locator(".card", { hasText: last }).first()).toBeVisible({ timeout: T });
      expect(posts).toHaveLength(1); // the last card
      await expect(page2.locator(".column-title", { hasText: "Under way" })).toBeVisible({ timeout: T });
      await expect(page2.locator(".card", { hasText: newTitle }).first()).toBeVisible({ timeout: T });
    } finally {
      await done();
    }
  });

  test("a description that changed meanwhile is shown, and Save asks before it replaces it", async ({ page, browser }) => {
    const { page2, cardTitle, done } = await twoUsers(page, browser);
    try {
      const describeAs = async (p: Page, text: string) => {
        await p.locator(".card", { hasText: cardTitle }).first().click();
        await p.locator(".card-panel-add-desc, .card-panel-edit-desc").first().click();
        await p.locator(".card-panel-desc-input").fill(text);
      };
      await describeAs(page, "Mine");
      const posts = eventPosts(page);
      await describeAs(page2, "Theirs");
      await page2.locator(".card-panel-save").click();

      const note = page.locator(".changed-note");
      await expect(note).toContainText("Theirs", { timeout: T });
      await expect(page.locator(".card-panel-desc-input")).toHaveValue("Mine");
      await page.locator(".card-panel-save").click();
      await page.locator(".dialog-cancel").click();
      await expect(page.locator(".card-panel-desc-input")).toHaveValue("Mine");
      expect(posts).toHaveLength(0);
      await expect(page2.locator(".card-panel .md")).toHaveText("Theirs", { timeout: T });

      await page.locator(".card-panel-save").click();
      await page.locator(".dialog-confirm").click();
      await expect(page2.locator(".card-panel .md")).toHaveText("Mine", { timeout: T });
    } finally {
      await done();
    }
  });
});
