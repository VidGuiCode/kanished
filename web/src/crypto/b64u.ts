// base64url without padding (RFC 4648 §5), PROTOCOL.md §1. Hand-written so the rules match Go's
// internal/crypto byte for byte: any character outside the alphabet, a length ≡ 1 (mod 4) and
// non-zero unused bits in the last character are all rejected.
import { CryptoError, type CryptoErrorCode } from "./errors";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

// rev maps an ASCII code to its 6-bit value, -1 when not in the alphabet.
const rev = new Int16Array(128).fill(-1);
for (let i = 0; i < alphabet.length; i++) {
  rev[alphabet.charCodeAt(i)] = i;
}

// b64u encodes bytes as base64url without padding.
export function b64u(bytes: Uint8Array): string {
  let out = "";
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < n ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < n ? (bytes[i + 2] ?? 0) : 0;
    out += alphabet.charAt(b0 >> 2);
    out += alphabet.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    if (i + 1 < n) out += alphabet.charAt(((b1 & 0x0f) << 2) | (b2 >> 6));
    if (i + 2 < n) out += alphabet.charAt(b2 & 0x3f);
  }
  return out;
}

// val returns the 6-bit value of s[i], or throws bad_b64u for any character outside the alphabet
// (this also rejects '=', '+', '/', whitespace and control characters).
function val(s: string, i: number): number {
  const code = s.charCodeAt(i);
  const v = code < 128 ? rev[code] : -1;
  if (v === undefined || v < 0) throw new CryptoError("bad_b64u");
  return v;
}

// fromB64u decodes base64url without padding. The empty string decodes to an empty array.
// Throws CryptoError("bad_b64u") on any invalid input.
export function fromB64u(s: string): Uint8Array {
  const n = s.length;
  if (n % 4 === 1) throw new CryptoError("bad_b64u");
  // Non-zero unused bits in the last character, like Go's base64 Strict mode.
  if (n % 4 === 2 && (val(s, n - 1) & 0x0f) !== 0) throw new CryptoError("bad_b64u");
  if (n % 4 === 3 && (val(s, n - 1) & 0x03) !== 0) throw new CryptoError("bad_b64u");
  const out = new Uint8Array(Math.floor((n * 6) / 8));
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const c0 = val(s, i);
    const c1 = val(s, i + 1);
    const c2 = i + 2 < n ? val(s, i + 2) : -1;
    const c3 = i + 3 < n ? val(s, i + 3) : -1;
    out[o++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) out[o++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 >= 0) out[o++] = ((c2 & 0x03) << 6) | c3;
  }
  return out;
}

// decode32 decodes a text that must be 32 bytes, a key or a secret; any failure throws code.
export function decode32(s: string, code: CryptoErrorCode): Uint8Array {
  let bytes: Uint8Array | null = null;
  try {
    bytes = fromB64u(s);
  } catch {
    // no base64url: not 32 bytes either
  }
  if (bytes?.length !== 32) throw new CryptoError(code);
  return bytes;
}

// asBuffer returns a copy of u8 backed by a fresh ArrayBuffer. WebCrypto parameters are typed
// BufferSource (ArrayBufferView<ArrayBuffer>) in TypeScript 6, so a plain Uint8Array does not
// type-check; copying is the cast-free way to get there.
export function asBuffer(u8: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(u8.byteLength);
  out.set(u8);
  return out;
}
