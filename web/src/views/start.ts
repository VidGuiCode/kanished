// The start page (FR-UI-01): room name + display name → "Create room" → the board at once (P2-03,
// no key card), plus "Rooms on this device" below the form (on a phone above it, P2-FIX-54). A server with a room creation password
// asks for it in a dialog first (create-password.ts).
import { createErrorText, errorCode } from "../api/messages";
import { codePoints, trimName } from "../model/validate";
import { navigate } from "../router";
import { RoomCreator } from "../room/create";
import { clear, h, textButton } from "../ui/dom";
import { renderBrandMark } from "../ui/brand";
import { say, submitForm, textField } from "../ui/form";
import { hasTouchKeyboard, isPhoneLayout, onLayoutChange } from "../ui/media";
import { lastName, listRooms } from "../device/rooms";
import { createRoom, NEEDS_PASSWORD } from "./create-password";
import { renderDeviceRooms } from "./device-rooms";
import { showCreatedRoom } from "./room";

const MAX_ROOM_NAME = 100; // code points (PROTOCOL.md §4.3)
const MAX_DISPLAY_NAME = 40;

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
    if (running) return;
    const room = trimName(roomField.input.value);
    const name = trimName(nameField.input.value);
    const noRoom = !room ? "Please enter a room name." : codePoints(room) > MAX_ROOM_NAME ? "The room name is too long." : "";
    const noName = !name ? "Please enter your name." : codePoints(name) > MAX_DISPLAY_NAME ? "Your name is too long." : "";
    roomField.show(noRoom);
    nameField.show(noName);
    if (noRoom || noName) {
      (noRoom ? roomField : nameField).input.focus();
      return;
    }

    if (!pending || pending.room !== room || pending.name !== name) {
      pending = { room, name, creator: new RoomCreator({ roomName: room, displayName: name, origin: location.origin }) };
    }
    await attempt(pending.creator);
  }

  function setBusy(busy: boolean): void {
    submit.disabled = busy;
    submit.textContent = busy ? "Creating…" : "Create room";
  }

  let running = false;
  async function attempt(creator: RoomCreator): Promise<void> {
    running = true;
    say(formError, "");
    setBusy(true);
    try {
      const created = await createRoom(creator, () => {
        setBusy(false);
        submit.focus(); // it lost the focus while it was off, and gets it back when the question closes
      });
      showCreatedRoom(root, created); // the board at once, no key card (P2-03)
    } catch (err) {
      setBusy(false);
      if (errorCode(err) !== NEEDS_PASSWORD) showError(creator, err); // else the person closed the question
    }
    running = false;
  }

  // showError keeps the Try again button: the retry path used to drop it after a second failure,
  // leaving a dead message (P2-REVIEW).
  function showError(creator: RoomCreator, err: unknown): void {
    // Secondary (P2-FIX-28): "Create room" stays the form's one filled button.
    const retry = textButton("Try again", "secondary-button", () => void attempt(creator));
    say(formError, createErrorText(err));
    formError.append(retry);
  }
}
