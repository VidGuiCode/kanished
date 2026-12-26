// Saves an export as a file on this device.
import { localToday } from "../model/dates";
import { downloadBlob } from "../ui/download";

// exportFileName is "my-project-2026-11-27.md": the room name in lower case with "-" for everything but
// a–z and 0–9, at most 60 characters, or "board" when nothing is left, and the local date of at.
export function exportFileName(roomName: string, at: number, ext: "md" | "json"): string {
  const words = roomName.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const name = words.join("-").slice(0, 60).replace(/-$/, "");
  return `${name || "board"}-${localToday(new Date(at))}.${ext}`;
}

// downloadText saves text as a file. It throws the Error "download_failed" when the browser refuses.
export function downloadText(fileName: string, mime: string, text: string): void {
  try {
    downloadBlob(fileName, new Blob([text], { type: mime }));
  } catch {
    throw new Error("download_failed");
  }
}
