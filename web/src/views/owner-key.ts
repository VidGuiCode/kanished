// The owner-key dialog and reminder (P2-04, FR-ROOM-03): the owner can save the owner key at any
// time — copy the owner link, scan a QR code on a phone, or download room-key.json (v2). Until one
// of these succeeded, or a saved personal code opens the room as well (FR-CODE), the board header
// reminds with the "Key not saved" chip (views/header.ts, P2-FIX-39); this file holds the rule that
// says when. The dialog offers one code for all boards first. The key exists only in the page and in
// the owner's own device record — never logged, never in an error or a URL query.
import { boardKept, codeState, isOnlyHere } from "../device/my-boards";
import { formatLink } from "../crypto/link";
import { getRoom, roomTitle } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import type { RoomSession } from "../room/session";
import { copyHint, copyText, showCopied } from "../ui/copy";
import { h, textButton } from "../ui/dom";
import { openDialog } from "../ui/dialog";
import { downloadBlob } from "../ui/download";
import { qrToggle } from "../ui/qr-toggle";
import { openSaveCode } from "./save-code";

// shouldShowOwnerKeyReminder is the reminder's visibility rule (FR-ROOM-03): owner only, key not
// saved, reminder not dismissed — `dismissed` is the in-page flag used when storage is blocked (no
// record), where the × of the chip (a phone: "Not now" in the menu) hides it only for this page
// view. kept says whether the personal code keeps the board too (boardKept).
export function shouldShowOwnerKeyReminder(
  role: string,
  device: DeviceRoom | null,
  dismissed: boolean,
  kept: ReturnType<typeof boardKept>,
): boolean {
  if (role !== "owner" || dismissed || kept !== "no") return false;
  if (device === null) return true; // storage blocked: still remind, but cannot persist "Not now"
  return device.ownerKeySaved !== true && device.ownerKeyReminderOff !== true;
}

// NOT_KEPT is what an owner reads who has not saved the key of a room that this browser cannot open again.
export const NOT_KEPT = "This browser does not keep this room. Save the owner key now, or you can lose the room.";

// roomKeyJson builds the PROTOCOL.md §2 room-key.json body, v2 (2-space indented, trailing newline).
export function roomKeyJson(o: { host: string; roomId: string; ownerLink: string }): string {
  return JSON.stringify({ kanished: 2, host: o.host, roomId: o.roomId, owner: o.ownerLink }, null, 2) + "\n";
}

// codeOffer is the button that offers the personal code in place of this one key, or "" when that would not help
// this board: the code is saved, the list has ended or cannot be read, or the board stays only here.
function codeOffer(roomId: string): string {
  const { state, saved, problem } = codeState();
  if (getRoom(roomId)?.host !== location.origin || saved || state === "ended" || isOnlyHere(roomId)) return "";
  if (state !== "off") return "Save your personal code";
  return ["code_storage", "list_newer"].includes(problem?.code ?? "") ? "" : "Save one code for all your boards";
}

// openKeyOf opens the dialog for the room of an owner's session.
export function openKeyOf(session: RoomSession, onSaved: () => void, onCodeClosed?: () => void): void {
  const { link, roomId, state } = session;
  openOwnerKeyDialog({ roomName: roomTitle(state.name), ownerLink: formatLink(link), host: link.host, roomId, onSaved, onCodeClosed });
}

// openOwnerKeyDialog opens the "Owner key" dialog. Each successful action (copy, QR shown, download)
// calls onSaved() exactly once. onCodeClosed runs when the dialog of the personal code, which this one can open in
// its place, has closed.
export function openOwnerKeyDialog(o: {
  roomName: string;
  ownerLink: string;
  host: string;
  roomId: string;
  onSaved(): void;
  onCodeClosed?(): void;
}): void {
  const isKept = boardKept(o.roomId) === "yes";
  const offer = codeOffer(o.roomId);
  let saved = false;
  const markSaved = () => {
    if (saved) return;
    saved = true;
    o.onSaved();
  };

  const copyNote = h("span", { class: "share-copy-note", role: "status" });
  // The link itself shows only when the browser refuses the clipboard: the person then copies it
  // from the selected field, as in the Share dialog. That is no proof of a copy, so onSaved is not
  // called.
  const linkField = h("input", { type: "text", readonly: true, class: "share-link owner-key-link", "aria-label": "Owner link" });
  linkField.addEventListener("focus", () => linkField.select());
  linkField.hidden = true;
  const copyByHand = (): void => {
    linkField.value = o.ownerLink;
    linkField.hidden = false;
    linkField.focus();
    linkField.select();
    copyNote.textContent = copyHint();
  };
  const copy = textButton("Copy owner link", "owner-key-copy", () => {
    const copied = (): void => {
      showCopied(copy, "Copy owner link");
      copyNote.textContent = "";
      markSaved();
    };
    copyText(o.ownerLink, copied, copyByHand);
  });

  // The line belongs to the code: it shows only while the code shows (P2-FIX-37).
  const qr = qrToggle("owner-key-qr-toggle", o.ownerLink, "QR code of the owner link", { note: "Scan to open this room as owner on your phone", shown: markSaved });

  const download = textButton("Download room-key.json", "owner-key-download", () => {
    downloadBlob("room-key.json", new Blob([roomKeyJson(o)], { type: "application/json" }));
    showCopied(download, "Download room-key.json", "Downloaded");
    markSaved();
  });

  const closeBtn = textButton("Close", "dialog-cancel", () => dialog.close());
  const codeBtn = textButton(offer, "owner-key-code", () => {
    dialog.close();
    openSaveCode({ onClosed: o.onCodeClosed });
  });
  const first = offer === "" ? closeBtn : codeBtn;
  const where = isKept
    ? "Your personal code keeps this key too."
    : getRoom(o.roomId) === null ? NOT_KEPT : "It is stored only in this browser. Save it to manage the room from another device or after clearing this browser.";
  const body = h(
    "div",
    "dialog-body owner-key-dialog",
    ...(offer === "" ? [] : [h("p", {}, "One personal code opens all your boards on any phone or computer."), codeBtn, h("h3", "owner-key-or", "Or save only this board")]),
    h("p", {}, `This key makes you the owner of “${o.roomName}”: you can share it and reset its links. ${where}`),
    h(
      "p",
      { class: "dialog-warning", role: "note" },
      isKept ? "If you lose both this key and your personal code, nobody can recover it." : "If you lose the owner key, nobody can recover it.",
    ),
    h("div", "share-actions", copy, qr.button, download, copyNote),
    linkField,
    qr.box,
    h("div", "dialog-actions", closeBtn),
  );
  const dialog = openDialog("Owner key", body, first, () => dialog.close());
}
