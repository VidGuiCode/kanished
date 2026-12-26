// The pages of the move to a fresh room (P4-09c, import/move.ts): the question, the progress with the ways on after
// a failure, and the page with the new links.
import { errorCode } from "../api/messages";
import { RoomMove } from "../import/move";
import type { MoveError, MoveStep } from "../import/move";
import { listen } from "../listen";
import type { CreatedRoom } from "../room/create";
import type { RoomSession } from "../room/session";
import { announce } from "../ui/announce";
import { askDialog, openDialog } from "../ui/dialog";
import { h, textButton } from "../ui/dom";
import { say } from "../ui/form";
import { showToast } from "../ui/toast";
import { createRoom } from "./create-password";
import { renderErrorPage } from "./error-page";
import { errorLine, fileButton, openExportDialog } from "./export";
import { linkControls } from "./share";

// OnMoved shows the new room in place of the old one: page first, or its board when there is none.
export type OnMoved = (created: CreatedRoom, page?: (openBoard: () => void) => HTMLElement) => void;

const stepText: Partial<Record<MoveStep, string>> = {
  plan: "Checking the board",
  create: "Creating the new room",
  timer: "Creating the new room",
  save: "Saving the new room on this device",
  burn: "Burning the old room",
};

// openMoveDialog asks the owner and moves the board. unsaved: text is typed on the board that nobody saved. warning is
// what else is lost. isHere says whether the board is still on screen.
export async function openMoveDialog(session: RoomSession, o: { unsaved: boolean; warning?: HTMLElement | null; isHere: () => boolean; onMoved: OnMoved }): Promise<void> {
  const line = h("p", { role: "status" });
  const error = errorLine();
  const move = new RoomMove(session, {
    api: (secret) => session.api.withSecret(secret),
    create: createRoom,
    onProgress: ({ step, sent, total }) => {
      if (!cancelling) line.textContent = step === "copy" ? `Copying ${sent} of ${total} changes` : (stepText[step] ?? line.textContent);
    },
  });
  const agreed = await askDialog({
    title: "Move to a fresh room?",
    content: [
      h("p", {}, "This copies the board into a new room with a new key and new links, then burns this room. Everyone needs the new links. The old links will show “This room no longer exists”."),
      h("p", {}, "Copied: columns with their limits, cards with all their fields, archived cards, labels, checklists, links, dependencies, and comments with the author's name and date in the text. People are copied as names. The timer keeps its setting."),
      h("p", {}, "Not copied: card history, the activity log and API tokens. You become the creator of every card, at the time of the move. AI apps lose their access: connect them again."),
      session.unreadable > 0 ? h("p", "dialog-warning", "Some data of this board could not be read. It is not copied, and it is deleted with this room.") : null,
      o.unsaved ? h("p", "dialog-warning", "You typed text that is not saved. It is not copied. To keep it, cancel and save it first.") : null,
      o.warning ?? null,
      fileButton(session, "json", "Save an export first", error),
      error,
    ],
    answers: [
      { label: "Cancel", look: "dialog-cancel", value: false },
      { label: "Move to a fresh room", look: "dialog-confirm danger", value: true },
    ],
    start: 0,
  });
  if (!agreed) return;

  const body = h("div", "dialog-body");
  let dialog: { close: () => void } | undefined;
  let cancelling = false;
  let over = false;
  let isMoved = false;
  let gone = false; // somebody burned the old room meanwhile, or this move did
  session.whenGone = () => void (gone = true);
  const stay = listen<BeforeUnloadEvent>(window, "beforeunload", (ev) => {
    ev.preventDefault();
    ev.returnValue = "";
  });
  // end closes the dialog for good.
  const end = (): void => {
    over = true;
    stay();
    dialog?.close();
  };
  const moved: OnMoved = (created, page) => {
    isMoved = true;
    end();
    o.onMoved(created, page);
  };
  // back returns to the old board, or to its page when the room is gone.
  const back = (): void => {
    end();
    session.whenGone = undefined;
    if (gone) session.end("room_not_found");
  };
  // show fills the dialog. Escape and Back close it, which cancels the move.
  const show = (text: string, ...buttons: (HTMLElement | false | undefined)[]): void => {
    if (!o.isHere()) end(); // the person left the board
    if (over) return;
    say(error, text);
    body.replaceChildren(line, error, h("div", "dialog-actions", ...buttons));
    const main = (): HTMLElement | null => body.querySelector(".dialog-actions button:last-child");
    main()?.focus({ preventScroll: true }); // the message can stand far above the buttons
    dialog ??= openDialog("Move to a fresh room", body, main, () => {
      dialog = undefined;
      void cancel();
    });
  };
  const failed = (err: unknown): void => {
    const { message, changed, step, lost } = err as MoveError;
    if (!o.isHere()) {
      end(); // the person left the board
      if (isMoved) return;
      // The session of the page that is gone still has the board, and nothing else may have it: time to save it.
      showToast({
        text: lost ? message.replace("Finish the copy", "Save an export") : message,
        alert: true,
        ...(lost && { ms: 6e5, action: { label: "Save an export", onSelect: () => openExportDialog(session) } }),
      });
      return;
    }
    line.textContent = "";
    const fileError = errorLine();
    // The new room holds the whole board: it can be used, whatever became of the old one.
    const ready = !changed && !lost && ["save", "burn"].includes(step) ? move.created : undefined;
    show(
      message,
      (cancelling || lost) && textButton("Close", "dialog-cancel", back),
      !lost && textButton(cancelling ? "Cancel again" : "Cancel move", "dialog-cancel", cancel),
      lost && fileButton(session, "json", "Save an export", fileError),
      ready && textButton("Open the new board", "secondary-button", () => openNew(ready)),
      (lost || changed || !cancelling) && textButton(lost ? "Finish the copy" : changed ? "Copy again" : "Try again", "dialog-confirm", run),
    );
    if (ready) error.after(...linkRows(ready));
    if (lost) error.after(fileError);
    cancelling = false;
  };
  // openNew opens the new board, unless it was burned meanwhile: this page can have the last copy then, and run says so.
  const openNew = async (created: CreatedRoom): Promise<void> => {
    show("");
    line.textContent = stepText.plan!;
    const code = await created.session.api.getRoom(created.roomId).then(() => "", errorCode);
    if (over || cancelling) return;
    if (code === "room_not_found") void run();
    else moved(created);
  };
  const run = async (): Promise<void> => {
    show("", textButton("Cancel move", "dialog-cancel", cancel));
    try {
      const created = await move.run();
      moved(created, (openBoard) => renderMoved(created, move, openBoard));
    } catch (err) {
      if (!cancelling) failed(err); // else cancel says how it ended
    }
  };
  const cancel = async (): Promise<void> => {
    if (cancelling) return;
    cancelling = true;
    line.textContent = "Cancelling…";
    const done = move.cancel();
    try {
      await Promise.resolve(); // the board can be on its way out
      show("");
      await done;
      back();
      if (!gone) showToast({ text: "The move was cancelled. The room is as it was." });
    } catch (err) {
      failed(err);
    }
  };
  void run();
}

function linkRows({ links }: CreatedRoom): HTMLElement[] {
  const row = (role: "edit" | "view" | "owner", title: string, what: string): HTMLElement =>
    h("div", { class: "share-row", "data-role": role }, h("h3", {}, title), ...linkControls(what, links[role]));
  return [
    row("edit", "Join link — can edit", "join link"),
    row("view", "View link — view only", "view link"),
    row("owner", "Owner link — only for you", "owner link"),
  ];
}

// renderMoved is the page after a move.
function renderMoved(created: CreatedRoom, { burnedElsewhere, filesRemain, timeLost }: RoomMove, openBoard: () => void): HTMLElement {
  const open = textButton("Open the new board", "", openBoard);
  const title = "Moved to a fresh room";
  const text = "Send the new join link to everyone. The old links now show “This room no longer exists”.";
  const page = renderErrorPage({
    title,
    text,
    actions: [open],
    className: "moved-page",
    keepFocus: true,
  });
  queueMicrotask(() => open.focus({ preventScroll: true })); // it is below the links
  page.setAttribute("role", "region"); // an alert would read the links aloud
  page.setAttribute("aria-label", title);
  const warning = burnedElsewhere
    ? "Somebody else burned the old room meanwhile. If they moved it too, there is a second new room: agree on one."
    : filesRemain
      ? "The server could not delete the files of the old room yet. It keeps trying. The old room stays in your rooms: if it opens again, burn it there."
      : timeLost
        ? "The time of the old room was changed meanwhile. Set it in the new room."
        : "";
  announce(`${title}. ${text} ${warning}`);
  page.lastChild?.before(
    ...(warning ? [h("p", "dialog-warning", warning)] : []),
    ...linkRows(created),
  );
  return page;
}
