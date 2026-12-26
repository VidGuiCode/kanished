import { describe, expect, it } from "vitest";
import { CryptoError } from "../crypto/errors";
import { SessionError } from "../room/session";
import { ApiError } from "./client";
import { errorCode, messageFor, rateLimitText } from "./messages";

const table: Record<string, string> = {
  bad_request: "The server did not accept this request.",
  unauthorized: "This link is not valid for this room.",
  forbidden: "This link does not allow this action.",
  create_password_required: "This server needs a password to create rooms.",
  room_limit_reached: "This server cannot take more rooms right now. Try again later.",
  token_limit_reached: "This room already has the maximum number of API tokens. Revoke one first.",
  room_not_found: "This room no longer exists. It was burned or it expired.",
  files_remain: "It no longer opens for anybody, but the server could not delete its files yet. It keeps trying.",
  not_found: "This item was not found.",
  conflict: "Someone else changed this at the same time. Try again.",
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
  read_only: "This link can only view the board.",
  no_member: "Set your name in this room first.",
  invalid_event: "This change is not valid and was not saved.",
  record_limit_reached: "This server cannot take more AI connections or saved lists right now. Try again later.",
  gone: "This code was replaced or deleted.",
  method_not_allowed: "The server did not accept this request.",
  unsupported_media_type: "The server did not accept this request.",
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

describe("messageFor", () => {
  it("returns the exact text of every code in the table", () => {
    for (const [code, text] of Object.entries(table)) {
      expect(messageFor(code)).toBe(text);
    }
  });

  it("falls back for unknown codes", () => {
    expect(messageFor("something_else")).toBe("Something went wrong.");
    expect(messageFor("")).toBe("Something went wrong.");
  });
});

describe("rateLimitText", () => {
  it("shows a wait or its fallback only for the protocol's 429", () => {
    expect(rateLimitText(new ApiError(429, "rate_limited", "Wait 3 s."))).toBe("Wait 3 s.");
    expect(rateLimitText(new ApiError(429, "rate_limited", ""))).toBe(messageFor("rate_limited"));
    expect(rateLimitText(new ApiError(429, "bad_response", "detail"))).toBeNull();
    expect(rateLimitText(new ApiError(500, "rate_limited", "detail"))).toBeNull();
    expect(rateLimitText(new Error("detail"))).toBeNull();
  });
});

describe("errorCode", () => {
  it("maps ApiError to its code", () => {
    expect(errorCode(new ApiError(404, "room_not_found", "x"))).toBe("room_not_found");
  });

  it("maps CryptoError: decrypt → key_mismatch, bad_link and bad_code to themselves, others → unreadable_data", () => {
    expect(errorCode(new CryptoError("decrypt"))).toBe("key_mismatch");
    expect(errorCode(new CryptoError("bad_link"))).toBe("bad_link");
    expect(errorCode(new CryptoError("bad_code"))).toBe("bad_code");
    expect(errorCode(new CryptoError("bad_blob"))).toBe("unreadable_data");
    expect(errorCode(new CryptoError("bad_key"))).toBe("unreadable_data");
  });

  it("maps SessionError to its code", () => {
    expect(errorCode(new SessionError("read_only"))).toBe("read_only");
    expect(errorCode(new SessionError("no_member"))).toBe("no_member");
  });

  it("maps anything else to unknown", () => {
    expect(errorCode(new Error("boom"))).toBe("unknown");
    expect(errorCode("nope")).toBe("unknown");
    expect(errorCode(null)).toBe("unknown");
  });
});
