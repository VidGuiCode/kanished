import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import type { CodeState } from "../device/my-boards";
import { saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { openOwnerKeyDialog, roomKeyJson, shouldShowOwnerKeyReminder } from "./owner-key";
import { TEST_ROOM } from "../testutil/fakes";

const m = vi.hoisted(() => ({ state: {} as Partial<CodeState>, kept: "no", only: false, openSaveCode: vi.fn() }));
vi.mock("../device/my-boards", () => ({ codeState: () => m.state, boardKept: () => m.kept, isOnlyHere: () => m.only }));
vi.mock("./save-code", () => ({ openSaveCode: m.openSaveCode }));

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
  it("owner without saved key and without dismissal → true; each flag alone → false; non-owner → false; no record (storage blocked) → true unless dismissed in-page; a saved code that keeps the board, now or with the next sync → false (P3-21)", () => {
    expect(shouldShowOwnerKeyReminder("owner", rec(), false, "no")).toBe(true);
    expect(shouldShowOwnerKeyReminder("owner", rec({ ownerKeySaved: true }), false, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec({ ownerKeyReminderOff: true }), false, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec(), true, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("edit", rec({ role: "edit" }), false, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("view", rec({ role: "view" }), false, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", null, false, "no")).toBe(true);
    expect(shouldShowOwnerKeyReminder("owner", null, true, "no")).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec(), false, "yes")).toBe(false);
    expect(shouldShowOwnerKeyReminder("owner", rec(), false, "soon")).toBe(false);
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
    expect(document.querySelector(".owner-key-dialog .share-qr svg")?.getAttribute("aria-label")).toBe("QR code of the owner link");
    expect(document.querySelector(".owner-key-dialog .hint")?.textContent).toBe("Scan to open this room as owner on your phone");
    expect(onSaved).toHaveBeenCalledTimes(1); // already saved by the copy

    (document.querySelector(".owner-key-download") as HTMLElement).click();
    expect(document.querySelector(".owner-key-download")?.textContent).toBe("Downloaded");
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

describe("the personal code in the owner-key dialog (P3-21)", () => {
  const OFF = { state: "off", saved: false, problem: null } as const;
  const ONE = "Save one code for all your boards";
  const THIS = "Save your personal code";
  const linkOf = (host: string): string => formatLink({ host, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) });
  const link = linkOf(location.origin);
  const text = (): string => document.querySelector(".owner-key-dialog")?.textContent ?? "";
  const offer = (): HTMLButtonElement | null => document.querySelector(".owner-key-code");
  const open = (onCodeClosed?: () => void): void =>
    openOwnerKeyDialog({ roomName: "Alpha", ownerLink: link, host: location.origin, roomId: TEST_ROOM, onSaved: vi.fn(), onCodeClosed });

  beforeEach(() => {
    Object.assign(m, { state: OFF, kept: "no", only: false });
    m.openSaveCode.mockReset();
    saveRoom(rec({ host: location.origin, link }));
  });
  afterEach(() => {
    (document.querySelector(".dialog-cancel") as HTMLElement | null)?.click();
    document.body.replaceChildren();
    localStorage.clear();
  });

  it.each<[string, object, string]>([
    ["no code", { state: OFF }, ONE],
    ["a first code that was refused", { state: { ...OFF, problem: { code: "rate_limited", message: "" } } }, ONE],
    ["a code that nobody saved", { state: { ...OFF, state: "on" } }, THIS],
    ["a first code that is being saved", { state: { ...OFF, state: "pending" } }, THIS],
    ["a saved code", { state: { ...OFF, state: "on", saved: true }, kept: "yes" }, ""],
    ["a board that stays only here", { state: { ...OFF, state: "on" }, only: true }, ""],
    ["a list that has ended", { state: { ...OFF, state: "ended" } }, ""],
    ["a list of a newer version", { state: { ...OFF, problem: { code: "list_newer", message: "" } } }, ""],
    ["a browser that saves nothing", { state: { ...OFF, problem: { code: "code_storage", message: "" } } }, ""],
  ])("%s", (_, given, label) => {
    Object.assign(m, given);
    open();
    expect(offer()?.textContent ?? "").toBe(label);
    // The offer is first, and it is the one filled button.
    expect(document.activeElement).toBe(label === "" ? document.querySelector(".dialog-cancel") : offer());
    expect(document.querySelector(".owner-key-or")?.textContent ?? "").toBe(label === "" ? "" : "Or save only this board");
  });

  it("offers no code for a room that this browser does not remember, or that is on another server", () => {
    localStorage.clear();
    open();
    expect(offer()).toBeNull();
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    saveRoom(rec({ host: "https://other.example.com", link: linkOf("https://other.example.com") }));
    open();
    expect(offer()).toBeNull();
  });

  it("the offer closes this dialog and opens the one of the code", () => {
    const closed = vi.fn();
    open(closed);
    offer()?.click();
    expect(document.querySelector(".dialog")).toBeNull();
    expect(m.openSaveCode).toHaveBeenCalledWith({ onClosed: closed });
  });

  it("says that the code keeps the key only when the list has it", () => {
    m.kept = "yes";
    m.state = { ...OFF, state: "on", saved: true };
    open();
    expect(text()).toContain("Your personal code keeps this key too.");
    expect(text()).not.toContain("It is stored only in this browser.");
    expect(document.querySelector(".dialog-warning")?.textContent).toBe("If you lose both this key and your personal code, nobody can recover it.");
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    m.kept = "soon"; // not there yet
    open();
    expect(text()).toContain("It is stored only in this browser.");
    expect(document.querySelector(".dialog-warning")?.textContent).toBe("If you lose the owner key, nobody can recover it.");
  });
});
