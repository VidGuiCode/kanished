import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import { listRooms, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import type { CodeState } from "../device/my-boards";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { renderDeviceRooms } from "./device-rooms";

// Without a state of its own the section asks the real functions: no code is in use.
const m = vi.hoisted(() => ({ state: null as unknown, code: null as string | null, watchers: new Set<() => void>(), sync: vi.fn(), stopCode: vi.fn(), openSaveCode: vi.fn() }));
vi.mock("../device/my-boards", async (original) => {
  const real = await original<typeof import("../device/my-boards")>();
  return {
    ...real,
    codeState: () => m.state ?? real.codeState(),
    shownCode: () => m.code,
    syncMyBoards: m.sync,
    stopCode: m.stopCode,
    watchMyBoards: (f: () => void) => {
      m.watchers.add(f);
      return () => m.watchers.delete(f);
    },
  };
});
vi.mock("./save-code", () => ({ openSaveCode: m.openSaveCode }));

const ROOM_A = "AAAAAAAAAAAAAAAAAAAAAA";
const ROOM_B = "AQIDBAUGBwgJCgsMDQ4PEA";
const KEY32 = new Uint8Array(32).fill(7);
const SEC_A = new Uint8Array(32).fill(9);
const SEC_B = new Uint8Array(32).fill(10);
const HOST = location.origin;

function rec(roomId: string, secret: Uint8Array, over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId,
    host: HOST,
    link: formatLink({ host: HOST, roomId, key: KEY32, secret }),
    role: "owner",
    name: "Alpha",
    memberId: "BBBBBBBBBBB",
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1000,
    lastOpenedAt: 2000,
    ...over,
  };
}

const NOW = 1_800_000_000_000;

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const navigate = vi.fn();
  renderDeviceRooms(container, { now: () => NOW, navigate });
  return { container, navigate };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("renderDeviceRooms", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it("storage blocked → the blocked text, no list", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
      clear: () => {},
    });
    const { container } = mount();
    const section = container.querySelector(".device-rooms");
    expect(section?.textContent).toContain("storage is blocked");
    expect(section?.querySelector("ul")).toBeNull();
  });

  it("empty → the empty text", () => {
    const { container } = mount();
    const section = container.querySelector(".device-rooms");
    expect(section?.querySelector("h2")?.textContent).toBe("Rooms on this device");
    expect(section?.querySelector(".state-empty")?.textContent).toContain("No rooms on this device yet");
  });

  it("two rooms: order (lastOpenedAt desc), name, badge, relative time with title; open navigates", () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "Alpha", lastOpenedAt: NOW - 60_000 }));
    saveRoom(rec(ROOM_B, SEC_B, { name: "Beta", role: "edit", lastOpenedAt: NOW - 5_000 }));
    const { container, navigate } = mount();
    const items = Array.from(container.querySelectorAll(".device-rooms-item"));
    expect(items.map((li) => li.getAttribute("data-room-id"))).toEqual([ROOM_B, ROOM_A]);
    const texts = items.map((li) => li.textContent ?? "");
    expect(texts[0]).toContain("Beta");
    expect(texts[0]).toContain("Can edit");
    expect(texts[0]).toContain("Opened just now");
    expect(texts[1]).toContain("Alpha");
    expect(texts[1]).toContain("Owner");
    expect(texts[1]).toContain("Opened 1 min ago");
    const opened = items[1]?.querySelector(".device-rooms-opened");
    expect(opened?.getAttribute("title")).toBeTruthy();
    // The muted note about the browser profile is under the list.
    expect(container.querySelector(".device-rooms .hint")?.textContent).toContain("Anyone who uses this browser profile can open these rooms.");
    // Open navigates to /r/<roomId>.
    (items[1]?.querySelector(".device-rooms-open") as HTMLElement).click();
    expect(navigate).toHaveBeenCalledWith(`/r/${ROOM_A}`);
  });

  it("empty name shows 'Unnamed room' (also in the remove aria-label)", () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "" }));
    const { container } = mount();
    expect(container.querySelector(".device-rooms-open")?.textContent).toBe("Unnamed room");
    expect(container.querySelector(".device-rooms-remove")?.getAttribute("aria-label")).toBe("Remove Unnamed room from this device");
  });

  it("remove → confirm → cancel keeps the room; confirm removes it and re-renders", async () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "Alpha" }));
    const { container } = mount();
    const removeBtn = container.querySelector(".device-rooms-remove") as HTMLElement;
    removeBtn.click();
    await flush();
    const dialog = document.querySelector(".dialog");
    expect(dialog?.textContent).toContain("Remove from this device?");
    expect(dialog?.textContent).toContain("You will need the link to open “Alpha” again. The room itself is not deleted.");
    // Owner without a saved key gets the extra sentence.
    expect(dialog?.textContent).toContain("You have not saved the owner key. Without it and without a link you lose this room.");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
    expect(listRooms()).toHaveLength(1);
    expect(container.querySelectorAll(".device-rooms-item")).toHaveLength(1);

    (container.querySelector(".device-rooms-remove") as HTMLElement).click();
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(listRooms()).toHaveLength(0);
    expect(container.querySelector(".state-empty")?.textContent).toContain("No rooms on this device yet");
  });

  it("gives the focus to the room that took the place of the removed one (P2-FIX-50)", async () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "Alpha", lastOpenedAt: NOW - 60_000 }));
    saveRoom(rec(ROOM_B, SEC_B, { name: "Beta", lastOpenedAt: NOW - 5_000 }));
    const { container } = mount();
    document.body.append(container);
    (container.querySelector(".device-rooms-remove") as HTMLElement).click();
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(document.activeElement?.textContent).toBe("Alpha");
    container.remove();
  });

  it("owner with ownerKeySaved=true: the confirm has no owner-key sentence", async () => {
    saveRoom(rec(ROOM_A, SEC_A, { ownerKeySaved: true }));
    const { container } = mount();
    (container.querySelector(".device-rooms-remove") as HTMLElement).click();
    await flush();
    const dialog = document.querySelector(".dialog");
    expect(dialog?.textContent).not.toContain("You have not saved the owner key");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await flush();
  });

  it("removeRoom failing → inline error text, room kept", async () => {
    saveRoom(rec(ROOM_A, SEC_A));
    const orig = localStorage.setItem.bind(localStorage);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((k: string, v: string) => {
      if (k === "kanished.rooms.v1") throw new Error("denied");
      orig(k, v);
    });
    const { container } = mount();
    (container.querySelector(".device-rooms-remove") as HTMLElement).click();
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(container.querySelector(".field-error")?.textContent).toBe("Could not update this browser's storage.");
    expect(listRooms()).toHaveLength(1);
  });
});

describe("the personal code under the list (P3-21)", () => {
  const OFF: CodeState = { id: "", state: "off", saved: false, changing: false, refused: null, boards: 0, waiting: 0, onlyHere: { boards: [], apps: [] }, problem: null };
  const ON: CodeState = { ...OFF, id: "list1", state: "on", saved: true, boards: 1 };
  const SAVE = "Save one code for all your boards";
  const ENTER = "Enter my code";
  const set = (state: CodeState): void => {
    m.state = state;
    for (const f of [...m.watchers]) f();
  };
  const section = (): HTMLElement => document.querySelector(".device-rooms") as HTMLElement;
  const h2 = (): string => section().querySelector("h2")?.textContent ?? "";
  const q = (sel: string): HTMLElement | null => section().querySelector(sel);
  // The buttons that are not in a row.
  const buttons = (): HTMLButtonElement[] => [...section().querySelectorAll("button")].filter((b) => b.closest("li") === null);
  const names = (): string[] => buttons().map((b) => b.textContent ?? "");
  const press = (label: string): void => (buttons().find((b) => b.textContent === label) as HTMLElement).click();

  beforeEach(() => {
    m.state = OFF;
    m.watchers.clear();
    m.sync.mockReset();
    m.stopCode.mockReset();
    m.openSaveCode.mockReset();
  });
  afterEach(() => {
    closeAllDialogs();
    closeToast();
    m.state = m.code = null;
    localStorage.clear();
    document.body.replaceChildren();
  });

  it("without a room there is only a way to enter a code, with a line that says what for", () => {
    const { navigate } = mount();
    expect([h2(), names(), q(".hint")?.textContent]).toEqual(["Rooms on this device", [ENTER], "Do you have a personal code from another device? Enter it to open your boards here."]);
    press(ENTER);
    expect(navigate).toHaveBeenCalledWith("/my-boards");
  });

  it("with a room of this server one code can be saved; no button is filled", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    mount();
    expect(names()).toEqual([SAVE, ENTER]);
    expect(section().textContent).toContain("One code opens your boards on your phone and in any other browser. No sign-up.");
    expect(buttons().every((b) => b.classList.contains("secondary-button"))).toBe(true);
    press(SAVE);
    expect(m.openSaveCode).toHaveBeenCalledTimes(1);
  });

  it("a room of another server alone cannot be saved with a code of this one", () => {
    const host = "https://other.example.com";
    saveRoom(rec(ROOM_A, SEC_A, { host, link: formatLink({ host, roomId: ROOM_A, key: KEY32, secret: SEC_A }) }));
    mount();
    expect(names()).toEqual([ENTER]);
  });

  it("with a code and no board it does not speak of rooms", () => {
    m.state = ON;
    mount();
    expect([h2(), q(".state-empty")?.textContent]).toEqual(["My boards", "No boards here yet. Create one, or open a link someone shared with you."]);
  });

  it("a board that came with the list says that it was not opened here yet", () => {
    saveRoom(rec(ROOM_A, SEC_A, { addedAt: NOW - 5_000, lastOpenedAt: 0 }));
    m.state = ON;
    mount();
    expect([q(".device-rooms-opened")?.textContent, q(".device-rooms-opened")?.hasAttribute("title")]).toEqual(["Not opened here yet", false]);
  });

  it("with a code the list is My boards, and a board that stays here says so", () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "Küche", lastOpenedAt: 3000 }));
    saveRoom(rec(ROOM_B, SEC_B, { name: "Garten" }));
    m.state = { ...ON, onlyHere: { boards: [{ id: ROOM_B, name: "Garten" }], apps: [] } };
    const { navigate } = mount();
    const rows = [...section().querySelectorAll("li")];
    expect([h2(), names(), q(".key-chip")]).toEqual(["My boards", ["Your code"], null]);
    expect(rows.map((r) => r.querySelector(".device-rooms-alone")?.textContent)).toEqual([undefined, "Not in your list"]);
    expect(q(".device-rooms-list + .hint")?.textContent).toBe("Anyone who uses this browser can open these boards.");
    expect(rows.map((r) => r.querySelector(".device-rooms-remove")?.getAttribute("aria-label"))).toEqual([
      "Remove Küche from my boards",
      "Remove Garten from this device",
    ]);
    press("Your code");
    expect(navigate).toHaveBeenCalledWith("/my-boards");
  });

  it.each<[string, Partial<CodeState>, string]>([
    ["not saved", { saved: false }, "Not saved"],
    ["not saved is said first", { saved: false, changing: true }, "Not saved"],
    ["a new code that is not confirmed", { changing: true }, "Your new code is not confirmed yet"],
    ["a new code that was refused", { refused: "about it" }, "Your last new code does not work"],
  ])("a code that needs the person: %s", (_, over, text) => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...ON, ...over };
    const { navigate } = mount();
    // Beside the heading: with many boards nobody sees what stands under the list.
    expect([...(q(".device-rooms-head")?.children ?? [])].map((el) => el.textContent)).toEqual(["My boards", "Your code", text]);
    expect([names(), q(".key-chip button")?.textContent]).toEqual([["Your code", text], text]);
    // "Not saved" shows the code at once, the others lead to the page that explains them.
    press(text);
    expect([m.openSaveCode.mock.calls.length, navigate.mock.calls]).toEqual(text === "Not saved" ? [1, []] : [0, [["/my-boards"]]]);
  });

  it("when the mark opened the dialog and the code was saved there, the focus goes to “Your code”", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...ON, saved: false };
    mount();
    press("Not saved");
    set(ON);
    expect(q(".key-chip")).toBeNull();
    const { onClosed } = m.openSaveCode.mock.calls[0]?.[0] as { onClosed(): void };
    (document.activeElement as HTMLElement | null)?.blur();
    onClosed();
    expect(document.activeElement?.textContent).toBe("Your code");
  });

  it("of many boards the last eight show; the others come with one press, and stay", () => {
    const id = (i: number): string => `${String.fromCharCode(65 + i)}${"A".repeat(21)}`;
    const add = (n: number): void => {
      for (let i = 0; i < n; i++) {
        const link = formatLink({ host: HOST, roomId: id(i), key: KEY32, secret: SEC_A });
        saveRoom(rec(id(i), SEC_A, { link, name: `Board ${i}`, lastOpenedAt: 1000 - i }));
      }
    };
    const rows = (): (string | null)[] => [...section().querySelectorAll(".device-rooms-open")].map((b) => b.textContent);
    add(8);
    m.state = ON;
    mount();
    expect([rows().length, q(".device-rooms-all")]).toEqual([8, null]);
    add(12);
    // Boards 7 and 9 stay here: 7 says so in its row, and what the button hides says how many.
    set({ ...ON, onlyHere: { boards: [7, 9].map((i) => ({ id: id(i), name: "" })), apps: [] } });
    expect(rows()).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `Board ${i}`));
    expect(q(".device-rooms-all + .hint")?.textContent).toBe("1 more board here is not in your list.");
    press("Show all 12 boards");
    expect([rows().length, q(".device-rooms-all"), document.activeElement?.textContent]).toEqual([12, null, "Board 8"]);
    expect(section().textContent).not.toContain("more board");
    set(ON);
    expect(rows()).toHaveLength(12);
  });

  it("many boards without a code are folded too, and none of them counts as missing in a list", () => {
    for (let i = 0; i < 9; i++) {
      const roomId = `${String.fromCharCode(65 + i)}${"A".repeat(21)}`;
      saveRoom(rec(roomId, SEC_A, { link: formatLink({ host: HOST, roomId, key: KEY32, secret: SEC_A }) }));
    }
    mount();
    expect([section().querySelectorAll("li").length, names()]).toEqual([8, ["Show all 9 boards", SAVE, ENTER]]);
    expect(section().textContent).not.toContain("not in your list");
  });

  it.each([
    ["network", "The server cannot be reached. Your boards are still in this browser.", "Try again"],
    ["list_full", "about it", "Try again"],
    ["list_newer", "about it", "Reload"],
    ["internal", "Your list could not be updated.", "Try again"],
  ])("a problem of the list never hides the rooms: %s", async (code, message, way) => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...ON, problem: { code, message: "about it" } };
    mount();
    expect([q(".code-notice p")?.textContent, names(), section().querySelectorAll("li").length]).toEqual([message, ["Your code", way], 1]);
    expect([...section().children].map((el) => el.className)).toEqual(["device-rooms-head", "code-above", "device-rooms-list", "hint"]);
    if (way === "Reload") return;
    m.sync.mockImplementation(async () => {
      set(ON);
      return { ok: true };
    });
    const again = buttons().find((b) => b.textContent === way);
    again?.focus();
    press(way);
    await flush();
    expect([q(".code-notice"), document.activeElement === q("h2")]).toEqual([null, true]);
  });

  it("a first code that is being saved says so; when that failed it says why, and tries again on a press", async () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...OFF, state: "pending" };
    mount();
    expect([h2(), q(".code-notice p")?.textContent]).toEqual(["Rooms on this device", "Your code is being saved…"]);
    set({ ...OFF, state: "pending", problem: { code: "network", message: "Cannot reach it." } });
    expect(q(".code-notice p")?.textContent).toBe("Your code is not ready yet. Cannot reach it.");
    expect(names()).toEqual(["Try again", ENTER]);
    let answer = (): void => {};
    m.sync.mockImplementation(() => new Promise((resolve) => (answer = () => resolve({ ok: false, message: "Cannot reach it." }))));
    const again = buttons()[0] as HTMLElement;
    again.focus();
    press("Try again");
    press("Trying…"); // it runs already
    expect([m.sync.mock.calls.length, again.getAttribute("aria-disabled"), document.activeElement === again]).toEqual([1, "true", true]);
    answer();
    await flush();
    expect([again.textContent, again.getAttribute("aria-disabled"), document.activeElement === again]).toEqual(["Try again", "false", true]);
  });

  it("a first code that came to nothing says why and can be made again", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...OFF, problem: { code: "code_not_saved", message: "It could not be saved." } };
    mount();
    expect([q(".code-notice p")?.textContent, names()]).toEqual(["It could not be saved.", [SAVE, ENTER]]);
  });

  it("what a newer version stored only offers to reload", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...OFF, problem: { code: "list_newer", message: "Reload this page." } };
    mount();
    expect([names(), section().querySelectorAll("li").length]).toEqual([["Reload"], 1]);
  });

  it("a list that has ended: the warning stands above the rooms, the new code comes first", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...OFF, id: "list1", state: "ended" };
    const { navigate } = mount();
    expect(section().children[1]?.textContent).toContain(
      "Your list is not on this server any more. It was deleted, replaced by a new code, or not used for a year. Your boards are still in this browser.",
    );
    expect(names()).toEqual(["Enter my new code", "Save my boards with a new code", "Go on without a code"]);
    press("Enter my new code");
    expect(navigate).toHaveBeenCalledWith("/my-boards");
    press("Save my boards with a new code");
    expect(m.openSaveCode).toHaveBeenCalledTimes(1);
  });

  it("a list that has ended before its code was saved: the code stands above the button that forgets it (P3-REVIEW)", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    const code = "7K3M-9QTX-4R2W-8HVN-5PJC-6DYA-3FEB";
    m.state = { ...OFF, id: "list1", state: "ended" };
    m.code = code;
    mount();
    const box = q(".code-notice .code-box");
    expect(box?.textContent).toBe(code);
    expect(section().textContent).toContain("You had not saved this code.");
    const forget = buttons().find((b) => b.textContent === "Go on without a code") as HTMLElement;
    expect((box?.compareDocumentPosition(forget) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    m.code = null;
    set({ ...ON });
    expect(q(".code-box")).toBeNull();
  });

  it("the news of a list that has ended can be put away, and a refusal says why", async () => {
    saveRoom(rec(ROOM_A, SEC_A));
    m.state = { ...OFF, id: "list1", state: "ended" };
    m.stopCode.mockResolvedValueOnce({ ok: false, code: "code_storage", message: "Cannot save." });
    mount();
    press("Go on without a code");
    await flush();
    expect([document.querySelector(".toast-alert")?.textContent, q(".code-notice") !== null]).toEqual(["Cannot save.", true]);
    m.stopCode.mockImplementation(async () => {
      set(OFF);
      return { ok: true };
    });
    press("Go on without a code");
    await flush();
    expect(m.stopCode).toHaveBeenLastCalledWith("list1", { evenUnsent: true });
    expect([document.querySelector(".toast")?.textContent, q(".code-notice"), names()]).toEqual(["This browser does not use a code any more.", null, [SAVE, ENTER]]);
  });

  it("follows a sync: new rooms come, the focus stays, and nothing is drawn again without a change", () => {
    saveRoom(rec(ROOM_A, SEC_A));
    mount();
    const save = buttons()[0] as HTMLElement;
    save.focus();
    set(OFF);
    expect(buttons()[0]).toBe(save);
    saveRoom(rec(ROOM_B, SEC_B, { name: "Garten" }));
    set(ON);
    expect([h2(), section().querySelectorAll("li").length]).toEqual(["My boards", 2]);
    expect(document.activeElement?.textContent).toBe("Your code"); // it took the place of the button that had it
    (section().querySelector(".device-rooms-open") as HTMLElement).focus();
    set({ ...ON, saved: false });
    expect(document.activeElement).toBe(section().querySelector(".device-rooms-open"));
  });

  it("waits with a new picture while a button is pressed, and stops when the page is gone", () => {
    mount();
    const enter = buttons()[0] as HTMLElement;
    enter.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    set(ON);
    expect(enter.isConnected).toBe(true);
    document.body.replaceChildren();
    set(OFF);
    expect(m.watchers.size).toBe(0);
  });

  it("a board of the list is removed from all devices, one that is only here from this one", async () => {
    saveRoom(rec(ROOM_A, SEC_A, { name: "Küche", lastOpenedAt: 3000 }));
    saveRoom(rec(ROOM_B, SEC_B, { name: "Garten" }));
    m.state = { ...ON, onlyHere: { boards: [{ id: ROOM_B, name: "Garten" }], apps: [] } };
    mount();
    const remove = (i: number): void => section().querySelectorAll<HTMLElement>(".device-rooms-remove")[i]?.click();
    remove(1);
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Remove from this device?");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    remove(0);
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Remove from all your devices?");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await waitUntil(() => section().querySelectorAll("li").length === 1, "the list without the board");
    expect(listRooms().map((r) => r.roomId)).toEqual([ROOM_B]);
    expect(document.activeElement?.textContent).toBe("Garten");
  });
});
