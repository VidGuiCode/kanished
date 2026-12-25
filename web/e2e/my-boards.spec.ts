// my-boards.spec.ts (P3-21): the personal code against the real server. Two browser contexts are two devices of one
// person, or two persons. The code and what is made from it are recorded, so the teardown looks for them in the
// data folder and the log.
//
// The whole suite is one address for the server, which takes a limited number of new lists a day: this file makes
// four, and a new test uses one that is there already where it can.
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContextOptions, Locator, Page } from "@playwright/test";
import { b64u } from "../src/crypto/b64u";
import { codeListKey, formatCode, newCode, parseCode } from "../src/crypto/code";
import { addCard, baseUrl, collectRequests, createRoom, mark, onLayer, recordCode, roomMenuYou, waitForStoredChanges } from "./helpers";

const T = 10_000;
const PHONE: BrowserContextOptions = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const SAVE = "Save one code for all your boards";

async function device(browser: Browser, o: BrowserContextOptions = {}): Promise<Page> {
  return (await browser.newContext({ reducedMotion: "reduce", ...o })).newPage();
}

const button = (page: Page, name: string): Locator => page.getByRole("button", { name, exact: true });
const boards = (page: Page): Locator => page.locator(".device-rooms-open");
const linkOf = (code: string): string => `${baseUrl()}/my-boards#c=${code.replaceAll("-", "")}`;
const start = (page: Page) => page.goto(`${baseUrl()}/`);
const storedCode = (page: Page): Promise<string | null> => page.evaluate(() => localStorage.getItem("kanished.code.v1"));

async function newBoard(page: Page, name: string): Promise<string> {
  const roomName = `${name} ${mark()}`;
  await createRoom(page, { roomName, displayName: `Jörg ${mark()}` });
  await waitForStoredChanges(page);
  return roomName;
}

// shownCode reads and records the code of the open dialog.
async function shownCode(page: Page): Promise<string> {
  await expect(page.locator(".code-box")).toBeVisible({ timeout: T });
  const code = (await page.locator(".code-box").textContent()) ?? "";
  expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
  await recordCode(code);
  return code;
}

// saveCode saves one code for the boards of this browser, by writing it down.
async function saveCode(page: Page): Promise<string> {
  await start(page);
  await button(page, SAVE).click();
  const code = await shownCode(page);
  await button(page, "I wrote it down").click();
  await button(page, "Done").click();
  await expect(page.locator(".dialog")).toHaveCount(0);
  await expect(page.locator(".device-rooms h2")).toHaveText("My boards");
  return code;
}

// typeCode enters a code on the page that asks for one, the way a person copies it from paper.
async function typeCode(page: Page, code: string): Promise<void> {
  await page.getByLabel("Personal code").fill(code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o"));
  await button(page, "Show my boards").click();
}

// eventually loads the start page again until the list of boards is the expected one: a sync of the other device
// can still be on its way.
async function eventually(page: Page, names: string[]): Promise<void> {
  await expect(async () => {
    await start(page);
    await expect(boards(page)).toHaveCount(names.length, { timeout: 1500 });
    expect((await boards(page).allTextContents()).sort()).toEqual([...names].sort());
  }).toPass({ timeout: 20_000 });
}

const fits = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
};

test.describe("the personal code (P3-21)", () => {
  test("from the laptop to the phone and back, without the code in any request", async ({ browser }) => {
    test.setTimeout(90_000);
    const laptop = await device(browser);
    const phone = await device(browser, { ...PHONE, colorScheme: "dark" });
    const requests = [laptop, phone].map((p) => collectRequests(p));
    const names = [await newBoard(laptop, "Küche"), await newBoard(laptop, "Größe")];
    await expect(laptop.locator(".key-chip")).toBeVisible();
    const code = await saveCode(laptop);
    // One saved code takes the place of the key of every board.
    await boards(laptop).first().click();
    await expect(laptop.locator("main.board")).toBeVisible();
    await expect(laptop.locator(".key-chip")).toBeHidden();

    // The phone has the page open already: the browser only changes the part after #.
    await phone.goto(`${baseUrl()}/my-boards`);
    await expect(phone.getByLabel("Personal code")).toBeVisible();
    await phone.goto(linkOf(code));
    await expect(phone.locator(".my-boards h2")).toHaveText("This code opens 2 boards.", { timeout: T });
    expect(phone.url()).toBe(`${baseUrl()}/my-boards`);
    await expect(phone.locator(".dialog-warning")).toHaveText("Did someone else send you this link? Then do not choose “This is my code”: they could open every board you add to it.");
    expect((await phone.locator(".code-names li").allTextContents()).sort()).toEqual([...names].sort());
    expect(await storedCode(phone)).toBeNull(); // nothing before the answer
    await fits(phone);
    await button(phone, "This is my code").click();
    await expect(phone.locator(".toast")).toHaveText("2 boards from the code are in this browser now.", { timeout: T });
    await expect(phone.locator(".device-rooms h2")).toHaveText("My boards");
    await fits(phone);

    // Every board opens without a question, with the same person.
    for (const name of names) {
      await onLayer(phone, 0);
      await start(phone);
      await boards(phone).filter({ hasText: name }).click();
      await expect(phone.locator(".board-name")).toHaveText(name, { timeout: T });
      expect(await roomMenuYou(phone)).toBe(`Jörg ${mark()}`);
    }

    // A board of the phone comes to the laptop, and a removed one goes from both.
    await onLayer(phone, 0);
    names.push(await newBoard(phone, "Bäder"));
    await eventually(laptop, names);
    await laptop.getByRole("button", { name: `Remove ${names[0] ?? ""} from my boards` }).click();
    await expect(laptop.locator(".dialog h2")).toHaveText("Remove from all your devices?");
    await laptop.locator(".dialog-confirm").click();
    await expect(boards(laptop)).toHaveCount(2);
    await eventually(phone, names.slice(1));

    const secret = await parseCode(code);
    const hidden = [code, code.replaceAll("-", ""), b64u(secret), b64u(await codeListKey(secret))];
    const sent = JSON.stringify(requests);
    expect(sent).toContain("/api/v1/my-boards");
    for (const text of hidden) expect(sent).not.toContain(text);
    for (const p of [laptop, phone]) await p.context().close();
  });

  test("an emptied browser gets everything back, and a new code ends the old one everywhere", async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await device(browser);
    const other = await device(browser);
    const name = await newBoard(page, "Übung");
    await addCard(page, "To do", `Prüfung ${mark()}`);
    await waitForStoredChanges(page);
    const bookmark = page.url();
    const code = await saveCode(page);

    await page.evaluate(() => localStorage.clear());
    await onLayer(page, 0);
    await page.goto(bookmark);
    await expect(page.locator(".problem-page h2")).toHaveText("This link has no key");
    await button(page, "Enter my code").click();
    await typeCode(page, `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`);
    await expect(page.locator(".field-error")).toHaveText("At least one character is wrong. Compare it with the code you saved.");
    await typeCode(page, code);
    await expect(page.locator(".my-boards h2")).toHaveText("This code opens 1 board.", { timeout: T });
    await expect(page.locator(".dialog-warning")).toHaveCount(0); // nobody sent it
    await button(page, "This is my code").click();
    await expect(boards(page)).toHaveText([name], { timeout: T });
    await page.goto(bookmark);
    await expect(page.locator(".card", { hasText: `Prüfung ${mark()}` })).toBeVisible({ timeout: T });
    await expect(page.locator(".key-chip")).toBeHidden();

    await other.goto(linkOf(code));
    await button(other, "This is my code").click();
    await expect(boards(other)).toHaveText([name], { timeout: T });

    await page.goto(`${baseUrl()}/my-boards`);
    await button(page, "Make a new code").click();
    const next = await shownCode(page);
    expect(next).not.toBe(code);
    await expect(button(page, "Show QR code")).toHaveCount(0); // it does not work yet
    await button(page, "I wrote it down").click();
    // The connection is lost for a moment: the code is confirmed by itself then, and the open dialog follows.
    await page.context().setOffline(true);
    await button(page, "Use the new code").click();
    await expect(page.locator(".dialog .state-error-inline, .dialog .field-error")).toContainText("Keep both codes", { timeout: T });
    await page.context().setOffline(false);
    await expect(page.locator(".toast")).toHaveText("The new code works now. Your other devices need it.", { timeout: T });
    await expect(page.locator(".dialog")).toHaveCount(0);

    // The other device keeps its boards, says what happened, and reminds of the owner key again.
    await start(other);
    await expect(other.locator(".code-notice")).toContainText("Your list is not on this server any more.", { timeout: T });
    await expect(boards(other)).toHaveText([name]);
    await boards(other).click();
    await expect(other.locator(".key-chip")).toBeVisible({ timeout: T });
    await start(other);
    await button(other, "Enter my new code").click();
    await typeCode(other, code);
    await expect(other.locator(".field-error")).toContainText("No saved list matches this code.", { timeout: T });
    await typeCode(other, next);
    await button(other, "This is my code").click();
    await expect(other.locator(".device-rooms h2")).toHaveText("My boards", { timeout: T });
    for (const p of [page, other]) await p.context().close();
  });

  test("the link of a stranger: Cancel changes nothing, and a board that stays here reaches nobody", async ({ browser }) => {
    test.setTimeout(90_000);
    const stranger = await device(browser);
    const me = await device(browser, PHONE);
    const theirs = await newBoard(stranger, "Fremd");
    const code = await saveCode(stranger);
    const mine = await newBoard(me, "Geheim für mich");
    const rooms = (): Promise<string | null> => me.evaluate(() => localStorage.getItem("kanished.rooms.v1"));

    const before = await rooms();
    await me.goto(linkOf(code));
    await button(me, "Cancel").click();
    await expect(boards(me)).toHaveText([mine]);
    expect([await rooms(), await storedCode(me)]).toEqual([before, null]);

    await me.goto(linkOf(code));
    await button(me, "This is my code").click();
    await expect(me.locator(".my-boards h2")).toHaveText("1 board here is not in your list.", { timeout: T });
    await expect(me.locator(".dialog-warning")).toHaveCount(0); // the first question said it
    await expect(me.locator(".code-names li")).toHaveText([mine]);
    await fits(me);
    await button(me, "Do not add it").click();
    await expect(boards(me)).toHaveCount(2);
    const row = me.locator(".device-rooms-item", { hasText: mine });
    await expect(row).toContainText("Not in your list");
    await expect(row.getByRole("button", { name: `Remove ${mine} from this device` })).toBeVisible();
    await me.reload();
    await expect(row).toContainText("Not in your list");
    // Its key is kept by no code: the board still reminds.
    await boards(me).filter({ hasText: mine }).click();
    await expect(me.getByRole("button", { name: "Menu. Owner key not saved." })).toBeVisible({ timeout: T });
    await waitForStoredChanges(me);
    await start(me); // a sync runs with every page

    await stranger.reload();
    await stranger.goto(`${baseUrl()}/my-boards`);
    await expect(stranger.locator(".code-lead")).toHaveText("It opens your list of 1 board in any browser.");
    await start(stranger);
    await expect(boards(stranger)).toHaveText([theirs]);
    for (const p of [stranger, me]) await p.context().close();
  });

  test("with the keyboard alone at 360 px, light and dark", async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await device(browser, { viewport: { width: 360, height: 740 }, colorScheme: "light" });
    await newBoard(page, "Ein sehr langer Name für die Überprüfung der Größe");
    await start(page);
    const focused = (): Promise<string> => page.evaluate(() => (document.activeElement as HTMLElement | null)?.textContent ?? "");
    // press goes to a control with Tab and presses it, checking the width of the page first.
    const press = async (name: string): Promise<void> => {
      await expect(button(page, name).first()).toBeVisible({ timeout: T });
      await fits(page);
      for (let i = 0; i < 40 && (await focused()) !== name; i++) await page.keyboard.press("Tab");
      expect(await focused()).toBe(name);
      await page.keyboard.press("Enter");
    };
    const h2 = page.locator(".my-boards h2");

    await press(SAVE);
    const code = await shownCode(page);
    // On a phone on its side the start page says in words that the code is not saved, and only a board shows the dot
    // alone (P3-FIX-13).
    const turned = await device(browser, { ...PHONE, viewport: { width: 844, height: 390 }, storageState: await page.context().storageState() });
    await start(turned);
    const news = turned.locator(".device-rooms-head .key-chip-open");
    await expect(news).toHaveText("Not saved", { timeout: T });
    expect(await news.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await turned.context().close();
    await Promise.all([page.waitForEvent("download").then((d) => expect(d.suggestedFilename()).toMatch(/^kanished-code-\d{4}-\d\d-\d\d\.txt$/)), press("Download file")]);
    await press("Done");
    await expect(button(page, "Your code")).toBeFocused(); // it took the place of the button that opened the dialog
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await press("Your code");
      await expect(h2).toHaveText("Your personal code");
      await press("Stop using it here");
      await expect(page.locator(".dialog .dialog-cancel")).toBeFocused(); // Enter alone stops nothing
      await fits(page);
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(page.locator(".device-rooms h2")).toHaveText("Rooms on this device", { timeout: T });
      expect(await storedCode(page)).toBeNull();
      await expect(boards(page)).toHaveCount(1);
      await press("Enter my code");
      await expect(h2).toBeFocused(); // a small screen does not open its keyboard by itself
      await page.keyboard.press("Tab");
      await expect(button(page, "Back to start")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByLabel("Personal code")).toBeFocused();
      await page.keyboard.type(code);
      await page.keyboard.press("Enter");
      await expect(h2).toHaveText("This code opens 1 board.", { timeout: T });
      await press("This is my code");
      await expect(boards(page)).toBeFocused({ timeout: T });
    }

    // Text at 200 % in the settings of the browser: no word is cut off or leaves its button, on any of the screens.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    const wordsFit = async (): Promise<void> => {
      const out = (): string[] =>
        [...document.querySelectorAll<HTMLElement>(":is(.device-rooms, .my-boards, .dialog) :is(h2, p, span, button, .code-box):not(.sr-only)")]
          .filter((el) => el.offsetWidth > 0 && (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth))
          .map((el) => `${el.className} ${el.textContent}`);
      expect(await page.evaluate(out)).toEqual([]);
    };
    await wordsFit();
    const row = page.locator(".device-rooms-item");
    const [date, remove] = [await row.locator(".device-rooms-opened").boundingBox(), await row.locator(".device-rooms-remove").boundingBox()];
    expect(date?.y).toBeGreaterThanOrEqual((remove?.y ?? 0) + (remove?.height ?? 0));
    await button(page, "Your code").click();
    await expect(h2).toHaveText("Your personal code");
    await wordsFit();
    await button(page, "Show my code").click();
    await expect(page.locator(".code-box")).toBeVisible();
    await button(page, "Show QR code").click();
    await wordsFit();
    await page.context().close();
  });

  // P3-REVIEW: this browser has the only copy of a code that was not saved, and the server can have its list again.
  test("a list that ends before its code was saved: the start page shows the code beside what forgets it", async ({ browser }) => {
    const page = await device(browser, PHONE);
    await newBoard(page, "Später");
    await start(page);
    await button(page, SAVE).click();
    const code = await shownCode(page);
    await button(page, "Save later").click();
    await page.route("**/api/v1/my-boards", (r) => r.fulfill({ status: 404, json: { error: { code: "not_found", message: "x" } } }));
    await onLayer(page, 0);
    await start(page);
    const notice = page.locator(".code-notice");
    await expect(notice).toContainText("You had not saved this code.", { timeout: T });
    await expect(notice.locator(".code-box")).toHaveText(code);
    await fits(page);
    await button(page, "Go on without a code").click();
    await expect(page.locator(".toast")).toHaveText("This browser does not use a code any more.");
    expect(await storedCode(page)).toBeNull();
    await page.context().close();
  });

  test("without a connection, over a limit and with an unknown code the page says what to do", async ({ page }) => {
    await newBoard(page, "Störung");
    const answer = (status: number, code: string) => page.route("**/api/v1/my-boards", (r) => r.fulfill({ status, json: { error: { code, message: "x" } } }));
    const heal = () => page.unroute("**/api/v1/my-boards");
    await start(page);

    // A first code that the server refuses is never shown.
    await answer(429, "rate_limited");
    await button(page, SAVE).click();
    await expect(page.locator(".dialog .state-error-inline")).toBeVisible({ timeout: T });
    await expect(page.locator(".code-box")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(boards(page)).toHaveCount(1);
    await page.evaluate(() => localStorage.removeItem("kanished.code.v1"));
    await heal();

    await onLayer(page, 0);
    await page.goto(`${baseUrl()}/my-boards`);
    const code = await formatCode(newCode()); // nobody has a list for it
    await page.route("**/api/v1/my-boards", (r) => r.abort());
    await typeCode(page, code);
    await expect(page.locator(".field-error")).toHaveText("Cannot reach the server. Check your connection.", { timeout: T });
    await heal();
    await button(page, "Try again").click();
    await expect(page.locator(".field-error")).toContainText("No saved list matches this code.", { timeout: T });
    await page.goto(linkOf(code));
    await expect(page.locator(".problem-page h2")).toHaveText("Your boards could not be opened", { timeout: T });
    await expect(page.locator(".problem-actions button")).toHaveText(["Enter my code", "Back to start"]);
  });
});
