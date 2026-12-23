import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import { listRooms, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { renderDeviceRooms } from "./device-rooms";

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
    expect(dialog?.textContent).toContain("You have not saved the owner key. Without it you can no longer manage this room.");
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
