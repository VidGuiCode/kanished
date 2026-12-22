import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceRoom } from "../device/rooms";
import { openOwnerKeyDialog, roomKeyJson, shouldShowOwnerKeyReminder } from "./owner-key";
import { TEST_ROOM } from "../testutil/fakes";

const HOST = "http://localhost:8080";
const OWNER_LINK = `${HOST}/r/${TEST_ROOM}#k=${"A".repeat(43)}&t=${"B".repeat(43)}`;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function rec(over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId: TEST_ROOM,
    host: HOST,
    link: OWNER_LINK,
    role: "owner",
    name: "Alpha",
    memberId: "BBBBBBBBBBB",
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1,
    lastOpenedAt: 2,
    ...over,
  };
}

describe("roomKeyJson", () => {
  it("has exactly the v2 shape, 2-space indented with a trailing newline", () => {
    const json = roomKeyJson({ host: HOST, roomId: TEST_ROOM, ownerLink: OWNER_LINK });
    expect(json.endsWith("}\n")).toBe(true);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["host", "kanished", "owner", "roomId"]);
    expect(parsed.kanished).toBe(2);
    expect(parsed.host).toBe(HOST);
    expect(parsed.roomId).toBe(TEST_ROOM);
    expect(parsed.owner).toBe(OWNER_LINK);
    expect(json).toContain('\n  "kanished": 2,');
  });
});

describe("shouldShowOwnerKeyReminder", () => {
  it("owner without saved key and without dismissal → true; each flag alone → false; non-owner → false; no record (storage blocked) → true unless dismissed in-page", () => {
    expect(shouldShowOwnerKeyReminder("owner", rec(), false)).toBe(true);
    expect(shouldShowOwnerKeyReminder("owner", rec({ ownerKeySaved: true }), false)).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec({ ownerKeyReminderOff: true }), false)).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec(), true)).toBe(false);
    expect(shouldShowOwnerKeyReminder("edit", rec({ role: "edit" }), false)).toBe(false);
    expect(shouldShowOwnerKeyReminder("view", rec({ role: "view" }), false)).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", null, false)).toBe(true);
    expect(shouldShowOwnerKeyReminder("owner", null, true)).toBe(false);
  });
});

describe("openOwnerKeyDialog", () => {
  afterEach(() => {
    (document.querySelector(".dialog-cancel") as HTMLElement | null)?.click();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("copy success calls onSaved once; QR shown calls it once; download calls it once; repeat actions do not re-fire", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
    const onSaved = vi.fn();
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: OWNER_LINK, host: HOST, roomId: TEST_ROOM, onSaved });
    await flush();
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Owner key");
    expect(document.querySelector(".dialog-warning")?.textContent).toBe(
      "If you lose the owner key, nobody can recover it.",
    );
    // Only what the owner can do today: export, delete and the inactivity timer arrive later (P2-FIX-22).
    const text = document.querySelector(".owner-key-dialog")?.textContent ?? "";
    expect(text).toContain("This key makes you the owner of “Alpha”: you can share it and reset its links.");
    expect(text).not.toMatch(/export|delete|inactivity/i);

    (document.querySelector(".owner-key-copy") as HTMLElement).click();
    await flush();
    expect(onSaved).toHaveBeenCalledTimes(1);
    (document.querySelector(".owner-key-copy") as HTMLElement).click(); // already saved → no re-fire
    await flush();
    expect(onSaved).toHaveBeenCalledTimes(1);

    // No code yet: nothing says "Scan…" (P2-FIX-37).
    expect(text).not.toContain("Scan to open");
    expect(document.querySelector(".share-qr-note")).toBeNull();

    (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    expect(document.querySelector(".owner-key-dialog .share-qr svg")).not.toBeNull();
    expect(document.querySelector(".owner-key-dialog .hint")?.textContent).toBe("Scan to open this room as owner on your phone");
    expect(onSaved).toHaveBeenCalledTimes(1); // already saved by the copy

    (document.querySelector(".owner-key-download") as HTMLElement).click();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("the Scan line belongs to the code: it shows and hides with it, once (P2-FIX-37)", () => {
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: OWNER_LINK, host: HOST, roomId: TEST_ROOM, onSaved: vi.fn() });
    const toggle = document.querySelector(".owner-key-qr-toggle") as HTMLElement;
    const box = document.querySelector(".owner-key-dialog .share-qr") as HTMLElement;
    expect(box.querySelector(".share-qr-note")).toBeNull();
    toggle.click();
    expect(box.querySelector(".share-qr-note")?.textContent).toBe("Scan to open this room as owner on your phone");
    expect(box.style.display).not.toBe("none");
    toggle.click(); // hidden: the line is inside the hidden box
    expect(box.style.display).toBe("none");
    expect(document.querySelectorAll(".owner-key-dialog .share-qr-note").length).toBeLessThanOrEqual(1);
    toggle.click();
    expect(box.style.display).not.toBe("none");
    expect(box.querySelectorAll(".share-qr-note").length).toBe(1);
    expect(box.querySelectorAll("svg").length).toBe(1);
  });

  it("QR shown alone calls onSaved exactly once even when toggled repeatedly", async () => {
    const onSaved = vi.fn();
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: OWNER_LINK, host: HOST, roomId: TEST_ROOM, onSaved });
    (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    (document.querySelector(".owner-key-qr-toggle") as HTMLElement).click();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("copy failure shows 'Press Ctrl+C to copy.' and does not call onSaved", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    const onSaved = vi.fn();
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: OWNER_LINK, host: HOST, roomId: TEST_ROOM, onSaved });
    (document.querySelector(".owner-key-copy") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".share-copy-note")?.textContent).toBe("Press Ctrl+C to copy.");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it.each(["refused", "missing"])("a %s clipboard shows the owner link, focused and selected, so Ctrl+C copies it", async (how) => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: how === "missing" ? undefined : { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const onSaved = vi.fn();
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: OWNER_LINK, host: HOST, roomId: TEST_ROOM, onSaved });
    const field = document.querySelector(".owner-key-link") as HTMLInputElement;
    expect(field.hidden).toBe(true); // the key is not on screen until it has to be
    expect(field.value).toBe("");
    (document.querySelector(".owner-key-copy") as HTMLElement).click();
    await flush();
    expect(field.hidden).toBe(false);
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(OWNER_LINK);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, OWNER_LINK.length]);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
