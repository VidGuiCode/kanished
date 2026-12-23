// CryptoError is the single error type of this module (PROTOCOL.md §13 error codes). The message
// is a fixed text per code plus an optional fixed reason — never the offending input, which may
// be a key, secret, link, token or blob.
export type CryptoErrorCode =
  | "bad_b64u"
  | "bad_key"
  | "bad_purpose"
  | "bad_room_id"
  | "bad_blob"
  | "unsupported_blob_version"
  | "decrypt"
  | "bad_link"
  | "bad_token"
  | "bad_code";

const messages: Record<CryptoErrorCode, string> = {
  bad_b64u: "invalid base64url",
  bad_key: "invalid key",
  bad_purpose: "invalid purpose",
  bad_room_id: "invalid room id",
  bad_blob: "malformed blob",
  unsupported_blob_version: "unsupported blob version",
  decrypt: "decryption failed",
  bad_link: "invalid link",
  bad_token: "invalid token",
  bad_code: "invalid code",
};

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, reason?: string) {
    super(reason === undefined ? messages[code] : `${messages[code]}: ${reason}`);
    this.name = "CryptoError";
    this.code = code;
  }
}
