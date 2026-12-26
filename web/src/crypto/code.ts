// The personal code (PROTOCOL.md §9.3): 128 random bits and 12 check bits as 28 characters. Mirrors
// Go's internal/crypto/code.go. The code opens every board of a person, so no error ever contains it.
import { fromLatin1, toLatin1 } from "../model/json";
import { CryptoError } from "./errors";
import { hashSecret, hkdf32, toHex } from "./secrets";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32: no i, l, o, u
const SALT = "kanished code v1";
const SECRET_BYTES = 16;
const CHECK_BITS = 12n;

// newCode returns the secret P of a new personal code: 16 random bytes.
export function newCode(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
}

// parseCode reads a personal code as a person may type it; spaces and "-" are ignored anywhere.
// O counts as 0, I and L as 1. Anything else, another length or wrong check bits throws
// CryptoError("bad_code"), before any request is sent.
export async function parseCode(s: string): Promise<Uint8Array> {
  const typed = s.replace(/[ -]/g, "");
  // Checked before toLowerCase, which turns some letters outside ASCII into ASCII ones.
  if (!/^[0-9A-TV-Za-tv-z]{28}$/.test(typed)) throw new CryptoError("bad_code");
  let bits = 0n;
  for (const c of typed.toLowerCase().replaceAll("o", "0").replace(/[il]/g, "1")) bits = (bits << 5n) | BigInt(ALPHABET.indexOf(c));
  const hex = (bits >> CHECK_BITS).toString(16).padStart(2 * SECRET_BYTES, "0");
  const secret = Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
  if (bits !== (await withCheck(secret))) throw new CryptoError("bad_code");
  return secret;
}

// formatCode formats the code as it is shown: 7 groups of 4 characters joined by "-".
export async function formatCode(secret: Uint8Array): Promise<string> {
  const digits = (await withCheck(secret)).toString(32).padStart(28, "0");
  const code = digits.replace(/./g, (digit) => ALPHABET.charAt(parseInt(digit, 32))).toUpperCase();
  return code.replace(/.{4}(?=.)/g, "$&-");
}

// withCheck returns the 140 bits of a code: P, then the first 12 bits of SHA-256("kanished code v1" || P).
async function withCheck(secret: Uint8Array): Promise<bigint> {
  mustBeSecret(secret);
  const check = await hashSecret(fromLatin1(SALT + toLatin1(secret)));
  return BigInt(`0x${toHex(secret)}${check.slice(0, 3)}`);
}

// codeAuth derives the bearer secret of /api/v1/my-boards. The server stores its hash; the browser
// never sends the code itself.
export async function codeAuth(secret: Uint8Array): Promise<Uint8Array> {
  mustBeSecret(secret);
  return hkdf32(secret, SALT, "auth");
}

// codeListKey derives the key of the person's list of boards. It never leaves the browser.
export async function codeListKey(secret: Uint8Array): Promise<Uint8Array> {
  mustBeSecret(secret);
  return hkdf32(secret, SALT, "key");
}

function mustBeSecret(secret: Uint8Array): void {
  if (secret.length !== SECRET_BYTES) throw new CryptoError("bad_code");
}
