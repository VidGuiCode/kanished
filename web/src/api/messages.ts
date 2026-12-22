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
  room_not_found: "This room does not exist. It may have been burned or it expired.",
  not_found: "This item was not found.",
  conflict: "Someone else changed this at the same time. Try again.",
  outdated_client: "This page is out of date. Reload to continue.",
  payload_too_large: "This is too large to save.",
  rate_limited: "Too many requests. Please wait a moment and try again.",
  room_full: "This room is full. No more changes can be saved.",
  storage_full: "The server's storage is full. Your change was not saved.",
  internal: "Something went wrong on the server.",
  storage_unavailable: "The server cannot save data right now.",
  web_not_built: "The server was built without the web app.",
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

// errorCode maps any thrown error to a code of the table above.
export function errorCode(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  if (err instanceof CryptoError) {
    if (err.code === "decrypt") return "key_mismatch";
    if (err.code === "bad_link") return "bad_link";
    return "unreadable_data";
  }
  if (err instanceof SessionError) return err.code;
  return "unknown";
}
