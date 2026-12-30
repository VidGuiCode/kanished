import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreatedRoom } from "../room/create";

// Mock the creator so no network/crypto happens; the view tests drive run().
const runMock = vi.fn();
vi.mock("../room/create", () => {
  class MockCreator {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
    run = runMock;
  }
  return { RoomCreator: MockCreator };
});
// Mock the room view: the start page hands the created room to showCreatedRoom (P2-03, no key card).
const { showCreatedRoomMock } = vi.hoisted(() => ({ showCreatedRoomMock: vi.fn() }));
vi.mock("./room", () => ({ showCreatedRoom: showCreatedRoomMock }));

import { ApiError } from "../api/client";
import { noteChange } from "../device/code";
import { saveRoom } from "../device/rooms";
import { formatCode, newCode } from "../crypto/code";
import { formatLink } from "../crypto/link";
import { waitUntil } from "../testutil/wait";
import { renderStartView } from "./start";

function fill(root: HTMLElement, room: string, name: string): { form: HTMLFormElement; submit: HTMLButtonElement } {
  const roomInput = root.querySelector<HTMLInputElement>("#room-name");
  const nameInput = root.querySelector<HTMLInputElement>("#display-name");
  const form = root.querySelector<HTMLFormElement>("form");
  const submit = root.querySelector<HTMLButtonElement>("button[type=submit]");
  if (roomInput === null || nameInput === null || form === null || submit === null) throw new Error("form not rendered");
  roomInput.value = room;
  nameInput.value = name;
  return { form, submit };
}

// jsdom does not fire submit on button.click(); dispatch it on the form.
function submitForm(root: HTMLElement): void {
  root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("renderStartView", () => {
  afterEach(() => {
    runMock.mockReset();
    showCreatedRoomMock.mockReset();
    document.body.replaceChildren();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  // layout stubs matchMedia; change(phone) is a turned phone or a resized window.
  function layout(phone: boolean): { change: (phone: boolean) => void } {
    const listeners = new Set<(ev: { matches: boolean }) => void>();
    vi.stubGlobal("matchMedia", () => ({
      matches: phone,
      addEventListener: (_: string, cb: (ev: { matches: boolean }) => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: (ev: { matches: boolean }) => void) => listeners.delete(cb),
    }));
    return { change: (matches) => listeners.forEach((cb) => cb({ matches })) };
  }

  function rememberRoom(): void {
    const roomId = "AAAAAAAAAAAAAAAAAAAAAA";
    const link = formatLink({ host: location.origin, roomId, key: new Uint8Array(32).fill(7), secret: new Uint8Array(32).fill(9) });
    saveRoom({
      roomId, host: location.origin, link, role: "owner", name: "Alpha", memberId: "BBBBBBBBBBB", memberName: "Ana",
      joined: true, ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1000, lastOpenedAt: 2000,
    });
  }

  // order is what stands under the introduction, from the top.
  const order = (root: HTMLElement): string[] =>
    Array.from(root.querySelectorAll("form, .device-rooms")).map((el) => (el.tagName === "FORM" ? "form" : "rooms"));

  it("a phone opens the page without the keyboard, with the rooms of this device above the form (P2-FIX-54)", () => {
    const { change } = layout(true);
    rememberRoom();
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    expect(document.activeElement).toBe(document.body);
    expect(order(root)).toEqual(["rooms", "form"]);
    change(false);
    expect(order(root)).toEqual(["form", "rooms"]);
    change(true);
    expect(order(root)).toEqual(["rooms", "form"]);
  });

  it("on a phone the first board that a sync brings goes above the form, and what is being typed stays (P3-21)", () => {
    layout(true);
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    expect(order(root)).toEqual(["form", "rooms"]);
    const input = root.querySelector("#room-name") as HTMLInputElement;
    input.focus();
    input.value = "Kü";
    rememberRoom();
    noteChange();
    expect(order(root)).toEqual(["rooms", "form"]);
    expect([root.querySelectorAll(".device-rooms-item").length, document.activeElement, input.value]).toEqual([1, input, "Kü"]);
  });

  it("on a phone the form is first again when the last room is removed from the list (P2-FIX-54)", async () => {
    layout(true);
    rememberRoom();
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    root.querySelector<HTMLElement>(".device-rooms-remove")!.click();
    document.querySelector<HTMLElement>(".dialog-confirm")!.click();
    await vi.waitFor(() => expect(root.querySelector(".device-rooms-item")).toBeNull());
    expect(order(root)).toEqual(["form", "rooms"]);
  });

  it("a phone without rooms and a desktop with rooms keep the form first (P2-FIX-54)", () => {
    layout(true);
    const first = document.createElement("div");
    renderStartView(first);
    expect(order(first)).toEqual(["form", "rooms"]);
    layout(false);
    rememberRoom();
    const second = document.createElement("div");
    renderStartView(second);
    expect(order(second)).toEqual(["form", "rooms"]);
  });

  it("renders the heading, the explainer paragraph and the form", () => {
    const root = document.createElement("div");
    renderStartView(root);
    expect(root.querySelector(".start-brand svg.brand-mark")).not.toBeNull();
    expect(root.querySelector("h1")?.textContent).toBe("Kanished");
    expect(root.querySelector("p")?.textContent).toContain("encrypted in your browser");
    expect(root.querySelector("p")?.textContent).toContain("Each room has one kanban board");
    expect(root.querySelector("p")?.textContent).toContain("The server can read it while a connected web AI app works on it");
    expect(root.querySelector("form.start-form")).not.toBeNull();
    expect(root.querySelector("button[type=submit]")?.textContent).toBe("Create room");
    expect(root.querySelector(".hint")?.textContent).toBe("Shown to people you share the room with.");
  });

  it("fills in the name that was used last in this browser (P3-FIX-11)", () => {
    const name = (): string | undefined => {
      const root = document.createElement("div");
      renderStartView(root);
      return root.querySelector<HTMLInputElement>("#display-name")?.value;
    };
    expect(name()).toBe("");
    rememberRoom();
    expect(name()).toBe("Ana");
  });

  it("the cursor starts in Room name (P2-FIX-37)", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    expect(document.activeElement).toBe(root.querySelector("#room-name"));
  });

  it("shows inline messages and focuses the first invalid field on empty submit", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    fill(root, "\u200b", "\u2060");
    submitForm(root);
    expect(root.querySelector("#room-name-error")?.textContent).toBe("Please enter a room name.");
    expect(root.querySelector("#display-name-error")?.textContent).toBe("Please enter your name.");
    expect(document.activeElement).toBe(root.querySelector("#room-name"));
    expect(runMock).not.toHaveBeenCalled();
  });

  it("rejects a too-long room name (code points) and trims before checking empty", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderStartView(root);
    fill(root, "x".repeat(101), "Ana");
    submitForm(root);
    expect(root.querySelector("#room-name-error")?.textContent).toBe("The room name is too long.");
    fill(root, "   ", "Ana");
    submitForm(root);
    expect(root.querySelector("#room-name-error")?.textContent).toBe("Please enter a room name.");
    expect(runMock).not.toHaveBeenCalled();
  });

  it("renders the rooms-on-this-device section below the form", () => {
    const root = document.createElement("div");
    renderStartView(root);
    const section = root.querySelector(".device-rooms");
    expect(section?.querySelector("h2")?.textContent).toBe("Rooms on this device");
    expect(section?.textContent).toContain("No rooms on this device yet");
  });

  it("disables the button while creating and shows the board at once on success (no key card)", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    const created = { roomId: "r00000000000000000AAAA", links: { owner: "o", edit: "e", view: "v" }, ownerLink: { host: "http://x", roomId: "r00000000000000000AAAA" }, session: {}, saved: true } as unknown as CreatedRoom;
    runMock.mockResolvedValue(created);
    const { submit } = fill(root, "Uni project", "Ana");
    submitForm(root);
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe("Creating…");
    await flush();
    expect(runMock).toHaveBeenCalledTimes(1);
    // P2-03: the created room goes straight to showCreatedRoom; no key card is rendered.
    expect(showCreatedRoomMock).toHaveBeenCalledTimes(1);
    expect(showCreatedRoomMock.mock.calls[0]?.[0]).toBe(root);
    expect(showCreatedRoomMock.mock.calls[0]?.[1]).toBe(created);
    expect(root.querySelector(".keycard-row")).toBeNull();
  });

  it("resubmitting the same room resumes once, but changed inputs start a new room", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    runMock.mockRejectedValue(new Error("offline"));
    fill(root, "First", "Sam");
    submitForm(root);
    submitForm(root);
    await flush();
    expect(runMock).toHaveBeenCalledTimes(1);
    submitForm(root);
    await flush();
    expect(runMock.mock.contexts[1]).toBe(runMock.mock.contexts[0]);
    fill(root, "Another", "Sam");
    submitForm(root);
    await flush();
    expect(runMock.mock.contexts[2]).not.toBe(runMock.mock.contexts[0]);
  });

  it("shows the plain-words error with Try again, and the same creator resumes", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    runMock.mockRejectedValueOnce(new Error("secret xyz"));
    const created = { roomId: "r00000000000000000AAAA", links: { owner: "o", edit: "e", view: "v" }, ownerLink: { host: "http://x" }, session: {}, saved: true } as unknown as CreatedRoom;
    runMock.mockResolvedValueOnce(created);
    const { submit } = fill(root, "Uni", "Ana");
    submitForm(root);
    await flush();
    const alert = root.querySelector(".state-error");
    expect(alert?.textContent).toContain("Something went wrong.");
    expect(alert?.textContent).not.toContain("secret xyz");
    expect(submit.disabled).toBe(false);
    // "Create room" stays the form's one filled button: the retry is secondary (P2-FIX-28).
    expect(alert?.querySelector("button")?.className).toBe("secondary-button");
    expect(submit.className).toBe("");
    (alert?.querySelector("button") as HTMLElement).click();
    await flush();
    expect(runMock).toHaveBeenCalledTimes(2); // same creator instance → resumes
    expect(showCreatedRoomMock).toHaveBeenCalledTimes(1);
  });

  it("a retry that fails too keeps the Try again button and gives the form back (P2-REVIEW)", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    runMock.mockRejectedValueOnce(new Error("secret xyz"));
    runMock.mockRejectedValueOnce(new Error("still down"));
    const created = { roomId: "r00000000000000000AAAA", links: { owner: "o", edit: "e", view: "v" }, ownerLink: { host: "http://x" }, session: {}, saved: true } as unknown as CreatedRoom;
    runMock.mockResolvedValueOnce(created);
    const { submit } = fill(root, "Uni", "Ana");
    submitForm(root);
    await flush();
    expect(runMock).toHaveBeenCalledTimes(1);

    (root.querySelector(".state-error button") as HTMLElement).click();
    await flush();
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(showCreatedRoomMock).not.toHaveBeenCalled();

    // The second failure keeps a live Try again in the error box instead of a dead message.
    const alert = root.querySelector(".state-error") as HTMLElement;
    expect(alert.textContent).toContain("Something went wrong.");
    const retry = alert.querySelector("button") as HTMLElement;
    expect(retry.textContent).toBe("Try again");
    expect(submit.disabled).toBe(false); // the form is usable again
    expect(submit.textContent).toBe("Create room");

    retry.click(); // and the button still retries: this one succeeds
    await flush();
    expect(runMock).toHaveBeenCalledTimes(3);
    expect(showCreatedRoomMock).toHaveBeenCalledTimes(1);
  });

  describe("room creation password (P3-14)", () => {
    const NEEDED = "This server needs a password to create rooms. Ask the server's operator for it.";
    const WRONG = "The room creation password is not correct.";
    const created = { roomId: "r00000000000000000AAAA", links: { owner: "o", edit: "e", view: "v" }, ownerLink: { host: "http://x" }, session: {}, saved: true } as unknown as CreatedRoom;
    const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
    const pwInput = () => document.querySelector<HTMLInputElement>("#create-password");
    const button = (label: string) =>
      Array.from(dialog()?.querySelectorAll("button") ?? []).find((b) => b.textContent === label) as HTMLButtonElement;

    async function openWith403(): Promise<HTMLElement> {
      const root = document.createElement("div");
      document.body.append(root);
      renderStartView(root);
      runMock.mockRejectedValueOnce(new ApiError(403, "create_password_required", NEEDED));
      fill(root, "Uni", "Ana");
      submitForm(root);
      await flush();
      return root;
    }

    it("a 403 opens the Password needed dialog with the server's message and a password field", async () => {
      const root = await openWith403();
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(runMock.mock.calls[0]?.[0]).toBeUndefined(); // the first try sends no password
      const d = dialog();
      expect(d?.querySelector("h2")?.textContent).toBe("Password needed");
      expect(d?.textContent).toContain(NEEDED);
      const input = pwInput();
      expect(input?.type).toBe("password");
      expect(input?.getAttribute("autocomplete")).toBe("new-password"); // not the saved personal code (P3-21)
      expect(d?.querySelector("label[for=create-password]")?.textContent).toBe("Room creation password");
      expect(document.activeElement).toBe(input);
      expect(button("Create room").className).toBe("dialog-confirm");
      expect(button("Cancel").className).toBe("dialog-cancel");
      // The form behind it is usable again and shows no error box.
      expect(root.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(false);
      expect((root.querySelector(".state-error") as HTMLElement).style.display).toBe("none");
    });

    it("a wrong password shows the message, clears the field and keeps the dialog; the right one opens the board", async () => {
      const root = await openWith403();
      runMock.mockRejectedValueOnce(new ApiError(403, "create_password_required", WRONG));
      (pwInput() as HTMLInputElement).value = "wrong";
      button("Create room").click();
      await flush();
      expect(runMock).toHaveBeenCalledTimes(2);
      expect(runMock.mock.calls[1]?.[0]).toBe("wrong");
      expect(dialog()).not.toBeNull();
      expect(document.querySelector("#create-password-error")?.textContent).toBe(WRONG);
      expect(pwInput()?.value).toBe("");
      expect(pwInput()?.getAttribute("aria-invalid")).toBe("true");
      expect(showCreatedRoomMock).not.toHaveBeenCalled();

      runMock.mockResolvedValueOnce(created);
      const input = pwInput() as HTMLInputElement;
      input.value = " пароль-🔑";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flush();
      expect(runMock).toHaveBeenCalledTimes(3);
      expect(runMock.mock.calls[2]?.[0]).toBe(" пароль-🔑"); // exact value, not trimmed
      expect(dialog()).toBeNull();
      expect(showCreatedRoomMock).toHaveBeenCalledTimes(1);
      expect(showCreatedRoomMock.mock.calls[0]?.[0]).toBe(root);
      // Nothing about the password is kept in browser storage or the URL.
      for (const store of [localStorage, sessionStorage]) {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i) ?? "";
          expect(key + (store.getItem(key) ?? "")).not.toContain("пароль");
        }
      }
      expect(location.href).not.toContain("пароль");
      // No input element keeps the value either (an input's value is not in the text content).
      for (const el of Array.from(document.querySelectorAll("input"))) expect(el.value).not.toContain("пароль");
    });

    it("Cancel closes the dialog without a request and gives the start page back", async () => {
      const root = await openWith403();
      (pwInput() as HTMLInputElement).value = "typed";
      button("Cancel").click();
      await flush();
      expect(dialog()).toBeNull();
      expect(runMock).toHaveBeenCalledTimes(1);
      const submit = root.querySelector<HTMLButtonElement>("form button[type=submit]") as HTMLButtonElement;
      expect(submit.disabled).toBe(false);
      expect(submit.textContent).toBe("Create room");
      expect(document.activeElement).toBe(submit);
      // Creating again asks again.
      runMock.mockRejectedValueOnce(new ApiError(403, "create_password_required", NEEDED));
      submitForm(root);
      await flush();
      expect(dialog()?.textContent).toContain(NEEDED);
    });

    it("the personal code is never sent as the password, however it is written (P3-21)", async () => {
      await openWith403();
      const code = await formatCode(newCode());
      for (const text of [code, code.toLowerCase().replaceAll("-", " "), `${location.origin}/my-boards#c=${code}`]) {
        const input = pwInput() as HTMLInputElement;
        input.value = text;
        button("Create room").click();
        await waitUntil(() => !button("Create room").disabled, "the answer of the dialog");
        expect(document.querySelector("#create-password-error")?.textContent).toBe("This is your personal code. This server asks for its own password.");
        expect([input.value, input.getAttribute("aria-invalid"), document.activeElement === input]).toEqual(["", "true", true]);
      }
      expect(runMock).toHaveBeenCalledTimes(1);

      // A password that only looks like a code is one.
      runMock.mockResolvedValueOnce(created);
      const typo = code.slice(0, -1) + (code.endsWith("0") ? "1" : "0");
      (pwInput() as HTMLInputElement).value = typo;
      button("Create room").click();
      await waitUntil(() => dialog() === null, "the room");
      expect(runMock.mock.calls[1]?.[0]).toBe(typo);
    });

    it("a dialog that is closed while its text is checked sends nothing (P3-21)", async () => {
      await openWith403();
      (pwInput() as HTMLInputElement).value = "7K3M9QTXABCD00115678WXYZ12FG";
      const create = button("Create room");
      create.click();
      expect(create.disabled).toBe(true);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dialog()).toBeNull();
      await waitUntil(() => !create.disabled, "the end of the check");
      expect(runMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["right", "shows the board"],
      ["wrong", "asks no more and shows no error"],
    ])("a dialog that is closed while the server checks a %s password %s", async (kind) => {
      const root = await openWith403();
      let answer = (): void => {};
      runMock.mockReturnValueOnce(new Promise((resolve, reject) => {
        answer = () => (kind === "right" ? resolve(created) : reject(new ApiError(403, "create_password_required", WRONG)));
      }));
      (pwInput() as HTMLInputElement).value = "pw";
      button("Create room").click();
      await waitUntil(() => runMock.mock.calls.length === 2, "the request");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      answer();
      await flush();
      await new Promise((r) => requestAnimationFrame(r)); // when a screen reader would be told
      expect(dialog()).toBeNull();
      expect(showCreatedRoomMock).toHaveBeenCalledTimes(kind === "right" ? 1 : 0);
      expect(document.body.textContent).not.toContain(WRONG);
      expect((root.querySelector(".state-error") as HTMLElement).style.display).toBe("none");
      // The form works on.
      submitForm(root);
      await flush();
      expect(runMock).toHaveBeenCalledTimes(3);
    });

    it("a form that is sent again while the question is open does not start a second request", async () => {
      const root = await openWith403();
      submitForm(root);
      await flush();
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    });

    it("a network error after the password closes the dialog and shows Try again", async () => {
      const root = await openWith403();
      runMock.mockRejectedValueOnce(new ApiError(0, "network", "network request failed"));
      (pwInput() as HTMLInputElement).value = "pw";
      button("Create room").click();
      await flush();
      expect(dialog()).toBeNull();
      const alert = root.querySelector(".state-error") as HTMLElement;
      expect(alert.textContent).toContain("Cannot reach the server.");
      expect(alert.querySelector("button")?.textContent).toBe("Try again");
    });
  });

  it("shows the daily wait and keeps the retry action if the next response lacks a message", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    const wait = "Too many rooms were created from your network today. Try again in 24 hours.";
    runMock.mockRejectedValueOnce(new ApiError(429, "rate_limited", wait));
    runMock.mockRejectedValueOnce(new ApiError(429, "rate_limited", ""));
    fill(root, "Uni", "Ana");
    submitForm(root);
    await flush();
    const alert = root.querySelector(".state-error") as HTMLElement;
    expect(alert.textContent).toBe(wait + "Try again");
    (alert.querySelector("button") as HTMLElement).click();
    await flush();
    expect(alert.textContent).toBe("Too many requests. Please wait a moment and try again.Try again");
    expect(runMock).toHaveBeenCalledTimes(2);
  });

  it("shows the server's sentence for the room and storage caps, with Try again (P3-15)", async () => {
    const root = document.createElement("div");
    renderStartView(root);
    const limit = "This server has reached its limit of 2 rooms. Try again later or ask the server's operator.";
    const full = "This server's storage is full. Try again later or ask the server's operator.";
    runMock.mockRejectedValueOnce(new ApiError(403, "room_limit_reached", limit));
    runMock.mockRejectedValueOnce(new ApiError(507, "storage_full", full));
    runMock.mockRejectedValueOnce(new ApiError(507, "storage_full", ""));
    fill(root, "Uni", "Ana");
    submitForm(root);
    await flush();
    const alert = root.querySelector(".state-error") as HTMLElement;
    expect(alert.textContent).toBe(limit + "Try again");
    (alert.querySelector("button") as HTMLElement).click();
    await flush();
    expect((root.querySelector(".state-error") as HTMLElement).textContent).toBe(full + "Try again");
    (root.querySelector(".state-error button") as HTMLElement).click();
    await flush();
    // Without a server sentence the app's own text is shown.
    expect((root.querySelector(".state-error") as HTMLElement).textContent).toBe(
      "The server's storage is full. Your change was not saved.Try again",
    );
    expect(runMock).toHaveBeenCalledTimes(3);
  });
});
