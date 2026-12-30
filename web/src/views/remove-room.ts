// The question before a board leaves this browser. A board of the person's list leaves it on every device, so
// the question says which of the two it is (FR-CODE). Used by the list on the start page and by the pages of a
// link that was replaced and of a room that is deleted.
import { appsOn } from "../device/ai";
import { codeState } from "../device/my-boards";
import { getRoom, roomTitle, updateRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { askDialog } from "../ui/dialog";
import { h } from "../ui/dom";
import { openOwnerKeyDialog } from "./owner-key";

// onlyHere returns the test for the rooms that no other device gets from the person's list. For a page with many
// rooms: the state of the code is read once.
export function onlyHere({ state, onlyHere: { boards } } = codeState()): (r: DeviceRoom) => boolean {
  const staying = new Set(boards.map((b) => b.id));
  return (r) => state !== "on" || r.host !== location.origin || staying.has(r.roomId);
}

// askRemoveRoom asks before a room is removed. isHere says whether that changes this browser only. When another
// tab changed that while the question was open, it is asked again: the answer was about something else. gone: the
// server does not have the room any more.
export async function askRemoveRoom(r: DeviceRoom, isHere: () => boolean, gone = false): Promise<boolean> {
  const here = isHere();
  // The start page and the page of a replaced link say "room", what belongs to the person's list says "board".
  const what = here ? "room" : "board";
  const name = gone ? `this ${what}` : `“${r.name || `Unnamed ${what}`}”`;
  const it = here ? name : "it";
  let message = `${here ? "" : `This takes ${name} out of your list on every device. `}${
    gone ? `If the server is restored from a backup, you will need the link to open ${it} again.` : `You will need the link to open ${it} again. The ${what} itself is not deleted.`
  }`;
  // What cannot be undone stands first, with a way to save the key from here.
  const unsaved = r.role === "owner" && !(getRoom(r.roomId) ?? r).ownerKeySaved;
  // Its link leaves with the board, and with it the way to end this access (P3-REVIEW).
  const apps = appsOn(r.roomId).map((app) => `“${app}”`);
  if (apps.length > 0 && !gone) {
    const [word, their] = apps.length === 1 ? ["app", "its"] : ["apps", "their"];
    message += ` The AI ${word} ${apps.join(", ")} can still open this board. End ${their} access first under AI connections.`;
  }
  const title = here ? "Remove from this device?" : "Remove from all your devices?";
  const answer = await askDialog({
    title,
    content: [
      unsaved
        ? h("p", "dialog-warning", `You have not saved the owner key${here ? "" : " on its own"}.${gone ? "" : ` Without it and without a link you lose this ${what}.`}`)
        : null,
      h("p", {}, message),
    ],
    answers: [
      { label: "Cancel", look: "dialog-cancel", value: "cancel" },
      ...(unsaved ? [{ label: "Save owner key", look: "secondary-button dialog-save-key", value: "save" }] : []),
      { label: "Remove", look: "dialog-confirm danger", value: "remove" },
    ],
    start: 0,
  });
  if (answer === "save") {
    const { roomId, host, link: ownerLink } = r;
    openOwnerKeyDialog({ roomName: roomTitle(r.name), ownerLink, host, roomId, onSaved: () => void updateRoom(roomId, { ownerKeySaved: true }) });
  }
  if (answer !== "remove") return false;
  return isHere() === here || askRemoveRoom(r, isHere, gone);
}
