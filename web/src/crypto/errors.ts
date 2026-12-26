// CryptoError is the single error type of this module (PROTOCOL.md §13 error codes). The message
// is the code again — never the offending input, which may be a key, secret, link, token or blob.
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

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode) {
    super(code);
    this.name = "CryptoError";
    this.code = code;
  }
}
