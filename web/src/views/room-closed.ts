// The page that takes the place of a room the server will not open with a link any more: before
// the board (the first open, the join screen) and instead of it (the link was reset, the room is
// gone). It decides what is true for the link that failed. This device may remember another link
// to the same room, and that one may well work: it is offered, and never removed because a
// different link failed. When a board was open, the person's list is asked for one in the background.
import { parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { hasOtherLink, linkFromList, removeFailed } from "../device/code-sync";
import { getRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { textButton } from "../ui/dom";
import { renderBurned } from "./burned";
import { renderErrorPage, renderRoomProblem } from "./error-page";
import { renderLinkReplaced } from "./link-replaced";
import { askRemoveRoom, onlyHere } from "./remove-room";

export type RoomClosedOpts = {
  code: string; // the error code (api/messages.ts), or the GoneCode of a room that this page burned
  link: Link; // the link that failed
  // roomName is given when the link did open the room before ("" when the room has no name). A 401
  // then means that the owner reset the link; without it, only this device's record can tell.
  roomName?: string;
  navigate(path: string): void;
  // leave asks before the page is left, when that loses something, and then runs go (LeaveGuard, views/board.ts).
  leave?(go: () => void): void;
  onRetry(): void; // used only where a retry can help
};

// sameSecret says whether the device record holds the very link that failed. The secret is what
// the server refuses; the key and the host play no part in a 401.
function sameSecret(record: DeviceRoom, link: Link): boolean {
  try {
    const stored = parseLink(record.link).secret;
    return stored.length === link.secret.length && stored.every((b, i) => b === link.secret[i]);
  } catch {
    return false;
  }
}

// renderRoomClosed appends the page to root.
export function renderRoomClosed(root: HTMLElement, o: RoomClosedOpts): void {
  const leave = o.leave ?? ((go) => go());
  const toStart = (): void => leave(() => o.navigate("/"));
  const roomId = o.link.roomId;
  if (o.code === "burned-by-you" || o.code === "files-remain") return renderBurned(root, { reason: o.code, roomId, onBack: toStart });
  if (o.code === "room_not_found") {
    const known = o.roomName !== undefined || getRoom(roomId) !== null;
    return renderBurned(root, { reason: known ? "gone" : "not-found", roomId, onBack: toStart });
  }
  if (o.code !== "unauthorized") {
    root.append(renderRoomProblem(o.code, { onRetry: o.onRetry, onBack: toStart }));
    return;
  }
  const record = getRoom(roomId);
  // offer is the page with the other link that this device remembers. keepFocus: the caller moves the focus.
  const offer = (keepFocus: boolean): HTMLElement => {
    const open = textButton("Open the saved room", "problem-open-saved secondary-button", () => leave(() => o.navigate(`/r/${roomId}`)));
    return renderErrorPage({
      title: o.roomName === undefined ? "This link is not valid" : "This link was replaced",
      text: `${o.roomName === undefined ? "It does not open this room" : "The owner reset it, so it no longer opens the room"}, but this device remembers another link to it.`,
      actions: [open],
      onBack: toStart,
      keepFocus,
    });
  };
  if (record !== null && !sameSecret(record, o.link)) {
    root.append(offer(false));
    return;
  }
  // The owner's own link cannot be reset, so an owner record with a 401 means a wrong link.
  const reset = o.roomName !== undefined || (record !== null && record.role !== "owner");
  if (!reset) {
    root.append(renderRoomProblem("unauthorized", { onBack: toStart }));
    return;
  }
  // Without another link in the person's list, the board leaves it on every device: that is asked first.
  const isHere = (): boolean => {
    const now = getRoom(roomId);
    return now === null || hasOtherLink(o.link) || onlyHere()(now);
  };
  const remove = async (): Promise<void> => {
    const now = getRoom(roomId);
    if (now !== null && !isHere() && !(await askRemoveRoom(now, isHere))) return;
    // While the page was on screen this device can have got a link that works: then the board opens.
    o.navigate((await removeFailed(o.link)) ? "/" : `/r/${roomId}`);
  };
  const box = renderLinkReplaced(root, {
    roomName: o.roomName ?? record?.name ?? "",
    onBack: toStart,
    removeLabel: isHere() ? undefined : "Remove from my boards",
    // The person agrees to leave before the room is removed: "Stay" changes nothing (P3-FIX-13).
    onRemove: () => leave(() => void remove()),
  });
  if (o.roomName === undefined) return; // views/room.ts has looked in the list already
  void linkFromList(o.link).then((link) => {
    if (link === null) return;
    // The focus moves only from the page itself, never from a text below it that somebody copies. Nor does
    // the page scroll: the person can be reading there.
    const isOnPage = box.contains(document.activeElement);
    const page = offer(true);
    box.replaceWith(page);
    if (isOnPage) page.querySelector("button")?.focus({ preventScroll: true });
  });
}
