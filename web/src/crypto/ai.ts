// Secrets of an AI connection (PROTOCOL.md §9.2): the token an AI app gets, the secrets derived from
// it and from the manage secret, and the two sealed copies of the list key. Mirrors Go's
// internal/crypto/ai.go.
import { open, seal } from "./aead";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { hkdf32, newSecret, validRoomId } from "./secrets";

const SALT = "kanished ai v1";
const TOKEN_PREFIX = "kan_ai_";
const TOKEN_LENGTH = 50; // the prefix and 43 base64url characters

// ListKeyPurpose says which copy of the list key a blob holds: the one a call opens with the wrap key
// W, or the one the person's browser opens with the owner key M.
export type ListKeyPurpose = "ai-key" | "ai-owner-key";

// newAiToken returns a fresh random call token T (32 bytes). The server stores hashSecret(T).
export function newAiToken(): Uint8Array {
  return newSecret();
}

// parseAiToken parses "kan_ai_<b64u(T)>", exactly 50 characters, and returns T. Every failure throws
// CryptoError("bad_token"), never containing the input.
export function parseAiToken(s: string): Uint8Array {
  if (s.length !== TOKEN_LENGTH || !s.startsWith(TOKEN_PREFIX)) throw new CryptoError("bad_token");
  try {
    return fromB64u(s.slice(TOKEN_PREFIX.length)); // 43 characters are always 32 bytes
  } catch {
    throw new CryptoError("bad_token");
  }
}

// formatAiToken formats T as parseAiToken reads it.
export function formatAiToken(token: Uint8Array): string {
  if (token.length !== 32) throw new CryptoError("bad_token");
  return TOKEN_PREFIX + b64u(token);
}

// aiWrapKey derives W from the call token: the key that opens the wrapped list key.
export async function aiWrapKey(token: Uint8Array): Promise<Uint8Array> {
  return derive(token, "wrap");
}

// aiAuth derives the bearer secret of /api/v1/ai-connection from the manage secret X. The server
// stores its hash.
export async function aiAuth(manage: Uint8Array): Promise<Uint8Array> {
  return derive(manage, "manage");
}

// aiOwnerKey derives M from the manage secret X: the key that opens the owner's copy of the list key.
export async function aiOwnerKey(manage: Uint8Array): Promise<Uint8Array> {
  return derive(manage, "owner");
}

async function derive(secret: Uint8Array, info: string): Promise<Uint8Array> {
  if (secret.length !== 32) throw new CryptoError("bad_key");
  return hkdf32(secret, SALT, info);
}

// validConnectionId reports whether s is the id of an AI connection: 16 bytes in base64url, the form
// of a room id.
export function validConnectionId(s: unknown): s is string {
  return validRoomId(s);
}

// sealListKey encrypts the 32 bytes of a list key; key is the one its purpose names.
export async function sealListKey(
  key: CryptoKey,
  connectionId: string,
  purpose: ListKeyPurpose,
  listKey: Uint8Array,
): Promise<string> {
  if (listKey.length !== 32) throw new CryptoError("bad_key");
  return seal(key, connectionId, purpose, listKey);
}

// openListKey opens a blob made by sealListKey. It throws what open throws, and bad_key when the blob
// holds anything but 32 bytes.
export async function openListKey(
  key: CryptoKey,
  connectionId: string,
  purpose: ListKeyPurpose,
  blob: string,
): Promise<Uint8Array> {
  const listKey = await open(key, connectionId, purpose, blob);
  if (listKey.length !== 32) throw new CryptoError("bad_key");
  return listKey;
}
