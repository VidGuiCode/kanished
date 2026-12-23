// The personal code (PROTOCOL.md §9.3): 128 random bits and 12 check bits as 28 characters. Mirrors
// Go's internal/crypto/code.go. The code opens every board of a person, so no error ever contains it.
import { asBuffer } from "./b64u";
import { CryptoError } from "./errors";
import { hkdf32 } from "./secrets";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O, U
const SALT = "kanished code v1";
const SECRET_BYTES = 16;
const LENGTH = 28;
const GROUP = 4;

// digits maps every character a code may hold to its value: any ASCII case, O for 0, I and L for 1.
// A lookup and not toUpperCase, which turns some letters outside ASCII into I and S.
const digits = new Map<string, number>();
for (const [value, c] of [...ALPHABET].entries()) {
  digits.set(c, value).set(c.toLowerCase(), value);
}
for (const [c, value] of [["O", 0], ["o", 0], ["I", 1], ["i", 1], ["L", 1], ["l", 1]] as const) {
  digits.set(c, value);
}

// newCode returns the secret P of a new personal code: 16 random bytes.
export function newCode(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
}

// parseCode reads a personal code as a person may type it; spaces and "-" are ignored anywhere.
// Anything else, another length or wrong check bits throws CryptoError("bad_code"), before any
// request is sent.
export async function parseCode(s: string): Promise<Uint8Array> {
  const values: number[] = [];
  for (const c of s) {
    if (c === " " || c === "-") continue;
    const v = digits.get(c);
    if (v === undefined || values.length === LENGTH) throw new CryptoError("bad_code");
    values.push(v);
  }
  if (values.length !== LENGTH) throw new CryptoError("bad_code");
  // 140 bits: 128 of the secret, then 12 check bits, which are left in acc.
  const secret = new Uint8Array(SECRET_BYTES);
  let acc = 0;
  let bits = 0;
  let n = 0;
  for (const v of values) {
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8 && n < SECRET_BYTES) {
      bits -= 8;
      secret[n++] = acc >> bits;
    }
  }
  if ((acc & 0xfff) !== (await checkBits(secret))) throw new CryptoError("bad_code");
  return secret;
}

// formatCode formats the code as it is shown: 7 groups of 4 characters joined by "-".
export async function formatCode(secret: Uint8Array): Promise<string> {
  const check = await checkBits(secret);
  let out = "";
  let acc = 0;
  let bits = 0;
  const put = (value: number, width: number): void => {
    acc = ((acc << width) | value) & 0xffff;
    for (bits += width; bits >= 5; ) {
      bits -= 5;
      out += ALPHABET.charAt((acc >> bits) & 31);
    }
  };
  for (const b of secret) put(b, 8);
  put(check, 12);
  const groups: string[] = [];
  for (let i = 0; i < LENGTH; i += GROUP) groups.push(out.slice(i, i + GROUP));
  return groups.join("-");
}

// checkBits returns the first 12 bits of SHA-256("kanished code v1" || P).
async function checkBits(secret: Uint8Array): Promise<number> {
  mustBeSecret(secret);
  const salt = new TextEncoder().encode(SALT);
  const input = new Uint8Array(salt.length + secret.length);
  input.set(salt);
  input.set(secret, salt.length);
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", asBuffer(input)));
  return ((sum[0] ?? 0) << 4) | ((sum[1] ?? 0) >> 4);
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
