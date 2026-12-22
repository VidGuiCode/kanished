// API token strings "kan_<kind>_<b64u(JSON)>" (PROTOCOL.md §9), mirroring Go's
// internal/crypto/token.go. The JSON key order is fixed: u, r, t, s, k.
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { parseOrigin } from "./link";
import { validRoomId, validShortId } from "./secrets";

// ApiToken is a parsed API token. kind is "local" or "web"; url is the instance origin.
export type ApiToken = {
  kind: "local" | "web";
  url: string;
  roomId: string;
  tokenId: string;
  secret: Uint8Array;
  key: Uint8Array;
};

// parseToken parses an API token string (PROTOCOL.md §9). Every failure throws
// CryptoError("bad_token"), never containing the input:
//  1. at most 2048 UTF-8 bytes; prefix "kan_local_" (kind local) or "kan_web_" (kind web);
//  2. the rest is base64url decoding to a JSON object with exactly the keys u, r, t, s, k
//     (case-sensitive), each value a JSON string;
//  3. u is a bare origin (parseOrigin), r a valid room id, t an 11-character id, s and k
//     base64url decoding to 32 bytes each.
export function parseToken(s: string): ApiToken {
  if (new TextEncoder().encode(s).length > 2048) throw new CryptoError("bad_token");
  let kind: "local" | "web";
  let rest: string;
  if (s.startsWith("kan_local_")) {
    kind = "local";
    rest = s.slice("kan_local_".length);
  } else if (s.startsWith("kan_web_")) {
    kind = "web";
    rest = s.slice("kan_web_".length);
  } else {
    throw new CryptoError("bad_token");
  }
  let body: Uint8Array;
  try {
    body = fromB64u(rest);
  } catch {
    throw new CryptoError("bad_token");
  }
  // Broken UTF-8 becomes U+FFFD, and a byte order mark stays in the text, where JSON refuses it:
  // both as Go's json package does.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new CryptoError("bad_token");
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new CryptoError("bad_token");
  const rec = obj as Record<string, unknown>;
  if (Object.keys(rec).length !== 5) throw new CryptoError("bad_token");
  for (const name of ["u", "r", "t", "s", "k"]) {
    if (typeof rec[name] !== "string") throw new CryptoError("bad_token");
  }
  const u = rec.u as string;
  const r = rec.r as string;
  const t = rec.t as string;
  const sVal = rec.s as string;
  const kVal = rec.k as string;
  const url = parseOrigin(u);
  if (url === null) throw new CryptoError("bad_token");
  if (!validRoomId(r)) throw new CryptoError("bad_token");
  if (!validShortId(t)) throw new CryptoError("bad_token");
  return { kind, url, roomId: r, tokenId: t, secret: decode32(sVal), key: decode32(kVal) };
}

// decode32 decodes a token field that must be 32 bytes; any failure is bad_token.
function decode32(s: string): Uint8Array {
  let b: Uint8Array;
  try {
    b = fromB64u(s);
  } catch {
    throw new CryptoError("bad_token");
  }
  if (b.length !== 32) throw new CryptoError("bad_token");
  return b;
}

// formatToken formats the token: "kan_<kind>_" + b64u of the compact JSON
// {"u":…,"r":…,"t":…,"s":…,"k":…} — JSON.stringify keeps the literal's key order and adds no
// spaces.
export function formatToken(t: ApiToken): string {
  const json = JSON.stringify({
    u: t.url,
    r: t.roomId,
    t: t.tokenId,
    s: b64u(t.secret),
    k: b64u(t.key),
  });
  return `kan_${t.kind}_${b64u(new TextEncoder().encode(json))}`;
}
