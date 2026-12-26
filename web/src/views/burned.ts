// The page of a room that is deleted (FR-BURN-04): its owner burned it, or its time was over. The server gives
// every deleted and every unknown room the same answer, so "gone" names both ways. The page asks the server
// nothing and shows nothing of the board. The layout is the one of every error page (views/error-page.ts).
import { messageFor } from "../api/messages";
import { getRoom, removeRoom } from "../device/rooms";
import { textButton } from "../ui/dom";
import { showToast } from "../ui/toast";
import { renderErrorPage } from "./error-page";
import { askRemoveRoom, onlyHere } from "./remove-room";

// GoneReason is why a room does not open any more. files-remain: this person burned it, and the server could not
// delete its files yet. not-found: a link that never opened a room on this device, so it can have a mistake.
export type GoneReason = "burned-by-you" | "files-remain" | "gone" | "not-found";

export type BurnedOpts = { reason: GoneReason; roomId: string; onBack(): void };

const TEXTS: Record<GoneReason, string> = {
  "burned-by-you": "You burned this room. The server deleted it with all its links and API tokens.",
  "files-remain": messageFor("files_remain"),
  gone: "It was burned by its owner, or it expired after a time without activity. Its links and API tokens no longer work.",
  "not-found": "It was burned by its owner, it expired after a time without activity, or the link has a mistake. Check that you have the whole link.",
};

// renderBurned appends the page to root. The operator can bring the room back from a backup, or a disk that was
// missing. So removing it asks first when that takes it from every device, or the only owner key with it, unless this
// person burned it.
export function renderBurned(root: HTMLElement, { reason, roomId, onBack }: BurnedOpts): void {
  const record = getRoom(roomId);
  const isHere = (): boolean => {
    const now = getRoom(roomId);
    return now === null || onlyHere()(now);
  };
  const where = isHere() ? "this device" : "my boards";
  const remove = async (): Promise<void> => {
    const now = getRoom(roomId);
    const costs = reason !== "burned-by-you" && now !== null && (!isHere() || (now.role === "owner" && !now.ownerKeySaved));
    if (costs && !(await askRemoveRoom(now, isHere, true))) return;
    if (!(await removeRoom(roomId))) return showToast({ text: "Could not update this browser's storage.", alert: true });
    button.remove();
    page.querySelector("button")?.focus();
    showToast({ text: `Removed from ${where}.` });
  };
  const button = textButton(`Remove from ${where}`, "link-replaced-remove secondary-button", () => void remove());
  const page = renderErrorPage({
    title: "This room no longer exists",
    text: TEXTS[reason],
    actions: record === null ? [] : [button],
    onBack,
  });
  root.append(page);
}
