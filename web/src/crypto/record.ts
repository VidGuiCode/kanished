// Sealed records (PROTOCOL.md §3.1): lists of boards that the server stores and cannot read. Their
// plaintext is JSON filled up with spaces, so that its length says little about what is in it.
// Mirrors Go's internal/crypto/record.go; the checks both lists share are here too.
import { decodeUtf8, parseJson } from "../model/json";
import { codePoints, trimAscii } from "../model/validate";
import { open, seal } from "./aead";
import { asBuffer, b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";

const PADDING = 4096;

// maxRecordBytes is the longest plaintext of each kind of list.
export const maxRecordBytes = { "ai-list": 16_384, "my-boards": 184_320 } as const;
export type RecordPurpose = keyof typeof maxRecordBytes;

// ListFullError says that a list is over one of its limits: nothing was written and no board was
// dropped. The view that saves the list shows its own text for it.
export class ListFullError extends Error {
  readonly code = "list_full";

  constructor() {
    super("list is full");
    this.name = "ListFullError";
  }
}

// recordId returns the id that a person's list is bound to: the first 16 bytes of SHA-256(auth), in
// the form of a room id. auth is the secret that authenticates the record.
export async function recordId(auth: Uint8Array): Promise<string> {
  const sum = await crypto.subtle.digest("SHA-256", asBuffer(auth));
  return b64u(new Uint8Array(sum).subarray(0, 16));
}

// padRecord returns the UTF-8 of a list followed by spaces up to the next multiple of 4096 bytes. An
// empty text throws bad_blob, one over the limit of its purpose ListFullError.
export function padRecord(purpose: RecordPurpose, text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) throw new CryptoError("bad_blob", "empty list");
  if (bytes.length > maxRecordBytes[purpose]) throw new ListFullError();
  const padded = new Uint8Array(Math.ceil(bytes.length / PADDING) * PADDING).fill(0x20);
  padded.set(bytes);
  return padded;
}

// sealRecord fills the JSON text of a list up with spaces and encrypts it. id is the connection id
// ("ai-list") or the record id ("my-boards").
export async function sealRecord(key: CryptoKey, id: string, purpose: RecordPurpose, text: string): Promise<string> {
  return seal(key, id, purpose, padRecord(purpose, text));
}

// openRecord opens a blob made by sealRecord and returns the text with its spaces, which JSON readers
// skip. It throws what open throws, and bad_blob when the plaintext is empty, over the limit of its
// purpose or no multiple of 4096 bytes long.
export async function openRecord(
  key: CryptoKey,
  id: string,
  purpose: RecordPurpose,
  blob: string,
): Promise<Uint8Array> {
  const text = await open(key, id, purpose, blob);
  if (text.length === 0 || text.length > maxRecordBytes[purpose] || text.length % PADDING !== 0) {
    throw new CryptoError("bad_blob", "wrong length");
  }
  return text;
}

// parseList reads the outer object of a list by the rules of PROTOCOL.md §4.2 and checks its version.
export function parseList(text: Uint8Array): JsonObject {
  const list = parseJson(decodeUtf8(text));
  if (!isObject(list)) throw new CryptoError("bad_blob", "not an object");
  if (list.v !== 1) throw new CryptoError("bad_blob", "unknown version");
  return list;
}

// JsonObject is an object from JSON.parse: its fields are own fields, whatever they are called.
export type JsonObject = Record<string, unknown>;

export function isObject(x: unknown): x is JsonObject {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

// isSecret32 reports whether x is the base64url text of 32 bytes: a key or a secret of a list.
export function isSecret32(x: unknown): x is string {
  if (typeof x !== "string" || x.length !== 43) return false;
  try {
    return fromB64u(x).length === 32;
  } catch {
    return false;
  }
}

// isName reports whether x is a trimmed text of min to max code points.
export function isName(x: unknown, min: number, max: number): x is string {
  if (typeof x !== "string" || trimAscii(x) !== x) return false;
  const n = codePoints(x);
  return n >= min && n <= max;
}

// noneTwice reports whether every id is there only once.
export function noneTwice(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length;
}
