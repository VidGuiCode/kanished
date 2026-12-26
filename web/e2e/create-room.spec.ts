// create-room.spec.ts (P2-03): the start page, form validation, create-and-go (the board opens at
// once, no key card, the address bar has no #), reload, and "Rooms on this device" with Remove.
import { expect, test } from "@playwright/test";
import { baseUrl, createRoom, linksOf, mark, onLayer, ownerLinkFromDevice, waitForStoredChanges } from "./helpers";

test.describe("start page and create room", () => {
  test("shows the start page texts and the empty device list", async ({ page }) => {
    await page.goto(`${baseUrl()}/`);
    await expect(page.locator("h1")).toHaveText("Kanished");
    await expect(page.locator("#app")).toContainText("encrypted");
    await expect(page.locator("#room-name")).toBeVisible();
    await expect(page.locator("#display-name")).toBeVisible();
    await expect(page.locator(".device-rooms h2")).toHaveText("Rooms on this device");
    await expect(page.locator(".device-rooms")).toContainText("No rooms on this device yet");
  });

  test("empty form shows field errors and creates nothing", async ({ page }) => {
    await page.goto(`${baseUrl()}/`);
    await page.click('button[type="submit"]');
    await expect(page.locator("#room-name-error")).toHaveText("Please enter a room name.");
    await expect(page.locator("#display-name-error")).toHaveText("Please enter your name.");
    await expect(page.locator("main.board")).toHaveCount(0);
  });

  test("create opens the board at once: no key card, address bar /r/<roomId> without #; reload keeps the board", async ({ page }) => {
    const { roomName } = await createRoom(page, { roomName: `E2E ${mark()}` });

    // No key card; the board is there; the address bar shows /r/<roomId> with no fragment.
    await expect(page.locator(".keycard-row")).toHaveCount(0);
    await expect(page.locator("main.board")).toBeVisible();
    const url = new URL(page.url());
    expect(url.hash).toBe("");
    expect(url.pathname).toMatch(/^\/r\/[A-Za-z0-9_-]{22}$/);
    const titles = page.locator("section.column .column-title");
    await expect(titles).toHaveText(["To do", "Doing", "Done"]);
    await expect(page.locator(".board-name")).toContainText(roomName);

    // The device record holds exactly one room with the owner link; no other key holds a link.
    const raw = await page.evaluate(() => localStorage.getItem("kanished.rooms.v1"));
    expect(raw).not.toBeNull();
    const arr = JSON.parse(raw ?? "[]") as Array<{ role: string; link: string; name: string }>;
    expect(arr).toHaveLength(1);
    expect(arr[0]?.role).toBe("owner");
    expect(arr[0]?.name).toBe(roomName);
    const kept = await page.evaluate(() => ({ ...localStorage }) as Record<string, string>);
    expect(Object.keys(kept).filter((k) => k.startsWith("kanished.")).sort()).toEqual(["kanished.mark", "kanished.rooms.v1"]);
    expect(kept["kanished.mark"]).toMatch(/^[\w-]{11}$/); // a random id (D-044)

    // Reload → the same board opens (from the record, no fragment needed). The room's events are
    // stored first, so the board comes back complete (P2-FIX-14).
    await waitForStoredChanges(page);
    await page.reload();
    await expect(page.locator("main.board")).toBeVisible();
    await expect(page.locator(".board-name")).toContainText(roomName);
    expect(new URL(page.url()).hash).toBe("");
  });

  test("the start page lists the room as Owner with 'Opened just now'; clicking opens it; Remove asks first", async ({ page }) => {
    const { owner } = await createRoom(page);
    await page.goto(`${baseUrl()}/`);
    const item = page.locator(".device-rooms-item");
    await expect(item).toHaveCount(1);
    await expect(item.locator(".device-rooms-open")).toContainText(mark());
    await expect(item.locator(".role-badge")).toHaveText("Owner");
    await expect(item.locator(".device-rooms-opened")).toContainText("Opened just now");
    await expect(page.locator(".device-rooms-list + .hint")).toContainText("Anyone who uses this browser profile can open these rooms.");

    // Clicking the room opens the board at /r/<roomId> (no fragment).
    await item.locator(".device-rooms-open").click();
    await expect(page.locator("main.board")).toBeVisible();
    expect(new URL(page.url()).hash).toBe("");

    // Remove asks first (the owner-key warning is in the dialog); cancel keeps the room.
    await page.goto(`${baseUrl()}/`);
    await page.locator(".device-rooms-remove").click();
    await expect(page.locator(".dialog")).toContainText("Remove from this device?");
    await expect(page.locator(".dialog")).toContainText("You have not saved the owner key");
    await page.locator(".dialog-cancel").click();
    await expect(page.locator(".device-rooms-item")).toHaveCount(1);

    // Confirm removes it: the list shows the empty state and the record is gone.
    await page.locator(".device-rooms-remove").click();
    await page.locator(".dialog-confirm").click();
    await expect(page.locator(".device-rooms-item")).toHaveCount(0);
    await expect(page.locator(".device-rooms")).toContainText("No rooms on this device yet");
    expect(await page.evaluate(() => localStorage.getItem("kanished.rooms.v1"))).toBe("[]");

    // The owner link still opens the room (P2-05: after the record was removed, the owner is
    // asked for a name once again); opening the link saves the record again.
    await onLayer(page, 0);
    await page.goto(owner);
    await expect(page.locator("h1")).toContainText("Join");
    await page.fill("#join-name", `Ana ${mark()}`);
    await page.click('button[type="submit"]');
    await expect(page.locator("main.board")).toBeVisible();
    expect(new URL(page.url()).hash).toBe(""); // fragment stripped after the record was saved
    const again = await ownerLinkFromDevice(page);
    expect(again).toBe(owner);
  });

  test("a view link opened in a browser that holds the owner record keeps the record as Owner", async ({ page }) => {
    const { owner } = await createRoom(page);
    const { view } = await linksOf(owner);
    await page.goto(view);
    await expect(page.locator("main.board")).toBeVisible(); // the view link opens the board
    expect(new URL(page.url()).hash).toBe(""); // the record (owner) covers it → fragment stripped
    const raw = await page.evaluate(() => localStorage.getItem("kanished.rooms.v1"));
    const arr = JSON.parse(raw ?? "[]") as Array<{ role: string; link: string }>;
    expect(arr).toHaveLength(1);
    expect(arr[0]?.role).toBe("owner"); // never downgraded by the view link
    expect(arr[0]?.link).toBe(owner);
  });
});
