// The start page (FR-UI-01): room name + display name → "Create room" → the board at once (P2-03,
// no key card), plus "Rooms on this device" below the form (on a phone above it, P2-FIX-54). A server with a room creation password
// answers 403 create_password_required; the page then asks for it in a dialog (FR-LIMIT-05).
import { ApiError } from "../api/client";
import { errorCode, messageFor } from "../api/messages";
import { codePoints, trimAscii } from "../model/validate";
import { navigate } from "../router";
import { RoomCreator } from "../room/create";
import type { CreatedRoom } from "../room/create";
import { clear, h, textButton } from "../ui/dom";
import { onEnter } from "../ui/keys";
import { announceAlert } from "../ui/announce";
import { renderBrandMark } from "../ui/brand";
import { openDialog } from "../ui/dialog";
import { hasTouchKeyboard, isPhoneLayout, onLayoutChange } from "../ui/media";
import { listRooms } from "../device/rooms";
import { isPersonalCode } from "./code-text";
import { renderDeviceRooms } from "./device-rooms";
import { showCreatedRoom } from "./room";

const MAX_ROOM_NAME = 100; // code points (PROTOCOL.md §4.3)
const MAX_DISPLAY_NAME = 40;
const NOT_THE_CODE = "This is your personal code. This server asks for its own password.";

// renderStartView renders the start page with the create-room form into root.
export function renderStartView(root: HTMLElement): void {
  clear(root);
  root.append(
    h("div", { class: "start-brand" }, renderBrandMark(32), h("h1", {}, "Kanished")),
    h(
      "p",
      { class: "start-lead" },
      "A kanban board for one project, shared with people and AI agents. Everything on the board is encrypted in your browser — the server cannot read it.",
    ),
  );

  const roomName = h("input", {
    id: "room-name",
    type: "text",
    maxlength: String(MAX_ROOM_NAME + 20),
    autocomplete: "off",
  });
  const nameErr = h("p", { class: "field-error", id: "room-name-error", role: "alert" });
  nameErr.style.display = "none";
  const displayName = h("input", {
    id: "display-name",
    type: "text",
    maxlength: String(MAX_DISPLAY_NAME + 20),
    autocomplete: "off",
  });
  const displayErr = h("p", { class: "field-error", id: "display-name-error", role: "alert" });
  displayErr.style.display = "none";
  roomName.setAttribute("aria-describedby", "room-name-error");
  displayName.setAttribute("aria-describedby", "display-name-error");
  const submit = h("button", { type: "submit" }, "Create room");
  const formError = h("div", { class: "state-error", role: "alert" });
  formError.style.display = "none";

  const form = h(
    "form",
    {
      class: "start-form",
      novalidate: true,
      on: {
        submit: (ev) => {
          ev.preventDefault();
          void onSubmit();
        },
      },
    },
    h("label", { for: "room-name" }, "Room name"),
    roomName,
    nameErr,
    h("label", { for: "display-name" }, "Your name"),
    displayName,
    h("p", { class: "hint" }, "Shown to people you share the room with."),
    displayErr,
    submit,
    formError,
  );
  root.append(form);
  // The cursor starts in "Room name" (P2-FIX-37): creating a room needs no click first. Not on a
  // phone, where the focus opens the keyboard over the page (P2-FIX-54).
  if (!hasTouchKeyboard()) roomName.focus();

  // "Rooms on this device" below the create form (P2-03, FR-UI-01). On a phone the form fills the
  // screen, so a list with rooms stands above it: a known room opens with one tap (P2-FIX-54).
  const roomsSlot = h("div", {});
  const placeRooms = (phone: boolean): void => {
    const above = phone && listRooms().length > 0;
    // Only when it changes: a list that is put into the page again loses its focus.
    if (above && form.previousSibling !== roomsSlot) form.before(roomsSlot);
    else if (!above && form.nextSibling !== roomsSlot) form.after(roomsSlot);
  };
  placeRooms(isPhoneLayout());
  // Without its last room the list gives the place above the form back.
  renderDeviceRooms(roomsSlot, { now: () => Date.now(), navigate, onChanged: () => placeRooms(isPhoneLayout()) });
  const stop = onLayoutChange((phone) => {
    if (roomsSlot.isConnected) placeRooms(phone);
    else stop(); // the page is gone
  });

  // A retry with unchanged inputs resumes the same room, even from the main button.
  let pending: { room: string; name: string; creator: RoomCreator } | null = null;
  async function onSubmit(): Promise<void> {
    if (submit.disabled || passwordDialog !== null) return;
    const room = trimAscii(roomName.value);
    const name = trimAscii(displayName.value);
    let firstInvalid: HTMLElement | null = null;
    const setErr = (input: HTMLElement, err: HTMLElement, msg: string | null) => {
      if (msg === null) {
        err.style.display = "none";
        err.textContent = "";
      } else {
        err.style.display = "";
        err.textContent = msg;
        if (firstInvalid === null) firstInvalid = input;
      }
    };
    setErr(roomName, nameErr, room === "" ? "Please enter a room name." : codePoints(room) > MAX_ROOM_NAME ? "The room name is too long." : null);
    setErr(
      displayName,
      displayErr,
      name === "" ? "Please enter your name." : codePoints(name) > MAX_DISPLAY_NAME ? "Your name is too long." : null,
    );
    if (firstInvalid !== null) {
      (firstInvalid as HTMLElement).focus();
      return;
    }

    formError.style.display = "none";
    setBusy(true);
    if (pending === null || pending.room !== room || pending.name !== name) {
      pending = { room, name, creator: new RoomCreator({ roomName: room, displayName: name, origin: location.origin }) };
    }
    await attempt(pending.creator);
  }

  function setBusy(busy: boolean): void {
    submit.disabled = busy;
    submit.textContent = busy ? "Creating…" : "Create room";
  }

  // The open "Password needed" dialog, if any (FR-LIMIT-05).
  let passwordDialog: PasswordDialog | null = null;

  // attempt runs the creator once. createPassword is passed only for this one run: it is never
  // stored (not on the creator, not in browser storage, not in the URL).
  async function attempt(creator: RoomCreator, createPassword?: string): Promise<void> {
    try {
      const created: CreatedRoom = await creator.run(createPassword);
      passwordDialog?.close();
      passwordDialog = null;
      showCreatedRoom(root, created); // the board at once, no key card (P2-03)
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.status === 403 && err.code === "create_password_required") {
        // The server's own sentence says whether the password is missing or wrong.
        const message = err.message !== "" ? err.message : messageFor(err.code);
        if (passwordDialog === null) {
          passwordDialog = openPasswordDialog(message, (password) => attempt(creator, password), () => {
            passwordDialog = null;
          });
        } else {
          passwordDialog.wrong(message);
        }
        return;
      }
      passwordDialog?.close();
      passwordDialog = null;
      showError(creator, err);
    }
  }

  // showError keeps the Try again button: the retry path used to drop it after a second failure,
  // leaving a dead message (P2-REVIEW).
  function showError(creator: RoomCreator, err: unknown): void {
    // Secondary (P2-FIX-28): "Create room" stays the form's one filled button.
    const retry = textButton("Try again", "secondary-button", () => {
      if (submit.disabled || passwordDialog !== null) return;
      formError.style.display = "none";
      setBusy(true);
      void attempt(creator);
    });
    formError.textContent = "";
    formError.append(createErrorText(err), retry);
    formError.style.display = "";
  }
}

// serverTextCodes are the refusals whose server sentence the start page shows as it is: it names
// the server's limit or how long to wait before trying again.
const serverTextCodes = new Set(["room_limit_reached", "storage_full", "rate_limited", "room_full"]);

// createErrorText is the plain-words text of a failed room creation.
function createErrorText(err: unknown): string {
  if (err instanceof ApiError && serverTextCodes.has(err.code) && err.message !== "") return err.message;
  return messageFor(errorCode(err));
}

// PasswordDialog is the open "Password needed" dialog of the start page.
type PasswordDialog = { wrong: (message: string) => void; close: () => void };

// openPasswordDialog asks for the room creation password (FR-LIMIT-05). message is the server's
// sentence. "Create room" calls onSubmit with the exact typed value (no trimming); a wrong password
// comes back through wrong(), which shows the message, clears the field and keeps the dialog open.
// A password manager can fill the personal code here (FR-CODE-03): that is never sent.
// Cancel and Escape close it without a request and call onClosed.
function openPasswordDialog(
  message: string,
  onSubmit: (password: string) => Promise<void>,
  onClosed: () => void,
): PasswordDialog {
  const input = h("input", {
    type: "password",
    id: "create-password",
    class: "dialog-input",
    autocomplete: "new-password",
    "aria-describedby": "create-password-error",
  });
  // Plain text: the message is spoken once through announceAlert (P2-FIX-24).
  const error = h("p", { class: "dialog-error", id: "create-password-error" });
  error.style.display = "none";
  const cancel = h("button", { type: "button", class: "dialog-cancel" }, "Cancel");
  const confirm = h("button", { type: "button", class: "dialog-confirm" }, "Create room");
  const body = h(
    "div",
    { class: "dialog-body" },
    h("p", {}, message),
    h("label", { class: "dialog-label", for: "create-password" }, "Room creation password"),
    input,
    error,
    h("div", { class: "dialog-actions" }, cancel, confirm),
  );
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    input.value = "";
    onClosed();
  };
  const dialog = openDialog("Password needed", body, input, finish);
  const close = (): void => {
    dialog.close();
    finish();
  };
  const wrong = (text: string): void => {
    error.textContent = text;
    error.style.display = "";
    input.value = "";
    input.setAttribute("aria-invalid", "true");
    input.focus();
    announceAlert(text);
  };
  const send = async (password: string): Promise<void> => {
    if (await isPersonalCode(password)) wrong(NOT_THE_CODE);
    else if (!closed) await onSubmit(password);
  };
  let busy = false;
  const submit = (): void => {
    if (busy) return;
    busy = true;
    confirm.disabled = true;
    cancel.disabled = true;
    void send(input.value).finally(() => {
      busy = false;
      confirm.disabled = false;
      cancel.disabled = false;
    });
  };
  cancel.addEventListener("click", close);
  confirm.addEventListener("click", submit);
  onEnter(input, submit);
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
  return { wrong, close };
}
