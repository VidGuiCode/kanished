// Plain-words fallbacks for API errors (docs/PROTOCOL.md section 10, FR-LIMIT-04).
// Never display the message of an unknown error, which may contain anything.
import { CryptoError } from "../crypto/errors";
import { SessionError } from "../room/session";
import { ApiError } from "./client";

const texts: Record<string, string> = {
  bad_request: "The server did not accept this request.",
  unauthorized: "This link is not valid for this room.",
  forbidden: "This link does not allow this action.",
  create_password_required: "This server needs a password to create rooms.",
  room_limit_reached: "This server cannot take more rooms right now. Try again later.",
  token_limit_reached: "This room already has the maximum number of API tokens. Revoke one first.",
  record_limit_reached: "This server cannot take more AI connections or saved lists right now. Try again later.",
  room_not_found: "This room no longer exists. It was burned or it expired.",
  files_remain: "It no longer opens for anybody, but the server could not delete its files yet. It keeps trying.",
  not_found: "This item was not found.",
  conflict: "Someone else changed this at the same time. Try again.",
  gone: "This code was replaced or deleted.",
  outdated_client: "This page is out of date. Reload to continue.",
  method_not_allowed: "The server did not accept this request.",
  unsupported_media_type: "The server did not accept this request.",
  payload_too_large: "This is too large to save.",
  rate_limited: "Too many requests. Please wait a moment and try again.",
  room_full: "This room is full. No more changes can be saved.",
  storage_full: "The server's storage is full. Your change was not saved.",
  internal: "Something went wrong on the server.",
  storage_unavailable: "The server cannot save data right now.",
  network: "Cannot reach the server. Check your connection.",
  timeout: "The server took too long to answer.",
  bad_response: "The server sent an answer the app cannot read.",
  key_mismatch: "This link's key does not match this room.",
  unreadable_data: "Some data could not be read.",
  bad_link: "This link is not complete. Open the full link you were given.",
  bad_origin: "Kanished cannot make room links for the address of this page. Open it at another address, without a dot at the end of the host name.",
  not_applied: "Someone else changed the board first, so your change could not be applied.",
  closed: "This room was closed on this page, so the change was not saved.",
  read_only: "This link can only view the board.",
  no_member: "Set your name in this room first.",
  invalid_event: "This change is not valid and was not saved.",
  offline: "You are offline. Changes are paused until the connection returns.",
  ignored: "This change is not possible right now.",
  encrypt: "Some data could not be encrypted.",
  // AI apps that are connected in this browser (device/ai.ts).
  ai_gone: "This browser cannot manage this AI app any more. It was disconnected, not used for 90 days, or another browser manages it now.",
  ai_busy: "Another tab is changing your AI apps right now. Try again in a moment.",
  ai_full: "You can connect at most 20 AI apps. Disconnect one first.",
  ai_no_board: "Choose at least one board.",
  ai_boards_full: "An AI app can work on at most 20 boards. Remove one first.",
  ai_board_closed: "This board is not open to the AI app any more. Choose again what it may do.",
  ai_not_owner: "Only the owner can allow this.",
  ai_unreadable: "The boards of this AI app could not be read. Reload the page, or disconnect the AI app and connect it again.",
  browser_storage: "This browser cannot save your AI apps. Allow this site to save data and try again.",
  list_newer: "Your list was saved by a newer version of Kanished. Reload this page.",
  // The list of the person's boards behind a personal code (device/my-boards.ts).
  bad_code: "At least one character is wrong. Compare it with the code you saved.",
  code_unknown: "No saved list matches this code. It was deleted, replaced by a new code, or not used for a year. Or it belongs to another server.",
  code_ended: "Your list is not on this server any more. It was deleted, replaced by a new code, or not used for a year.",
  code_no_board: "Create or open a board first.",
  code_only_here: "Your boards here are not in your list. Add them to your list first.",
  code_off: "This browser does not use a code any more.",
  code_changed: "This browser uses another code now. Look at this page again.",
  code_pending: "Your last code is still being saved. Try again in a moment.",
  code_not_saved: "Your new code could not be saved. Make a new one.",
  code_unsent: "Some changes are not in your list yet.",
  code_busy: "Another tab is updating your boards right now. Try again in a moment.",
  code_storage: "This browser cannot save your boards. Allow this site to save data and try again.",
  list_full: "Your list is full. Remove a board from it to save again.",
  ai_only_here: "This AI app is in your list, but this board is not. Add the board to your list first.",
  ai_board_here: "An AI app in this list can open a board of this browser that is not in the list. Close the board for the AI app first, then enter the code again.",
};

// messageFor returns the plain-words text of an error code; unknown codes get the fallback.
export function messageFor(code: string): string {
  return texts[code] ?? "Something went wrong.";
}

// rateLimitText preserves the server's wait time only for a recognised limit.
export function rateLimitText(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 429 || err.code !== "rate_limited") return null;
  return err.message || messageFor(err.code);
}

// errorText is the plain-words text of any thrown error.
export function errorText(err: unknown): string {
  return rateLimitText(err) ?? messageFor(errorCode(err));
}

// serverTextCodes are the refusals of a new room whose server sentence is shown as it is: it names the
// server's limit or how long to wait before trying again.
const serverTextCodes = new Set(["room_limit_reached", "storage_full", "rate_limited", "room_full"]);

// createErrorText is the plain-words text of a failure to create or fill a room.
export function createErrorText(err: unknown): string {
  if (err instanceof ApiError && serverTextCodes.has(err.code) && err.message) return err.message;
  return messageFor(errorCode(err));
}

// errorCode maps any thrown error to a code of the table above.
export function errorCode(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  if (err instanceof CryptoError) {
    if (err.code === "decrypt") return "key_mismatch";
    if (err.code === "bad_link" || err.code === "bad_code") return err.code;
    return "unreadable_data";
  }
  if (err instanceof SessionError) return err.code;
  return "unknown";
}
