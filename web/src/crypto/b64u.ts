// base64url without padding (RFC 4648 §5), PROTOCOL.md §1. The rules match Go's internal/crypto byte
// for byte: any character outside the alphabet, a length ≡ 1 (mod 4) and non-zero unused bits in the
// last character are all rejected.
import { fromLatin1, isStr, toLatin1 } from "../model/json";
import { CryptoError, type CryptoErrorCode } from "./errors";

// b64u encodes bytes as base64url without padding.
export function b64u(bytes: Uint8Array): string {
  return btoa(toLatin1(bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// fromB64u decodes base64url without padding. The empty string decodes to an empty array.
// Throws CryptoError("bad_b64u") on any invalid input.
export function fromB64u(s: string): Uint8Array {
  // What follows the groups of four: its last character holds bits that no byte uses, and they are zero.
  const rest = s.slice(s.length - (s.length % 4));
  if (/[^\w-]/.test(s) || !/^(.[AQgw]|..[AEIMQUYcgkosw048])?$/.test(rest)) throw new CryptoError("bad_b64u");
  return fromLatin1(atob(s.replaceAll("-", "+").replaceAll("_", "/")));
}

// isSecret32 reports whether x is the base64url text of 32 bytes: a key or a secret. The last character has
// two bits that no byte uses, and they are zero.
export function isSecret32(x: unknown): x is string {
  return isStr(x) && /^[\w-]{42}[AEIMQUYcgkosw048]$/.test(x);
}

// decode32 decodes a text that must be 32 bytes, a key or a secret; any failure throws code.
export function decode32(s: string, code: CryptoErrorCode): Uint8Array {
  if (!isSecret32(s)) throw new CryptoError(code);
  return fromB64u(s);
}

// asBuffer is a cast for the type checker, not a copy: TypeScript 6 wants bytes in an ArrayBuffer for WebCrypto,
// and no bytes of this app lie in a shared one.
export function asBuffer(u8: Uint8Array): Uint8Array<ArrayBuffer> {
  return u8 as Uint8Array<ArrayBuffer>;
}
