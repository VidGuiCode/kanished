// Random keys, secrets and ids, secret hashing and id validation (PROTOCOL.md §1–2).
// Randomness comes only from crypto.getRandomValues, never from a non-cryptographic source.
import { asBuffer, b64u, fromB64u } from "./b64u";

// newKey returns a fresh random 256-bit room key (32 bytes).
export function newKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// newSecret returns a fresh random 32-byte access secret.
export function newSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// newId returns a random id: b64u of 8 random bytes (11 characters) or 16 (22 characters).
export function newId(byteLength: 8 | 16): string {
  if (byteLength !== 8 && byteLength !== 16) throw new Error("invalid id length");
  return b64u(crypto.getRandomValues(new Uint8Array(byteLength)));
}

// hashSecret returns the lowercase hex SHA-256 of a secret, the form the server stores
// (PROTOCOL.md §2).
export async function hashSecret(secret: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", asBuffer(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// validRoomId reports whether s is a room id: exactly 22 base64url characters decoding to 16
// bytes, like Go's ValidRoomID.
export function validRoomId(s: string): boolean {
  if (s.length !== 22) return false;
  try {
    return fromB64u(s).length === 16;
  } catch {
    return false;
  }
}

// maxLinkVersion is the highest link version deriveLinkSecret accepts (1 … 1 000 000),
// mirroring Go's MaxLinkVersion.
export const maxLinkVersion = 1_000_000;

// deriveLinkSecret derives the access secret of a room's edit or view link from the owner
// secret and the link version (PROTOCOL.md §2 "Derived link secrets"):
// HKDF-SHA256(IKM = S_owner, salt = UTF-8 "kanished link secret v1", info = UTF-8 "<role>/<v>",
// L = 32), the version in decimal without leading zeros. Version 0 means a random Phase 1
// secret and is refused. Throws on an owner secret that is not 32 bytes, an unknown role or a
// version outside 1 … 1 000 000 — the message never contains the offending bytes.
export async function deriveLinkSecret(
  owner: Uint8Array,
  role: "edit" | "view",
  version: number,
): Promise<Uint8Array> {
  if (owner.length !== 32) throw new Error("owner secret must be 32 bytes");
  if (role !== "edit" && role !== "view") throw new Error("unknown link role");
  if (!Number.isInteger(version) || version < 1 || version > maxLinkVersion) {
    throw new Error("link version must be an integer in 1..1000000");
  }
  return hkdf32(owner, "kanished link secret v1", `${role}/${version}`);
}

// hkdf32 is HKDF-SHA256 with 32 bytes of output; salt and info are fixed texts of the protocol.
export async function hkdf32(secret: Uint8Array, salt: string, info: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", asBuffer(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(salt),
      info: new TextEncoder().encode(info),
    },
    key,
    256,
  );
  return new Uint8Array(bits);
}

// validShortId reports whether s is an 11-character base64url-alphabet id (token ids,
// PROTOCOL.md §1). Like Go's validShortID it checks the alphabet only, not the trailing bits.
export function validShortId(s: string): boolean {
  if (s.length !== 11) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      (c >= 48 && c <= 57) || // 0-9
      c === 45 || // -
      c === 95; // _
    if (!ok) return false;
  }
  return true;
}
