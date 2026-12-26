// AES-256-GCM blobs with per-room/per-purpose AAD (PROTOCOL.md §3), implemented with WebCrypto.
// The Go side is internal/crypto/aead.go; both are proven equal by testdata/vectors/crypto.json.
import { asBuffer, b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { validRoomId } from "./secrets";
import { encodeUtf8 } from "../model/json";

// Purpose is one of the eight encryption purposes: four of a room (PROTOCOL.md §3) and four of the
// sealed records (§3.1), whose id takes the place of the room id.
export type Purpose =
  | "event"
  | "snapshot"
  | "token-name"
  | "presence"
  | "ai-key"
  | "ai-owner-key"
  | "ai-list"
  | "my-boards";

const purposes: readonly string[] = [
  "event",
  "snapshot",
  "token-name",
  "presence",
  "ai-key",
  "ai-owner-key",
  "ai-list",
  "my-boards",
];

// isPurpose reports whether p is a valid purpose.
export function isPurpose(p: string): p is Purpose {
  return purposes.includes(p);
}

// aad returns the additional data of a blob: the UTF-8 of "kanished/1/<roomId>/<purpose>".
// Pure formatting, no validation.
export function aad(roomId: string, purpose: string): Uint8Array {
  return encodeUtf8(`kanished/1/${roomId}/${purpose}`);
}

// importKey imports a raw 32-byte key for AES-GCM (not extractable). Any other length throws
// bad_key.
export async function importKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new CryptoError("bad_key");
  return crypto.subtle.importKey("raw", asBuffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

// seal encrypts plaintext with a fresh random 12-byte nonce and returns the blob
// "b64u(0x01 || nonce || ciphertext+tag)".
export async function seal(
  key: CryptoKey,
  roomId: string,
  purpose: string,
  plaintext: Uint8Array,
): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  return sealWithNonce(key, roomId, purpose, nonce, plaintext);
}

// sealWithNonce is seal with a caller-supplied nonce — for vectors and tests only.
export async function sealWithNonce(
  key: CryptoKey,
  roomId: string,
  purpose: string,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): Promise<string> {
  if (!isPurpose(purpose)) throw new CryptoError("bad_purpose");
  if (!validRoomId(roomId)) throw new CryptoError("bad_room_id");
  if (nonce.length !== 12) throw new CryptoError("bad_blob");
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: asBuffer(nonce), additionalData: asBuffer(aad(roomId, purpose)), tagLength: 128 },
    key,
    asBuffer(plaintext),
  );
  const out = new Uint8Array(1 + 12 + ct.byteLength);
  out[0] = 0x01;
  out.set(nonce, 1);
  out.set(new Uint8Array(ct), 13);
  return b64u(out);
}

// open decodes and decrypts a blob made by seal. The checks run in the same fixed order as Go's
// Open (purpose → room id → base64url → length ≥ 29 → version byte → decrypt); a base64url
// failure is bad_blob, a failed decrypt is decrypt, any other rejection from WebCrypto becomes
// decrypt too — a raw DOMException is never rethrown. Never throws for bad input otherwise.
export async function open(
  key: CryptoKey,
  roomId: string,
  purpose: string,
  blob: string,
): Promise<Uint8Array> {
  if (!isPurpose(purpose)) throw new CryptoError("bad_purpose");
  if (!validRoomId(roomId)) throw new CryptoError("bad_room_id");
  let raw: Uint8Array;
  try {
    raw = fromB64u(blob);
  } catch {
    throw new CryptoError("bad_blob");
  }
  if (raw.length < 1 + 12 + 16) throw new CryptoError("bad_blob");
  if ((raw[0] ?? -1) !== 0x01) throw new CryptoError("unsupported_blob_version");
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: asBuffer(raw.slice(1, 13)),
        additionalData: asBuffer(aad(roomId, purpose)),
        tagLength: 128,
      },
      key,
      asBuffer(raw.slice(13)),
    );
    return new Uint8Array(pt);
  } catch {
    throw new CryptoError("decrypt");
  }
}
