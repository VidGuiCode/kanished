// The join screen (P2-05, FR-LINK-04): opening a join (edit) link asks once for a display name,
// posts member.joined and shows the board. The same browser never asks again for that room (the
// device record's joined flag). A view link never shows this screen (OQ-02).
import { messageFor } from "../api/messages";
import { codePoints, trimName } from "../model/validate";
import type { SendResult } from "../room/session";
import { renderBrandMark } from "../ui/brand";
import { h } from "../ui/dom";
import { submitForm, textField } from "../ui/form";

const MAX_NAME = 40; // code points (PROTOCOL.md §4.3)

// renderJoin renders the join form into root. onJoin posts member.joined and resolves with the
// SendResult; on ok the caller switches to the board.
export function renderJoin(
  root: HTMLElement,
  o: { roomName: string; initialName?: string; onJoin: (name: string) => Promise<SendResult> },
): void {
  root.replaceChildren();
  const heading = h("h1", {}, o.roomName === "" ? "Join this room" : `Join “${o.roomName}”`);
  const { label, input, error, show } = textField("join-name", "Your name", {
    autocomplete: "nickname",
    maxlength: "80", // the code-point check below is the real limit
  });
  if (o.initialName !== undefined) input.value = o.initialName;
  const submit = h("button", { type: "submit" }, "Join");
  const setBusy = (busy: boolean): void => {
    submit.disabled = busy;
    submit.textContent = busy ? "Joining…" : "Join";
  };
  // refuse is the one refusal path: plain words, the typed name kept, the button usable again.
  const refuse = (message: string): void => {
    show(message);
    setBusy(false);
    input.focus();
  };
  const onSubmit = async (): Promise<void> => {
    const name = trimName(input.value);
    if (name === "") return refuse("Enter your name.");
    if (codePoints(name) > MAX_NAME) return refuse("Use at most 40 characters.");
    show("");
    setBusy(true);
    try {
      const res = await o.onJoin(name);
      // On ok the caller has replaced this view with the board.
      if (!res.ok) refuse(res.message);
    } catch {
      // A rejected send (an unexpected failure) must not leave "Joining…" for ever (P2-REVIEW).
      refuse(messageFor("network"));
    }
  };
  const form = submitForm("start-form", onSubmit, label, input, error, h("p", "hint", "Your name is shown to everyone in this room."), submit);
  root.append(
    h("div", "start-brand join-brand", renderBrandMark(28), heading),
    h("p", {}, "Kanished is a shared board for one project. You need no account."),
    form,
  );
  input.focus();
}
