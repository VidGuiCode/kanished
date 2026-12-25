// The start page (FR-UI-01): room name + display name → "Create room" → the board at once (P2-03,
// no key card), plus "Rooms on this device" below the form (on a phone above it, P2-FIX-54). A server with a room creation password
// answers 403 create_password_required; the page then asks for it in a dialog (FR-LIMIT-05).
import { ApiError } from "../api/client";
import { errorCode, messageFor } from "../api/messages";
import { codePoints, trimName } from "../model/validate";
import { navigate } from "../router";
import { RoomCreator } from "../room/create";
import type { CreatedRoom } from "../room/create";
import { clear, h, textButton } from "../ui/dom";
import { announceAlert } from "../ui/announce";
import { renderBrandMark } from "../ui/brand";
import { openField } from "../ui/dialog";
import { say, submitForm, textField } from "../ui/form";
import { hasTouchKeyboard, isPhoneLayout, onLayoutChange } from "../ui/media";
import { lastName, listRooms } from "../device/rooms";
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
    h("div", "start-brand", renderBrandMark(32), h("h1", {}, "Kanished")),
    h(
      "p",
      "start-lead",
      "A kanban board for one project, shared with people and AI agents. Everything on the board is encrypted in your browser — the server cannot read it.",
    ),
  );

  const roomField = textField("room-name", "Room name", { maxlength: MAX_ROOM_NAME + 20, autocomplete: "off" });
  const nameField = textField("display-name", "Your name", { maxlength: MAX_DISPLAY_NAME + 20, autocomplete: "off" });
  // The name this browser used last. It leaves the field only when the form is sent.
  nameField.input.value = lastName();
  const submit = h("button", { type: "submit" }, "Create room");
  const formError = h("div", { class: "state-error", role: "alert" });
  say(formError, "");

  const form = submitForm(
    "start-form",
    onSubmit,
    roomField.label,
    roomField.input,
    roomField.error,
    nameField.label,
    nameField.input,
    h("p", "hint", "Shown to people you share the room with."),
    nameField.error,
    submit,
    formError,
  );
  root.append(form);
  // The cursor starts in "Room name" (P2-FIX-37): creating a room needs no click first. Not on a
  // phone, where the focus opens the keyboard over the page (P2-FIX-54).
  if (!hasTouchKeyboard()) roomField.input.focus();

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
    const room = trimName(roomField.input.value);
    const name = trimName(nameField.input.value);
    const noRoom = room === "" ? "Please enter a room name." : codePoints(room) > MAX_ROOM_NAME ? "The room name is too long." : "";
    const noName = name === "" ? "Please enter your name." : codePoints(name) > MAX_DISPLAY_NAME ? "Your name is too long." : "";
    roomField.show(noRoom);
    nameField.show(noName);
    if (noRoom !== "" || noName !== "") {
      (noRoom !== "" ? roomField : nameField).input.focus();
      return;
    }

    say(formError, "");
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
      say(formError, "");
      setBusy(true);
      void attempt(creator);
    });
    say(formError, createErrorText(err));
    formError.append(retry);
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
  const id = "create-password";
  const input = h("input", { type: "password", id, autocomplete: "new-password" });
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    input.value = "";
    onClosed();
  };
  const wrong = (text: string): void => {
    input.value = "";
    dialog.refuse(text);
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
    dialog.lock(true);
    void send(input.value).finally(() => {
      busy = false;
      dialog.lock(false);
    });
  };
  // A plain error line: the message is spoken once through announceAlert (P2-FIX-24).
  const dialog = openField({ title: "Password needed", lead: h("p", {}, message), label: "Room creation password", input, confirmLabel: "Create room", submit, onCancel: finish });
  const close = (): void => {
    dialog.close();
    finish();
  };
  return { wrong, close };
}
