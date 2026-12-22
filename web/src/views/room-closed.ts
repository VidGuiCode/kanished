// The page that takes the place of a room the server will not open with a link any more: before
// the board (the first open, the join screen) and instead of it (the link was reset, the room is
// gone). It decides what is true for the link that failed. This device may remember another link
// to the same room, and that one may well work: it is offered, and never removed because a
// different link failed.
import { parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { getRoom, removeRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { h } from "../ui/dom";
import { renderErrorPage, renderRoomProblem } from "./error-page";
import { renderLinkReplaced } from "./link-replaced";

export type RoomClosedOpts = {
  code: string; // the error code (api/messages.ts)
  link: Link; // the link that failed
  // roomName is given when the link did open the room before ("" when the room has no name). A 401
  // then means that the owner reset the link; without it, only this device's record can tell.
  roomName?: string;
  navigate(path: string): void;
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
  const toStart = (): void => o.navigate("/");
  if (o.code !== "unauthorized") {
    root.append(renderRoomProblem(o.code, { onRetry: o.onRetry, onBack: toStart }));
    return;
  }
  const roomId = o.link.roomId;
  const record = getRoom(roomId);
  if (record !== null && !sameSecret(record, o.link)) {
    const open = h("button", { type: "button", class: "problem-open-saved secondary-button" }, "Open the saved room");
    open.addEventListener("click", () => o.navigate(`/r/${roomId}`));
    root.append(
      renderErrorPage({
        title: o.roomName === undefined ? "This link is not valid" : "This link was replaced",
        text: `${o.roomName === undefined ? "It does not open this room" : "The owner reset it, so it no longer opens the room"}, but this device remembers another link to it.`,
        actions: [open],
        onBack: toStart,
      }),
    );
    return;
  }
  // The owner's own link cannot be reset, so an owner record with a 401 means a wrong link.
  const reset = o.roomName !== undefined || (record !== null && record.role !== "owner");
  if (!reset) {
    root.append(renderRoomProblem("unauthorized", { onBack: toStart }));
    return;
  }
  renderLinkReplaced(root, {
    roomName: o.roomName ?? record?.name ?? "",
    navigate: (path) => o.navigate(path),
    remove: () => {
      removeRoom(roomId);
    },
  });
}
