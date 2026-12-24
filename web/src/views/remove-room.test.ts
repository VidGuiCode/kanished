import { afterEach, describe, expect, it } from "vitest";
import type { CodeState } from "../device/my-boards";
import type { DeviceRoom } from "../device/rooms";
import { closeAllDialogs } from "../ui/dialog";
import { askRemoveRoom, onlyHere } from "./remove-room";

const room = (over: Partial<DeviceRoom> = {}): DeviceRoom => ({
  roomId: "AAAAAAAAAAAAAAAAAAAAAA", host: location.origin, link: "", role: "owner", name: "Küche", memberId: "BBBBBBBBBBB", memberName: "Ana",
  joined: true, ownerKeySaved: true, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1, ...over,
});
const state = (over: Partial<CodeState> = {}): CodeState => ({
  id: "list1", state: "on", saved: true, changing: false, refused: null, boards: 1, waiting: 0, onlyHere: { boards: [], apps: [] }, problem: null, ...over,
});
const text = (sel: string): string => document.querySelector(sel)?.textContent ?? "";
const press = (sel: string): void => (document.querySelector(sel) as HTMLElement).click();
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

afterEach(() => {
  closeAllDialogs();
  document.body.replaceChildren();
});

describe("onlyHere (P3-21)", () => {
  it.each<[string, Partial<CodeState>, boolean]>([
    ["off", { state: "off" }, true],
    ["pending", { state: "pending" }, true],
    ["ended", { state: "ended" }, true],
    ["on", {}, false],
    ["on, but it stays here", { onlyHere: { boards: [{ id: room().roomId, name: "" }], apps: [] } }, true],
  ])("%s", (_, over, expected) => expect(onlyHere(state(over))(room())).toBe(expected));

  it("a room of another server is in no list of this one", () => {
    expect(onlyHere(state())(room({ host: "https://other.example.com" }))).toBe(true);
  });
});

describe("askRemoveRoom (P3-21)", () => {
  it("says whether the board leaves this device or all devices, starting on Cancel", async () => {
    const here = askRemoveRoom(room(), () => true);
    expect([text(".dialog h2"), text(".dialog p")]).toEqual([
      "Remove from this device?",
      "You will need the link to open “Küche” again. The room itself is not deleted.",
    ]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    press(".dialog-cancel");
    expect(await here).toBe(false);
    const everywhere = askRemoveRoom(room({ name: "", ownerKeySaved: false }), () => false);
    expect(text(".dialog h2")).toBe("Remove from all your devices?");
    expect(text(".dialog p")).toBe(
      "This takes “Unnamed board” out of your list on every device. You will need the link to open it again. The board itself is not deleted. You have not saved the owner key on its own. Without it you can no longer manage this board.",
    );
    press(".dialog-confirm");
    expect(await everywhere).toBe(true);
    void askRemoveRoom(room({ ownerKeySaved: false }), () => true);
    expect(text(".dialog p")).toBe(
      "You will need the link to open “Küche” again. The room itself is not deleted. You have not saved the owner key. Without it you can no longer manage this room.",
    );
  });

  it("asks again when another tab changed meanwhile what a yes would do", async () => {
    let here = true;
    const answer = askRemoveRoom(room(), () => here);
    here = false; // the board joined the list
    press(".dialog-confirm");
    await flush();
    expect(text(".dialog h2")).toBe("Remove from all your devices?");
    press(".dialog-cancel");
    expect(await answer).toBe(false);
  });
});
