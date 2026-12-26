// The owner burns the room (P4-04, FR-BURN-02). One dialog holds both steps, the offer of an export and the name of
// the room as the proof that it is meant: nothing has to be answered twice, and nothing typed is lost on the way.
import { isUnclear } from "../api/client";
import { errorCode, errorText } from "../api/messages";
import { removeRoom, roomTitle } from "../device/rooms";
import { trimName } from "../model/validate";
import type { GoneCode, RoomSession } from "../room/session";
import { openField } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { onEnter } from "../ui/keys";
import { showRefusal } from "../ui/toast";
import { openExportDialog } from "./export";

// plain is a name as a person can type it. Phones and word processors put in signs that a keyboard does not give, or
// that nobody sees: every quotation mark counts as the same one, and so does every dash and every space.
const plain = (name: string): string =>
  name
    .replace(/[\p{Pi}\p{Pf}‚„"`´′″]/gu, "'")
    .replace(/\p{DI}/gu, "")
    .normalize("NFKC")
    .replace(/[\p{Pd}−]/gu, "-")
    .replace(/\s+/g, " ")
    .trim();

const LATE_MS = 60_000; // how long after a request without an answer the burn can still arrive

// openBurnDialog asks the owner and burns the room. The session then ends with the page of a room that is gone.
// warning is what else is lost.
export function openBurnDialog(session: RoomSession, warning: HTMLElement | null = null): void {
  const { api, roomId } = session;
  const name = roomTitle(trimName(session.state.name));
  let sending = false;
  let gone = false; // the page heard that the room is gone, also without an answer to the request
  let unclear = false; // a request got no answer: it can have burned the room

  const end = async (code: GoneCode): Promise<void> => {
    // A room whose files are still there can come back with the server: the owner link stays then.
    if (code === "burned-by-you") await removeRoom(roomId);
    session.end(code);
  };

  const whenGone = (): void => {
    gone = true;
    if (!sending) void end("burned-by-you");
  };
  // doubt is after a request without an answer. When the room goes then, this person burned it, but not any more after
  // the connection came back to a room that is there.
  let endDoubt = (): void => undefined;
  const doubt = (): void => {
    endDoubt();
    unclear = true;
    const timer = setTimeout(() => endDoubt(), LATE_MS);
    const stop = session.subscribe((e) => {
      if (e.kind === "status" && e.status === "online") endDoubt();
    });
    endDoubt = () => {
      clearTimeout(timer);
      stop();
      unclear = false;
      if (!sending && session.whenGone === whenGone) session.whenGone = undefined;
    };
  };

  // burn returns why the room was not burned, or nothing after the end of the session.
  const burn = async (): Promise<string | void> => {
    session.whenGone = whenGone;
    try {
      await api.deleteRoom(roomId);
      return end("burned-by-you");
    } catch (err) {
      const code = errorCode(err);
      if (code === "files_remain") return end("files-remain");
      if (code === "room_not_found") return end(unclear ? "burned-by-you" : code);
      if (isUnclear(err)) doubt();
      if (!unclear) return `${errorText(err)} The room was not burned.`;
      // Only the room itself can say now what happened.
      const now = gone ? "room_not_found" : await api.getEvents(roomId, session.lastSeq, 1).then(() => "", errorCode);
      if (now === "room_not_found") return end("burned-by-you");
      return now
        ? "The server does not answer, so the room may be burned already. Try again when the connection is back."
        : `${errorText(err)} The room is still there, but the burn can still arrive in the next minute.`;
    }
  };

  const save = textButton("Save an export first", "secondary-button", () =>
    openExportDialog(session, { onDone: (exported) => exported && input.focus() }));
  const input = h("input", { type: "text", id: "burn-name", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const dialog = openField({
    title: "Burn this room?",
    lead: h(
      "div",
      "burn-lead",
      h("p", {}, "This deletes the room for everybody, with all its links and API tokens. Nobody can undo it."),
      warning,
      h("p", {}, "An export is a copy to read and keep. Kanished cannot open it as a board again."),
      save,
      h("p", {}, "To burn the room, type its name: ", h("strong", {}, name)),
    ),
    label: "Room name",
    input,
    first: save, // on a phone the field would open the keyboard over the offer
    confirmLabel: "Burn room",
    danger: true,
    submit: async () => {
      sending = true;
      dialog.lock(true);
      confirm.textContent = "Burning…";
      const why = await burn();
      sending = false;
      if (why === undefined) return;
      if (!unclear) session.whenGone = undefined;
      if (!confirm.isConnected) return showRefusal(why); // the dialog was closed meanwhile
      dialog.lock(false);
      confirm.textContent = "Burn room";
      dialog.refuse(why);
      check(false);
    },
    onCancel: () => undefined,
    alert: true,
  });
  const { confirm } = dialog;
  // check turns the button on for the right name only. It says why it is off as soon as the person has typed as much
  // as the name has, or presses Enter.
  let told = "";
  const check = (all = plain(input.value).length >= plain(name).length): void => {
    const isWrong = plain(input.value) !== plain(name);
    confirm.disabled = sending || isWrong;
    const text = isWrong && all ? "This is not the name of the room." : "";
    if (text !== told) dialog.refuse((told = text)); // an alert that is written again is read again
    if (text) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  };
  input.addEventListener("input", () => check());
  onEnter(input, () => check(true));
  check();
}
