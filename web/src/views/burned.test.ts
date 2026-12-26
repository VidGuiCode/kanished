import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../api/messages";
import { formatLink } from "../crypto/link";
import { changeCode, forgetCode, readCode } from "../device/code";
import { codeState, createCode } from "../device/my-boards";
import { getRoom, saveRoom, updateRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { FakeServer } from "../testutil/ai-server";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { renderBurned } from "./burned";
import type { GoneReason } from "./burned";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";
const secret = new Uint8Array(32).fill(2);
const link = formatLink({ host: location.origin, roomId: ROOM, key: new Uint8Array(32).fill(1), secret });

const root = document.createElement("div");
const onBack = vi.fn();
const texts = (sel: string): (string | null)[] => Array.from(document.querySelectorAll(sel), (el) => el.textContent);
const button = (name: string): HTMLElement | undefined => Array.from(root.querySelectorAll("button")).find((b) => b.textContent === name);
const page = (reason: GoneReason = "gone"): void => renderBurned(root, { reason, roomId: ROOM, onBack });
const press = (answer: string): void => Array.from(document.querySelectorAll<HTMLElement>(".dialog button")).find((b) => b.textContent === answer)?.click();
const flush = (): Promise<void> => new Promise((done) => void setTimeout(done, 0));
const removed = async (): Promise<void> => {
  await waitUntil(() => texts(".toast").length > 0, "the toast");
  expect(getRoom(ROOM)).toBeNull();
};

beforeEach(async () => {
  document.body.append(root);
  await saveRoom({
    roomId: ROOM, host: location.origin, link, role: "owner", name: "Quokka plans", memberId: "BBBBBBBBBBB", memberName: "Ana", joined: true,
    ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
  });
});
afterEach(() => {
  forgetCode();
  closeToast();
  closeAllDialogs();
  root.replaceChildren();
  document.body.replaceChildren();
  localStorage.clear();
  onBack.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the page of a room that is deleted (P4-04)", () => {
  it.each<[GoneReason, string]>([
    ["burned-by-you", "You burned this room. The server deleted it with all its links and API tokens."],
    ["files-remain", messageFor("files_remain")],
    ["gone", "It was burned by its owner, or it expired after a time without activity. Its links and API tokens no longer work."],
    ["not-found", "It was burned by its owner, it expired after a time without activity, or the link has a mistake. Check that you have the whole link."],
  ])("%s: says what happened, without the room's name and without a request", async (reason, text) => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    page(reason);
    expect(texts("h2")).toEqual(["This room no longer exists"]);
    expect(texts(".problem-page p")).toEqual([text]);
    expect(texts(".problem-actions button")).toEqual(["Remove from this device", "Back to start"]);
    expect(root.textContent).not.toContain("Quokka");
    await Promise.resolve();
    expect(document.activeElement?.textContent).toBe("Back to start"); // Enter removes nothing
    button("Back to start")?.click();
    expect([onBack.mock.calls.length, getRoom(ROOM) !== null, fetched.mock.calls.length]).toEqual([1, true, 0]);
  });

  it.each<[string, GoneReason, Partial<DeviceRoom>]>([
    ["this person burned it", "burned-by-you", {}],
    ["the owner key is saved", "gone", { ownerKeySaved: true }],
    ["somebody else has the owner key", "gone", { role: "edit" }],
  ])("removes the room at once, stays open and says so: %s", async (_, reason, over) => {
    await updateRoom(ROOM, over);
    page(reason);
    await Promise.resolve(); // the page has taken the focus
    button("Remove from this device")?.focus();
    button("Remove from this device")?.click();
    expect(document.querySelector(".dialog")).toBeNull();
    await removed();
    expect(texts(".toast")[0]).toContain("Removed from this device.");
    expect(texts(".problem-actions button")).toEqual(["Back to start"]);
    expect(document.activeElement?.textContent).toBe("Back to start");
    expect(onBack).not.toHaveBeenCalled();
  });

  it.each<GoneReason>(["gone", "files-remain"])("%s: asks before the only owner key goes, because the server can have the room again", async (reason) => {
    page(reason);
    await Promise.resolve();
    button("Remove from this device")?.focus();
    button("Remove from this device")?.click();
    expect(texts(".dialog p")).toEqual(["You have not saved the owner key.", "If the server is restored from a backup, you will need the link to open this room again."]);
    press("Cancel");
    await flush();
    expect([getRoom(ROOM) !== null, document.activeElement?.textContent, texts(".toast")]).toEqual([true, "Remove from this device", []]);
    button("Remove from this device")?.click();
    press("Remove");
    await removed();
    expect(document.activeElement?.textContent).toBe("Back to start");
  });

  it("a device that does not know the room has nothing to remove", () => {
    localStorage.clear();
    page();
    expect(texts(".problem-actions button")).toEqual(["Back to start"]);
  });

  it("when the browser cannot store the removal, the button stays", async () => {
    page("burned-by-you");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    button("Remove from this device")?.click();
    await waitUntil(() => texts(".toast").length > 0, "the toast");
    expect(texts(".toast")[0]).toContain("Could not update this browser's storage.");
    expect(texts(".problem-actions button")).toEqual(["Remove from this device", "Back to start"]);
  });

  it("with a personal code the room leaves the list, which the button says", async () => {
    const server = new FakeServer();
    const client = server.client() as unknown as { fetchFn: typeof fetch };
    vi.stubGlobal("fetch", ((url, init) => client.fetchFn(url, init)) as typeof fetch);
    await server.addRoom(ROOM, { owner: secret });
    expect(await createCode()).toEqual({ ok: true });
    expect(codeState().state).toBe("on");
    server.rooms.delete(ROOM);
    page();
    await updateRoom(ROOM, { ownerKeySaved: true });
    button("Remove from my boards")?.click();
    // It leaves every device, so it asks also with a saved key.
    expect(texts(".dialog h2, .dialog p")).toEqual([
      "Remove from all your devices?",
      "This takes this board out of your list on every device. If the server is restored from a backup, you will need the link to open it again.",
    ]);
    press("Remove");
    await removed();
    expect(texts(".toast")[0]).toContain("Removed from my boards.");
    // Noted for the other devices, whether or not it was sent already.
    const s = readCode();
    expect([...(s?.todo.gone ?? []), ...(s?.list.gone ?? [])].map((g) => g.r)).toContain(ROOM);
  });

  it("a room that is only on this device says so also with a code", async () => {
    const server = new FakeServer();
    const client = server.client() as unknown as { fetchFn: typeof fetch };
    vi.stubGlobal("fetch", ((url, init) => client.fetchFn(url, init)) as typeof fetch);
    await server.addRoom(ROOM, { owner: secret });
    await createCode();
    changeCode((s) => void s.only.push(ROOM));
    page();
    expect(texts(".problem-actions button")[0]).toBe("Remove from this device");
  });
});
