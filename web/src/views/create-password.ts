// Creates a room on a server that can ask for its room creation password (FR-LIMIT-05): it answers 403
// create_password_required, and a dialog asks the person. The start page and the move to a fresh room use it.
import { ApiError } from "../api/client";
import { messageFor } from "../api/messages";
import type { CreatedRoom, RoomCreator } from "../room/create";
import { announceAlert } from "../ui/announce";
import { openField } from "../ui/dialog";
import { h } from "../ui/dom";
import { isPersonalCode } from "./code-text";

export const NEEDS_PASSWORD = "create_password_required";
const NOT_THE_CODE = "This is your personal code. This server asks for its own password.";

// createRoom runs the creator, with the password when the server wants one. When the person closes the
// question it rejects with the server's refusal, and with every other failure at once. onAsk is called before
// the dialog opens. The password is passed only for the one run: it is never stored (not on the creator, not
// in browser storage, not in the URL).
export async function createRoom(creator: RoomCreator, onAsk = (): void => {}): Promise<CreatedRoom> {
  let question: Question | undefined;
  let password: string | undefined;
  try {
    for (;;) {
      try {
        return await creator.run(password);
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== NEEDS_PASSWORD) throw err;
        // The server's own sentence says whether the password is missing or wrong.
        const message = err.message || messageFor(err.code);
        if (!question) {
          onAsk();
          question = openQuestion(message);
        } else {
          question.refuse(message);
        }
        const answer = await question.answer();
        if (answer === null) throw err;
        password = answer;
      }
    }
  } finally {
    question?.close();
  }
}

// Question is the open "Password needed" dialog. answer waits for the exact typed value (no trimming), or is
// null when the person closed the dialog. A refusal shows the message, clears the field and keeps it open.
type Question = { answer: () => Promise<string | null>; refuse: (message: string) => void; close: () => void };

// openQuestion opens the dialog; message is the server's sentence. A password manager can fill the personal
// code here (FR-CODE-03): that is never sent.
function openQuestion(message: string): Question {
  const id = "create-password";
  const input = h("input", { type: "password", id, autocomplete: "new-password" });
  let isClosed = false;
  let give: (password: string | null) => void = () => {};
  const refuse = (text: string): void => {
    dialog.lock(false);
    if (isClosed) return;
    input.value = "";
    dialog.refuse(text);
    announceAlert(text);
  };
  const submit = async (): Promise<void> => {
    dialog.lock(true);
    const password = input.value;
    if ((await isPersonalCode(password)) || isClosed) refuse(NOT_THE_CODE);
    else give(password);
  };
  const cancel = (): void => {
    isClosed = true;
    input.value = "";
    give(null);
  };
  // A plain error line: the message is spoken once through announceAlert (P2-FIX-24).
  const dialog = openField({
    title: "Password needed",
    lead: h("p", {}, message),
    label: "Room creation password",
    input,
    confirmLabel: "Create room",
    submit: () => void submit(),
    onCancel: cancel,
  });
  return {
    answer: () => new Promise((resolve) => {
      give = resolve;
      if (isClosed) resolve(null);
    }),
    refuse,
    close: () => {
      dialog.close();
      input.value = "";
    },
  };
}
