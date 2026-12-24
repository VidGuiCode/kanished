// The question before a board leaves this browser. A board of the person's list leaves it on every device, so
// the question says which of the two it is (FR-CODE). Used by the list on the start page and by the page of a
// link that was replaced.
import { codeState } from "../device/my-boards";
import type { DeviceRoom } from "../device/rooms";
import { confirmDialog } from "../ui/dialog";

// onlyHere returns the test for the rooms that no other device gets from the person's list. For a page with many
// rooms: the state of the code is read once.
export function onlyHere({ state, onlyHere: { boards } } = codeState()): (r: DeviceRoom) => boolean {
  const staying = new Set(boards.map((b) => b.id));
  return (r) => state !== "on" || r.host !== location.origin || staying.has(r.roomId);
}

// askRemoveRoom asks before a room is removed. isHere says whether that changes this browser only. When another
// tab changed that while the question was open, it is asked again: the answer was about something else.
export async function askRemoveRoom(r: DeviceRoom, isHere: () => boolean): Promise<boolean> {
  const here = isHere();
  // The start page and the page of a replaced link say "room", what belongs to the person's list says "board".
  const what = here ? "room" : "board";
  const name = `“${r.name || `Unnamed ${what}`}”`;
  let message = `${here ? "" : `This takes ${name} out of your list on every device. `}You will need the link to open ${here ? name : "it"} again. The ${what} itself is not deleted.`;
  if (r.role === "owner" && !r.ownerKeySaved) {
    message += ` You have not saved the owner key${here ? "" : " on its own"}. Without it you can no longer manage this ${what}.`;
  }
  const title = here ? "Remove from this device?" : "Remove from all your devices?";
  if (!(await confirmDialog({ title, message, confirmLabel: "Remove", danger: true }))) return false;
  return isHere() === here || askRemoveRoom(r, isHere);
}
