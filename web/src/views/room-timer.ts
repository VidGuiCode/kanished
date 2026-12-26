// The room's timer on the board (P4-02): the line in the header and in the Room menu, the banner when little time is
// left, and the question with which the owner changes the limit.
import { errorText, messageFor } from "../api/messages";
import { ALLOWED_DAYS, daysChoiceLabel, shouldWarn, timerLabel, warningText } from "../room/timer";
import type { RoomSession } from "../room/session";
import { announce } from "../ui/announce";
import { openDialog } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { say } from "../ui/form";
import { formatDateTime } from "../ui/time";
import { showRefusal, showToast } from "../ui/toast";
import { radioLabel } from "./ai-ways";

export interface RoomTimer {
  label: HTMLElement; // "Deleted in 23 days if unused"
  banner: HTMLElement; // hidden while there is no need to warn
  update(): void; // the time went on, or the room was used
}

// renderRoomTimer builds the line and the banner. extend opens the owner's question; other roles have none.
export function renderRoomTimer(session: RoomSession, extend?: () => void): RoomTimer {
  const label = h("span", "room-timer");
  const text = h("div");
  const banner = h(
    "div",
    "timer-banner",
    text,
    textButton("Export now", "secondary-button", () => document.dispatchEvent(new CustomEvent("kanished:export"))),
    extend && textButton("Extend", "secondary-button", extend),
  );
  banner.hidden = true;
  const update = (): void => {
    const { expiresAt, isUnused } = session;
    const now = session.serverNow();
    label.textContent = timerLabel(expiresAt, now);
    label.title = formatDateTime(expiresAt);
    document.querySelector(".menu-head-timer")?.replaceChildren(label.textContent); // of the Room menu that is open
    // There is nothing to keep in a room that nobody used, and its first hours are not the owner's limit.
    const warn = !isUnused && shouldWarn(expiresAt, now);
    text.textContent = warningText(expiresAt, now);
    if (warn && banner.hidden) announce(text.textContent);
    banner.hidden = !warn;
  };
  update();
  return { label, banner, update };
}

// openKeepDialog asks the owner how long the room stays without activity. Save counts as activity too, so the limit
// it has already starts anew. onClosed runs when the dialog is gone.
export function openKeepDialog(session: RoomSession, onClosed: () => void): void {
  let days = session.info.inactivityDays;
  const choices = ALLOWED_DAYS.map((d) => h("input", { type: "radio", name: "keep-days", checked: d === days, on: { change: () => (days = d) } }));
  const error = h("p", { class: "dialog-error", role: "alert" });
  say(error, "");
  const close = (): void => {
    dialog.close();
    onClosed();
  };
  const save = textButton("Save", "dialog-confirm", async () => {
    save.disabled = true;
    save.textContent = "Saving…";
    say(error, "");
    try {
      await session.keepFor(days);
      if (error.isConnected) close();
      // Not days: that is what the person chose last, perhaps while this was being saved.
      const name = daysChoiceLabel(session.info.inactivityDays as (typeof ALLOWED_DAYS)[number]);
      showToast({ text: `This room now stays for ${name} after the last activity.${session.isUnused ? " That starts with the first change." : ""}` });
    } catch (err) {
      const words = session.status === "offline" ? messageFor("offline") : errorText(err);
      if (!error.isConnected) return showRefusal(words); // the dialog was closed meanwhile
      say(error, words);
      save.disabled = false;
      save.textContent = "Try again";
      save.focus();
    }
  });
  const body = h(
    "div",
    "dialog-body",
    h(
      "fieldset",
      "token-choice",
      h("legend", "field-label", "Delete this room after it has been unused for:"),
      ...ALLOWED_DAYS.map((d, i) => radioLabel(choices[i] as HTMLInputElement, daysChoiceLabel(d))),
    ),
    error,
    h("div", "dialog-actions", textButton("Cancel", "dialog-cancel", close), save),
  );
  const dialog = openDialog("Keep this room", body, () => choices.find((c) => c.checked) ?? save, onClosed);
}
