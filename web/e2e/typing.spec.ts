// typing.spec.ts: what only a real browser shows about typing. A date field sends a "change" after
// the first digit of the year, and an input method (Japanese, Chinese, Korean) keeps its half-done
// text in the element, so neither may meet a rebuild or an Enter handler too early.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addCard, back, createRoom, joinRoom, linksOf, mark, typeDate, waitForStoredChanges } from "./helpers";

// eventPosts counts the events this page posts from then on.
function eventPosts(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/events")) n++;
  });
  return () => n;
}

test.describe("a date typed on the keyboard", () => {
  test("a new date and a changed one are saved as typed, with one event each", async ({ page }) => {
    await createRoom(page);
    const title = `Dated ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).click();
    await waitForStoredChanges(page);
    const posts = eventPosts(page);
    const due = page.locator("#card-due-date");

    // The first part of the field is the month (en-US).
    await due.focus();
    await typeDate(page, "12", "25", "2026");
    expect(posts()).toBe(0);
    await expect(due).toHaveValue("2026-12-25");
    await page.locator("#card-priority").focus();
    await waitForStoredChanges(page);
    await expect(due).toHaveValue("2026-12-25");
    expect(posts()).toBe(1);

    await due.focus();
    await typeDate(page, "11", "30");
    await page.keyboard.press("Enter");
    await waitForStoredChanges(page);
    await expect(due).toHaveValue("2026-11-30");
    expect(posts()).toBe(2);

    // A click on another button leaves the field: it saves the date and still does its own work.
    await due.focus();
    await typeDate(page, "12", "01");
    await page.locator(".card-panel-add-desc").click();
    await expect(page.locator(".card-panel-desc-input")).toBeVisible();
    await waitForStoredChanges(page);
    await expect(due).toHaveValue("2026-12-01");
    expect(posts()).toBe(3);

    // Half a date is no wish to clear the saved one.
    await due.focus();
    await page.keyboard.press("Backspace");
    await page.locator("#card-priority").focus();
    await expect(due).toHaveValue("2026-12-01");
    await expect(page.locator(".date-field", { has: due }).locator(".field-error")).toHaveText("Enter the whole date.");
    expect(posts()).toBe(3);
  });

  test("Tab out of the field saves the date; a press on Clear drops it", async ({ page }) => {
    await createRoom(page);
    const title = `Dated ${mark()}`;
    await addCard(page, "To do", title);
    await page.locator(".card", { hasText: title }).click();
    await waitForStoredChanges(page);
    const posts = eventPosts(page);
    const due = page.locator("#card-due-date");
    const clear = page.getByRole("button", { name: "Clear due date" });
    // Tab passes the parts of the date and the calendar button first; Clear is the next control.
    const inField = () => page.evaluate(() => document.activeElement?.id === "card-due-date");
    const tabOut = async (): Promise<void> => {
      for (let i = 0; i < 6 && (await inField()); i++) await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
    };

    await due.focus();
    await typeDate(page, "12", "25", "2026");
    await tabOut();
    await waitForStoredChanges(page);
    await expect.poll(posts).toBe(1);
    await expect(clear).toBeFocused(); // the rebuild after the save keeps the place

    // A saved date changed with the arrow keys.
    await due.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await expect(due).toHaveValue("2026-12-24");
    await tabOut();
    await expect.poll(posts).toBe(2);
    await waitForStoredChanges(page);

    // A press on Clear that ends elsewhere drops nothing: leaving the field still saves.
    await due.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await clear.hover();
    await page.mouse.down();
    await page.locator("#card-priority").hover();
    await page.mouse.up();
    await expect(due).toHaveValue("2026-12-23");
    await page.locator("#card-priority").focus();
    await expect.poll(posts).toBe(3);
    await waitForStoredChanges(page);

    // A click on Clear sends the cleared date and not the typed one before it.
    await due.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await clear.click();
    await expect(due).toHaveValue("");
    await expect(due).toBeFocused();
    await waitForStoredChanges(page);
    await expect.poll(posts).toBe(4);

    await page.reload();
    if (!(await due.isVisible())) await page.locator(".card", { hasText: title }).click();
    await expect(due).toHaveValue("");
  });

  test("a change by someone else does not disturb a date that is being typed", async ({ page, browser }) => {
    const { edit } = await linksOf((await createRoom(page)).owner);
    const title = `Dated ${mark()}`;
    await addCard(page, "To do", title);
    const ctx = await browser.newContext();
    const other = await ctx.newPage();
    await other.goto(edit);
    await joinRoom(other, `Bo ${mark()}`);

    await page.locator(".card", { hasText: title }).click();
    const due = page.locator("#card-due-date");
    await due.focus();
    await typeDate(page, "12", "25");
    const ping = `Ping ${mark()}`;
    await addCard(other, "Doing", ping);
    await expect(page.locator(".card", { hasText: ping })).toBeAttached();
    await typeDate(page, "2026");
    await page.keyboard.press("Enter");
    await waitForStoredChanges(page);
    await expect(due).toHaveValue("2026-12-25");
    await ctx.close();
  });

  test("a date someone else saved meanwhile stays: an unchanged field sends nothing, a typed date asks (P2-FIX-52)", async ({ page, browser }) => {
    const { edit } = await linksOf((await createRoom(page)).owner);
    const title = `Dated ${mark()}`;
    await addCard(page, "To do", title);
    const ctx = await browser.newContext();
    const other = await ctx.newPage();
    await other.goto(edit);
    await joinRoom(other, `Bo ${mark()}`);
    await other.locator(".card", { hasText: title }).click();
    const theirs = async (date: string, shown: string): Promise<void> => {
      await other.locator("#card-due-date").fill(date);
      await waitForStoredChanges(other);
      await expect(page.locator(".card", { hasText: title })).toContainText(shown);
    };

    await page.locator(".card", { hasText: title }).click();
    await waitForStoredChanges(page);
    const posts = eventPosts(page);
    const due = page.locator("#card-due-date");
    await due.focus();
    await page.keyboard.press("Delete");
    await theirs("2028-12-31", "31 Dec 2028");
    await page.locator(".comment-add-input").click();
    await expect(due).toHaveValue("2028-12-31");
    await expect(page.locator(".comment-add-input")).toBeFocused();
    expect(posts()).toBe(0);

    // A typed date: the question comes once the focus has reached the next control, and gives it back.
    await due.focus();
    await typeDate(page, "01", "02", "2029");
    await theirs("2028-11-30", "30 Nov 2028");
    await page.locator(".comment-add-input").focus();
    const question = page.locator(".dialog", { hasText: "Replace the changed due date?" });
    await expect(question).toContainText("to 30 Nov 2028. Your date (2 Jan 2029) would replace it for everyone.");
    await question.getByRole("button", { name: "Keep the new date" }).click();
    await expect(due).toHaveValue("2028-11-30");
    await expect(page.locator(".comment-add-input")).toBeFocused();
    expect(posts()).toBe(0);

    // The question over a menu has the keys: Escape answers it and leaves the menu (P2-FIX-50).
    await due.focus();
    await typeDate(page, "01", "02", "2029");
    await theirs("2028-11-29", "29 Nov 2028");
    // A press takes a moment, and the question waits for its end: it must not lie over the button by then.
    await page.locator("button.card-panel-column").click({ delay: 150 });
    await expect(question).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(page.locator(".menu .menu-item").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("button.card-panel-column")).toBeFocused();
    await expect(due).toHaveValue("2028-11-29");
    expect(posts()).toBe(0);

    await due.focus();
    await typeDate(page, "01", "02", "2029");
    await theirs("2028-10-29", "29 Oct 2028");
    await page.keyboard.press("Enter");
    await question.getByRole("button", { name: "Replace" }).click();
    await waitForStoredChanges(page);
    await expect(due).toHaveValue("2029-01-02");
    await expect(other.locator("#card-due-date")).toHaveValue("2029-01-02");
    expect(posts()).toBe(1);
    await ctx.close();
  });
});

// A conversion of an input method. In Chromium it is driven over the DevTools protocol: the browser sends its own
// trusted composition events. The others have no such way, so the page gets the events that they send.
interface Conversion {
  compose(...steps: string[]): Promise<void>;
  key(key: "Enter" | "Escape"): Promise<void>; // one that belongs to the conversion
  commit(text: string): Promise<void>;
}
async function conversion(page: Page, browserName: string): Promise<Conversion> {
  if (browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    return {
      compose: async (...steps) => {
        for (const text of steps) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      },
      key: async (key) => {
        for (const type of ["rawKeyDown", "keyUp"] as const) {
          await cdp.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: type === "keyUp" ? (key === "Enter" ? 13 : 27) : 229 });
        }
      },
      commit: async (text) => void (await cdp.send("Input.insertText", { text })),
    };
  }
  const send = (steps: string[], end: boolean): Promise<void> =>
    page.evaluate(
      ([list, over]) => {
        const field = document.activeElement as HTMLInputElement;
        const fire = (type: string, data: string): boolean => field.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
        if (!over) fire("compositionstart", "");
        for (const text of list) {
          fire("compositionupdate", text);
          field.value = text;
          field.dispatchEvent(new InputEvent("input", { data: text, inputType: "insertCompositionText", isComposing: true, bubbles: true }));
        }
        if (over) fire("compositionend", field.value);
      },
      [steps, end] as const,
    );
  // Safari ends the conversion before its Enter: the key code alone says then that the key is not the page's.
  const composing = browserName !== "webkit";
  return {
    compose: (...steps) => send(steps, false),
    key: (key) =>
      page.evaluate(([k, isComposing]) => {
        const ev = new KeyboardEvent("keydown", { key: k, isComposing, keyCode: 229, bubbles: true, cancelable: true });
        document.activeElement?.dispatchEvent(ev);
      }, [key, composing] as const),
    commit: (text) => send([text], true),
  };
}

for (const way of ["Back", "its deletion by somebody else"]) {
  test(`a date that was being typed in a card closed by ${way} does not show in the next card`, async ({ page, browser }) => {
    const { edit } = await linksOf((await createRoom(page)).owner);
    await addCard(page, "To do", "First");
    await addCard(page, "To do", "Second");
    await page.locator(".card", { hasText: "First" }).click();
    const start = page.locator("#card-start-date");
    await page.locator("#card-due-date").fill("2026-12-10");
    await waitForStoredChanges(page);
    await start.focus();
    await typeDate(page, "12", "24", "2026");
    if (way === "Back") await back(page, 1);
    else {
      const ctx = await browser.newContext();
      const other = await ctx.newPage();
      await other.goto(edit);
      await joinRoom(other, "Ben");
      await other.locator(".card", { hasText: "First" }).click();
      await other.locator(".card-panel-delete").click();
      await other.locator(".dialog-confirm").click();
      await expect(page.locator(".card", { hasText: "First" })).toHaveCount(0);
      await ctx.close();
    }
    await expect(page.locator(".card-panel")).toHaveCount(0);
    await page.locator(".card", { hasText: "Second" }).click();
    await expect(page.locator(".card-panel-title")).toHaveText("Second");
    await expect(start).toHaveValue("");
    await expect(page.locator(".card-panel .field-error").filter({ hasText: /./ })).toHaveCount(0);
  });
}

test.describe("an input method", () => {
  test("Enter and Escape of a conversion stay with it; a change by someone else does not break it", async ({ page, browser, browserName }) => {
    const { edit } = await linksOf((await createRoom(page)).owner);
    const ime = await conversion(page, browserName);
    const todo = page.locator("section.column", { has: page.locator(".column-title", { hasText: "To do" }) });
    await todo.locator(".add-card").click();
    const field = todo.locator(".add-card-input");
    await field.focus();
    await ime.compose("か", "かい", "かいぎ");
    await ime.key("Enter");
    await expect(todo.locator(".card")).toHaveCount(0);
    await ime.key("Escape");
    await expect(field).toHaveValue("かいぎ");

    // Someone joins during the conversion. The header is outside the held board and shows it.
    const ctx = await browser.newContext();
    const other = await ctx.newPage();
    await other.goto(edit);
    await joinRoom(other, `Bo ${mark()}`);
    await expect(page.locator(".people-stack-button")).toHaveAccessibleName(/^People: 2 members/);
    await ime.commit("会議");
    await expect(field).toHaveValue("会議");
    await page.keyboard.press("Enter");
    await expect(todo.locator(".card-title")).toHaveText("会議");
    await ctx.close();
  });

  test("Find a card takes a conversion", async ({ page, browserName }) => {
    await createRoom(page);
    const title = `Blocked ${mark()}`;
    await addCard(page, "To do", title);
    await addCard(page, "To do", "東京");
    await page.locator(".card", { hasText: title }).click();
    await page.locator(".dep-add").click();
    const ime = await conversion(page, browserName);
    const field = page.locator(".dep-filter");
    await expect(field).toBeFocused();
    await ime.compose("t", "と", "とう", "とうk", "とうきょう");
    await ime.commit("東京");
    await expect(field).toHaveValue("東京");
    await expect(page.locator(".dep-option .dep-title")).toHaveText(["東京"]);
  });
});

test("Find a card: the option the arrow keys choose is scrolled into view, and stays there when the board changes (P2-FIX-52)", async ({ page, browser }) => {
  const { edit } = await linksOf((await createRoom(page)).owner);
  const title = `Blocked ${mark()}`;
  await addCard(page, "To do", title);
  for (let i = 1; i <= 14; i++) await addCard(page, "Doing", `Option ${i}`);
  await page.locator(".card", { hasText: title }).click();
  await page.locator(".dep-add").click();
  await page.locator(".dep-filter").press("ArrowUp"); // from none to the last one
  const active = page.locator('.dep-option[aria-selected="true"]');
  await expect(active.locator(".dep-title")).toHaveText("Option 14");
  const inList = (): Promise<boolean> =>
    active.evaluate((el) => {
      const list = el.parentElement!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
    });
  expect(await page.locator(".dep-options").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect.poll(inList).toBe(true);

  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await other.goto(edit);
  await joinRoom(other, `Bo ${mark()}`);
  const ping = `Ping ${mark()}`;
  await addCard(other, "Done", ping);
  await expect(page.locator(".dep-option", { hasText: ping })).toBeAttached();
  await expect(active.locator(".dep-title")).toHaveText("Option 14");
  await expect.poll(inList).toBe(true);
  await ctx.close();

  // Another text starts at its first match, not where the old choice was.
  await page.locator(".dep-filter").pressSequentially("o");
  await expect(page.locator(".dep-option").first()).toContainText("Option 1");
  expect(await page.locator(".dep-options").evaluate((el) => el.scrollTop)).toBe(0);
});
