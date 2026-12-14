// The join screen (P2-05, FR-LINK-04): opening a join (edit) link asks once for a display name,
// posts member.joined and shows the board. The same browser never asks again for that room (the
// device record's joined flag). A view link never shows this screen (OQ-02).
import { messageFor } from "../api/messages";
import { codePoints, trimAscii } from "../model/validate";
import type { SendResult } from "../room/session";
import { renderBrandMark } from "../ui/brand";
import { h } from "../ui/dom";

const MAX_NAME = 40; // code points (PROTOCOL.md §4.3)

// renderJoin renders the join form into root. onJoin posts member.joined and resolves with the
// SendResult; on ok the caller switches to the board.
export function renderJoin(
  root: HTMLElement,
  o: { roomName: string; initialName?: string; onJoin: (name: string) => Promise<SendResult> },
): void {
  root.replaceChildren();
  const heading = h("h1", {}, o.roomName === "" ? "Join this room" : `Join “${o.roomName}”`);
  const input = h("input", {
    id: "join-name",
    type: "text",
    autocomplete: "nickname",
    maxlength: "80", // the code-point check below is the real limit
  });
  if (o.initialName !== undefined) input.value = o.initialName;
  const err = h("p", { class: "field-error", id: "join-name-error", role: "alert" });
  err.style.display = "none";
  input.setAttribute("aria-describedby", "join-name-error");
  const submit = h("button", { type: "submit" }, "Join");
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
    h("label", { for: "join-name" }, "Your name"),
    input,
    err,
    h("p", { class: "hint" }, "Your name is shown to everyone in this room."),
    submit,
  );
  root.append(h("div", { class: "start-brand join-brand" }, renderBrandMark(28), heading), form);
  input.focus();

  // showError is the one refusal path: plain words, the typed name kept, the button usable again.
  function showError(message: string): void {
    err.textContent = message;
    err.style.display = "";
    submit.disabled = false;
    submit.textContent = "Join";
    input.focus();
  }

  async function onSubmit(): Promise<void> {
    const name = trimAscii(input.value);
    if (name === "") {
      err.textContent = "Enter your name.";
      err.style.display = "";
      input.focus();
      return;
    }
    if (codePoints(name) > MAX_NAME) {
      err.textContent = "Use at most 40 characters.";
      err.style.display = "";
      input.focus();
      return;
    }
    err.style.display = "none";
    submit.disabled = true;
    submit.textContent = "Joining…";
    try {
      const res = await o.onJoin(name);
      // On ok the caller has replaced this view with the board.
      if (res.ok) return;
      showError(res.message);
    } catch {
      // A rejected send (an unexpected failure) must not leave "Joining…" for ever (P2-REVIEW).
      showError(messageFor("network"));
    }
  }
}
