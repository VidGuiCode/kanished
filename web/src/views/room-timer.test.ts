import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { DAY_MS } from "../room/timer";
import { makeFakeSession, makeState, memoryAddress } from "../testutil/fakes";
import { closeToast } from "../ui/toast";
import { renderBoard } from "./board";
import { openKeepDialog } from "./room-timer";

// A whole day here is thousands of ticks of the page's timers: nearly a second of work, more on a busy computer.
const DAYS_PASS = 30_000;
const NOW = new Date(2026, 11, 1, 14, 5).getTime();
let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  stop();
  stop = () => {};
  closeToast();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const q = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const banner = (): HTMLElement => q(".timer-banner")!;
const label = (): string | null => q(".room-timer")!.textContent;
const buttons = (el: ParentNode): (string | null)[] => [...el.querySelectorAll("button")].map((b) => b.textContent);
const button = (el: ParentNode, name: string): HTMLButtonElement => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;
const dialog = (): HTMLElement | null => q(".dialog");
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// board shows a room whose limit is 30 days. keepFor answers as the server does.
function board(role: "owner" | "edit" | "view", days = 30) {
  const session = makeFakeSession(makeState(), role);
  Object.assign(session, { expiresAt: NOW + days * DAY_MS, info: { role, inactivityDays: 30 } });
  session.keepFor.mockImplementation(async (d: number) => {
    Object.assign(session, { expiresAt: Date.now() + d * DAY_MS, info: { role, inactivityDays: d } });
    session.notify({ kind: "room" });
  });
  const root = document.createElement("div");
  document.body.append(root);
  stop = renderBoard(root, session, { address: memoryAddress() });
  return session;
}

// keepItem opens the Room menu and gives its item "Keep this room…", if there is one.
function keepItem(): HTMLElement | null {
  q(".room-menu-button")!.click();
  return q(".menu .menu-keep");
}

describe("the line of the timer (P4-02)", () => {
  it("stands in the header with the exact time, and in the Room menu", () => {
    board("view");
    expect(label()).toBe("Deleted in 30 days if unused");
    expect(q(".room-timer")!.title).toBe("31 Dec 2026, 14:05");
    q(".room-menu-button")!.click();
    expect(q(".menu-head-timer")!.textContent).toBe("Deleted in 30 days if unused");
  });

  it("follows a change in a Room menu that is open", async () => {
    const session = board("view");
    q(".room-menu-button")!.click();
    await session.keepFor(180); // the owner, in another browser
    expect(q(".menu .menu-head-timer")!.textContent).toBe("Deleted in 180 days if unused");
  });

  it("follows the time, a change and a message about the room", () => {
    const session = board("edit");
    vi.advanceTimersByTime(DAY_MS);
    expect(label()).toBe("Deleted in 29 days if unused");
    session.expiresAt = Date.now() + 30 * DAY_MS;
    session.notify();
    expect(label()).toBe("Deleted in 30 days if unused");
    session.expiresAt = Date.now() + 7 * DAY_MS;
    session.notify({ kind: "room" });
    expect(label()).toBe("Deleted in 7 days if unused");
  }, DAYS_PASS);

  it("leaves no timer behind when the board goes", () => {
    board("owner");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    stop();
    stop = () => {};
    vi.advanceTimersByTime(1000); // what runs once
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the banner (P4-02)", () => {
  it("comes when 6 days are left, says it once, and goes when the room is used", () => {
    const session = board("owner", 7);
    expect(banner().hidden).toBe(true);
    vi.advanceTimersByTime(DAY_MS);
    expect(banner().hidden).toBe(false);
    const words = "This room will be deleted in 6 days without activity. Export it to keep a copy.";
    expect(banner().firstChild!.textContent).toBe(words);
    vi.advanceTimersByTime(1000);
    const spoken = q(".sr-only[aria-live='polite']")!;
    expect(spoken.textContent).toBe(words);
    spoken.textContent = "";
    vi.advanceTimersByTime(DAY_MS); // the words change, but nobody is interrupted again
    expect(banner().firstChild!.textContent).toContain("in 5 days");
    expect(spoken.textContent).toBe("");
    session.expiresAt = Date.now() + 7 * DAY_MS;
    session.notify();
    expect(banner().hidden).toBe(true);
  }, DAYS_PASS);

  it.each([
    ["owner", ["Export now", "Extend"]],
    ["edit", ["Export now"]],
    ["view", ["Export now"]],
  ] as const)("%s gets %j", (role, names) => {
    board(role, 5);
    expect(banner().hidden).toBe(false);
    expect(buttons(banner())).toEqual(names);
  });

  it("an unused room has no banner, only its line", () => {
    const session = board("owner", 1);
    session.isUnused = true;
    session.notify();
    expect(banner().hidden).toBe(true);
    expect(label()).toBe("Deleted in 24 hours if unused");
  });

  it("“Export now” sends the event of the export", () => {
    board("view", 5);
    const seen = vi.fn();
    document.addEventListener("kanished:export", seen, { once: true });
    button(banner(), "Export now").click();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("“Extend” asks, and the same limit once more starts the time anew", async () => {
    const session = board("owner", 5);
    button(banner(), "Extend").click();
    button(dialog()!, "Save").click();
    await flush();
    expect(session.keepFor).toHaveBeenCalledWith(30);
    expect(dialog()).toBeNull();
    expect(banner().hidden).toBe(true);
  });
});

describe("“Keep this room…” (P4-02)", () => {
  it.each(["edit", "view"] as const)("a link with the role %s has no way to change the limit", (role) => {
    board(role, 5);
    expect(keepItem()).toBeNull();
  });

  it("shows the limit of the room, saves another one and says so", async () => {
    const session = board("owner");
    keepItem()!.click();
    const radios = [...dialog()!.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Keep this room");
    expect(dialog()!.querySelector("legend")!.textContent).toBe("Delete this room after it has been unused for:");
    expect(radios.map((r) => [r.parentElement!.textContent, r.checked])).toEqual([["7 days", false], ["30 days", true], ["90 days", false], ["6 months", false]]);
    expect(document.activeElement).toBe(radios[1]);
    radios[2]!.click();
    const save = button(dialog()!, "Save");
    save.click();
    expect(save.disabled).toBe(true);
    expect(save.textContent).toBe("Saving…");
    await flush();
    expect(session.keepFor.mock.calls).toEqual([[90]]);
    expect(dialog()).toBeNull();
    expect(label()).toBe("Deleted in 90 days if unused");
    expect(q(".toast-text")!.textContent).toBe("This room now stays for 90 days after the last activity.");
  });

  it("names the limit that was saved, not one that was chosen while it was being saved", async () => {
    const session = board("owner");
    keepItem()!.click();
    const radios = dialog()!.querySelectorAll<HTMLInputElement>("input[type=radio]");
    let arrive: () => void = () => {};
    const slow = new Promise<void>((resolve) => (arrive = resolve));
    session.keepFor.mockImplementation(async (days) => {
      await slow;
      Object.assign(session, { info: { role: "owner", inactivityDays: days } });
    });
    radios[2]!.click();
    button(dialog()!, "Save").click();
    radios[0]!.click();
    arrive();
    await flush();
    expect(session.keepFor.mock.calls).toEqual([[90]]);
    expect(q(".toast-text")!.textContent).toBe("This room now stays for 90 days after the last activity.");
  });

  it("does not promise the limit for a room that nobody used yet", async () => {
    const session = board("owner");
    session.isUnused = true;
    openKeepDialog(session, () => {});
    button(dialog()!, "Save").click();
    await flush();
    expect(q(".toast-text")!.textContent).toBe("This room now stays for 30 days after the last activity. That starts with the first change.");
  });

  it("a refusal stays in the dialog with the choice, and Try again sends it once more", async () => {
    const session = board("owner");
    keepItem()!.click();
    dialog()!.querySelectorAll<HTMLInputElement>("input[type=radio]")[3]!.click();
    session.keepFor.mockRejectedValueOnce(new ApiError(403, "forbidden", "raw text"));
    button(dialog()!, "Save").click();
    await flush();
    const error = dialog()!.querySelector<HTMLElement>(".dialog-error")!;
    expect(error.textContent).toBe("This link does not allow this action.");
    expect(error.style.display).toBe("");
    const again = button(dialog()!, "Try again");
    expect(again.disabled).toBe(false);
    expect(document.activeElement).toBe(again);
    again.click();
    await flush();
    expect(session.keepFor.mock.calls).toEqual([[180], [180]]);
    expect(dialog()).toBeNull();
  });

  it.each([
    ["offline", "You are offline. Changes are paused until the connection returns."],
    ["online", "Cannot reach the server. Check your connection."], // the page does not know it yet
  ])("without a network and the page %s it says so", async (status, words) => {
    const session = board("owner");
    keepItem()!.click();
    Object.assign(session, { status });
    session.keepFor.mockRejectedValueOnce(new ApiError(0, "network", ""));
    button(dialog()!, "Save").click();
    await flush();
    expect(dialog()!.querySelector(".dialog-error")!.textContent).toBe(words);
  });

  it("closed before the answer, a refusal is still told", async () => {
    const session = board("owner");
    let refuse: (err: unknown) => void = () => {};
    keepItem()!.click();
    session.keepFor.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    button(dialog()!, "Save").click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(dialog()).toBeNull();
    refuse(new ApiError(500, "internal", ""));
    await flush();
    expect(q(".toast-alert .toast-text")!.textContent).toBe("Something went wrong on the server.");
  });

  it("Cancel sends nothing and gives the focus back to the menu button", () => {
    const session = board("owner");
    keepItem()!.click();
    button(dialog()!, "Cancel").click();
    expect(dialog()).toBeNull();
    expect(session.keepFor).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(q(".room-menu-button"));
  });
});

describe("a person who comes back to the tab (P4-02)", () => {
  const show = (hidden: boolean): void => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const HOUR = 3_600_000;
  afterEach(() => vi.restoreAllMocks());

  it("opens the board again after an hour away, not before, and never by an open tab alone", async () => {
    const session = board("view");
    vi.advanceTimersByTime(50 * HOUR); // open and in view: nothing
    show(true);
    vi.advanceTimersByTime(HOUR - 1);
    show(false);
    await flush();
    expect(session.refreshInfo).not.toHaveBeenCalled();
    show(true);
    vi.advanceTimersByTime(HOUR);
    expect(session.refreshInfo).not.toHaveBeenCalled(); // nobody is there yet
    show(false);
    await flush();
    session.notify({ kind: "status", status: "online" });
    await flush();
    expect(session.refreshInfo).toHaveBeenCalledTimes(1);
  }, DAYS_PASS);

  it("without a network it counts when the connection is back", async () => {
    const session = board("view");
    session.refreshInfo.mockResolvedValueOnce(false);
    show(true);
    vi.advanceTimersByTime(HOUR);
    show(false);
    await flush();
    session.notify({ kind: "status", status: "offline" });
    await flush();
    expect(session.refreshInfo).toHaveBeenCalledTimes(1);
    session.notify({ kind: "status", status: "online" });
    await flush();
    expect(session.refreshInfo).toHaveBeenCalledTimes(2);
  });
});
