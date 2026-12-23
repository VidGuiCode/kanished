// The owner-key dialog and reminder (P2-04, FR-ROOM-03): the owner can save the owner key at any
// time — copy the owner link, scan a QR code on a phone, or download room-key.json (v2). Until one
// of these succeeded, the board header reminds with the "Key not saved" chip (views/header.ts,
// P2-FIX-39); this file holds the rule that says when. The key exists only in the page and in the
// owner's own device record — never logged, never in an error or a URL query.
import type { DeviceRoom } from "../device/rooms";
import { copyHint, showCopied } from "../ui/copy";
import { clear, h } from "../ui/dom";
import { openDialog } from "../ui/dialog";
import { downloadBlob } from "../ui/download";
import { qrSvg } from "../ui/qr";

// shouldShowOwnerKeyReminder is the reminder's visibility rule (FR-ROOM-03): owner only, key not
// saved, reminder not dismissed — `dismissed` is the in-page flag used when storage is blocked (no
// record), where the × of the chip (a phone: "Not now" in the menu) hides it only for this page
// view.
export function shouldShowOwnerKeyReminder(role: string, device: DeviceRoom | null, dismissed: boolean): boolean {
  if (role !== "owner" || dismissed) return false;
  if (device === null) return true; // storage blocked: still remind, but cannot persist "Not now"
  return device.ownerKeySaved !== true && device.ownerKeyReminderOff !== true;
}

// roomKeyJson builds the PROTOCOL.md §2 room-key.json body, v2 (2-space indented, trailing newline).
export function roomKeyJson(o: { host: string; roomId: string; ownerLink: string }): string {
  return JSON.stringify({ kanished: 2, host: o.host, roomId: o.roomId, owner: o.ownerLink }, null, 2) + "\n";
}

// openOwnerKeyDialog opens the "Owner key" dialog. Each successful action (copy, QR shown, download)
// calls onSaved() exactly once.
export function openOwnerKeyDialog(o: {
  roomName: string;
  ownerLink: string;
  host: string;
  roomId: string;
  onSaved(): void;
}): void {
  let saved = false;
  const markSaved = () => {
    if (saved) return;
    saved = true;
    o.onSaved();
  };

  const copy = h("button", { type: "button", class: "owner-key-copy" }, "Copy owner link");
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
  copy.addEventListener("click", () => {
    if (navigator.clipboard === undefined) {
      copyByHand();
      return;
    }
    void navigator.clipboard.writeText(o.ownerLink).then(
      () => {
        showCopied(copy, "Copy owner link");
        copyNote.textContent = "";
        markSaved();
      },
      copyByHand,
    );
  });

  const qrToggle = h("button", { type: "button", class: "owner-key-qr-toggle" }, "Show QR code");
  const qrBox = h("div", { class: "share-qr" });
  qrBox.style.display = "none";
  qrToggle.addEventListener("click", () => {
    if (qrBox.style.display === "none") {
      clear(qrBox);
      // The line belongs to the code: it shows only while the code shows (P2-FIX-37).
      qrBox.append(qrSvg(o.ownerLink), h("p", { class: "hint share-qr-note" }, "Scan to open this room as owner on your phone"));
      qrBox.style.display = "";
      qrToggle.textContent = "Hide QR code";
      markSaved();
    } else {
      qrBox.style.display = "none";
      qrToggle.textContent = "Show QR code";
    }
  });

  const download = h("button", { type: "button", class: "owner-key-download" }, "Download room-key.json");
  download.addEventListener("click", () => {
    downloadBlob("room-key.json", new Blob([roomKeyJson(o)], { type: "application/json" }));
    markSaved();
  });

  const closeBtn = h("button", { type: "button", class: "dialog-cancel" }, "Close");
  const body = h(
    "div",
    { class: "dialog-body owner-key-dialog" },
    h(
      "p",
      {},
      `This key makes you the owner of “${o.roomName}”: you can share it and reset its links. It is stored only in this browser. Save it to manage the room from another device or after clearing this browser.`,
    ),
    h(
      "p",
      { class: "dialog-warning", role: "note" },
      "If you lose the owner key, nobody can recover it.",
    ),
    h("div", { class: "share-actions" }, copy, qrToggle, copyNote),
    linkField,
    qrBox,
    h("div", { class: "share-actions" }, download),
    h("div", { class: "dialog-actions" }, closeBtn),
  );
  const dialog = openDialog("Owner key", body, closeBtn, () => dialog.close());
  closeBtn.addEventListener("click", () => dialog.close());
}
