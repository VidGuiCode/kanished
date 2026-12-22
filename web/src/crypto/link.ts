// Room links "https://<host>/r/<roomId>#k=<key>&t=<secret>" (PROTOCOL.md §2). The rules mirror
// Go's internal/crypto/link.go literally — no URL parser class, whose normalisation differs from
// the Go code and would break parity.
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { validRoomId } from "./secrets";

// Link is a parsed room link. host is the origin (scheme + host, no path).
export type Link = {
  host: string;
  roomId: string;
  key: Uint8Array;
  secret: Uint8Array;
};

const linkRe = /^([A-Za-z]+):\/\/([^/?#]+)\/r\/([^/?#]+)#(.*)$/;
// Scheme, host name or IPv6 address in brackets, port. The address is checked by its characters
// only: it is a host the app already runs on.
const originRe = /^([A-Za-z]+):\/\/([A-Za-z0-9._-]+|\[[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\])(:[0-9]{1,5})?$/;

// asciiLower lowercases only ASCII A–Z.
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

// parseOrigin validates a bare origin "scheme://host[:port]" and returns its normalised form
// (ASCII-lowercased scheme and host), or null. The scheme must be http or https; the host must be
// [A-Za-z0-9._-] and must not start or end with '.' or '-', or be an IPv6 address in brackets; an
// optional port is 1–65535.
export function parseOrigin(s: string): string | null {
  const m = originRe.exec(s);
  if (m === null) return null;
  const scheme = asciiLower(m[1] ?? "");
  if (scheme !== "http" && scheme !== "https") return null;
  const name = m[2] ?? "";
  const portPart = m[3] ?? "";
  if (portPart !== "") {
    const port = Number(portPart.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  if (name.startsWith(".") || name.startsWith("-") || name.endsWith(".") || name.endsWith("-")) {
    return null;
  }
  return `${scheme}://${asciiLower(name)}${portPart}`;
}

// byteLength is the UTF-8 byte length (Go's len on a string), used for the 2048 limit.
function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

// parseLink parses a room link (PROTOCOL.md §2). Every failure throws CryptoError("bad_link"),
// never containing the input:
//  1. at most 2048 UTF-8 bytes, no character ≤ U+0020 or = U+007F anywhere;
//  2. "<scheme>://<host>/r/<roomId>#<fragment>", scheme http or https;
//  3. the host part is a valid origin host (parseOrigin), normalised to ASCII lowercase;
//  4. the room id passes validRoomId;
//  5. the fragment is exactly two "name=value" parts joined by '&', the names being 'k' and 't',
//     each once, in either order; both values decode to 32 bytes.
export function parseLink(url: string): Link {
  if (byteLength(url) > 2048) throw new CryptoError("bad_link");
  for (const ch of url) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x20 || c === 0x7f) throw new CryptoError("bad_link");
  }
  const m = linkRe.exec(url);
  if (m === null) throw new CryptoError("bad_link");
  const host = parseOrigin(`${m[1] ?? ""}://${m[2] ?? ""}`);
  if (host === null) throw new CryptoError("bad_link");
  const roomId = m[3] ?? "";
  if (!validRoomId(roomId)) throw new CryptoError("bad_link");
  const [kB64, tB64] = parseFragment(m[4] ?? "");
  const kBytes = decode32(kB64);
  const sBytes = decode32(tB64);
  return { host, roomId, key: kBytes, secret: sBytes };
}

// parseFragment splits the link fragment into the 'k' and 't' values (rule 5 of parseLink).
function parseFragment(frag: string): [string, string] {
  const parts = frag.split("&");
  if (parts.length !== 2) throw new CryptoError("bad_link");
  const seen = new Set<string>();
  let k = "";
  let t = "";
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq < 0) throw new CryptoError("bad_link");
    const name = p.slice(0, eq);
    const value = p.slice(eq + 1);
    if (name !== "k" && name !== "t") throw new CryptoError("bad_link");
    if (seen.has(name)) throw new CryptoError("bad_link");
    seen.add(name);
    if (name === "k") k = value;
    else t = value;
  }
  if (!seen.has("k") || !seen.has("t")) throw new CryptoError("bad_link");
  return [k, t];
}

// decode32 decodes a fragment value that must be 32 bytes; any failure is bad_link.
function decode32(s: string): Uint8Array {
  let b: Uint8Array;
  try {
    b = fromB64u(s);
  } catch {
    throw new CryptoError("bad_link");
  }
  if (b.length !== 32) throw new CryptoError("bad_link");
  return b;
}

// formatLink formats the link, always with 'k' first: "<host>/r/<roomId>#k=<key>&t=<secret>".
export function formatLink(link: Link): string {
  return `${link.host}/r/${link.roomId}#k=${b64u(link.key)}&t=${b64u(link.secret)}`;
}
