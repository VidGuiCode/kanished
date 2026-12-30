import { afterEach, describe, expect, it } from "vitest";
import { changeAiStore } from "../device/ai-store";
import type { CodeState } from "../device/my-boards";
import { formatLink } from "../crypto/link";
import { getRoom, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { waitUntil } from "../testutil/wait";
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
const paragraphs = (): (string | null)[] => Array.from(document.querySelectorAll(".dialog p"), (p) => p.textContent);
const press = (sel: string): void => (document.querySelector(sel) as HTMLElement).click();
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

afterEach(() => {
  closeAllDialogs();
  document.body.replaceChildren();
  localStorage.clear();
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
    // What cannot be undone comes first.
    expect(paragraphs()).toEqual([
      "You have not saved the owner key on its own. Without it and without a link you lose this board.",
      "This takes “Unnamed board” out of your list on every device. You will need the link to open it again. The board itself is not deleted.",
    ]);
    press(".dialog-confirm");
    expect(await everywhere).toBe(true);
    void askRemoveRoom(room({ ownerKeySaved: false }), () => true);
    expect(paragraphs()).toEqual([
      "You have not saved the owner key. Without it and without a link you lose this room.",
      "You will need the link to open “Küche” again. The room itself is not deleted.",
    ]);
  });

  it("“Save owner key” opens the key of this room and removes nothing; a saved key is not asked about again", async () => {
    const link = formatLink({ host: location.origin, roomId: room().roomId, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) });
    const unsaved = room({ link, ownerKeySaved: false });
    await saveRoom(unsaved);
    const answer = askRemoveRoom(unsaved, () => true);
    expect(Array.from(document.querySelectorAll(".dialog button"), (b) => b.textContent)).toEqual(["Cancel", "Save owner key", "Remove"]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    press(".dialog-save-key");
    expect(await answer).toBe(false);
    expect(text(".dialog h2")).toBe("Owner key");
    press(".owner-key-qr-toggle");
    await waitUntil(() => getRoom(unsaved.roomId)?.ownerKeySaved === true, "the saved key");
    closeAllDialogs();
    // The row of the list can still hold the record of before.
    void askRemoveRoom(unsaved, () => true);
    expect(paragraphs()).toHaveLength(1);
    expect(document.querySelector(".dialog-save-key")).toBeNull();
  });

  it("a room that is deleted: says when its link is needed again, and speaks of no access that has ended (P4-04)", async () => {
    changeAiStore((store) => {
      store.ai.push({ c: "CCCCCCCCCCCCCCCCCCCCCA", x: [1, "A".repeat(43)], n: "Claude", u: "", at: 1 });
      store.known.CCCCCCCCCCCCCCCCCCCCCA = [{ r: room().roomId, t: "tokenid0001", n: "" }];
    });
    let here = false;
    const answer = askRemoveRoom(room({ ownerKeySaved: false }), () => here, true);
    expect(paragraphs()).toEqual([
      "You have not saved the owner key on its own.",
      "This takes this board out of your list on every device. If the server is restored from a backup, you will need the link to open it again.",
    ]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    here = true;
    press(".dialog-confirm");
    await flush();
    expect(paragraphs()).toEqual(["You have not saved the owner key.", "If the server is restored from a backup, you will need the link to open this room again."]);
    press(".dialog-confirm");
    expect(await answer).toBe(true);
  });

  it("names the AI apps that can still open the board, and where to end that (P3-REVIEW)", () => {
    const app = (c: string, n: string, r: string, off?: true): void =>
      changeAiStore((store) => {
        store.ai.push({ c, x: [1, "A".repeat(43)], n, u: "", at: 1, ...(off && { off }) });
        store.known[c] = [{ r, t: "tokenid0001", n: "" }];
      });
    app("CCCCCCCCCCCCCCCCCCCCCA", "Other", "AQIDBAUGBwgJCgsMDQ4PEA");
    app("CCCCCCCCCCCCCCCCCCCCCQ", "Ended", room().roomId, true);
    const end = (): string => text(".dialog p").split("is not deleted.")[1] ?? "";
    void askRemoveRoom(room(), () => true);
    expect(end()).toBe("");
    closeAllDialogs();
    app("CCCCCCCCCCCCCCCCCCCCCg", "Claude", room().roomId);
    void askRemoveRoom(room(), () => true);
    expect(end()).toBe(" The AI app “Claude” can still open this board. End its access first under AI connections.");
    closeAllDialogs();
    app("CCCCCCCCCCCCCCCCCCCCCw", "ChatGPT", room().roomId);
    void askRemoveRoom(room(), () => false);
    expect(end()).toBe(" The AI apps “Claude”, “ChatGPT” can still open this board. End their access first under AI connections.");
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
