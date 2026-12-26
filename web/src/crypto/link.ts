// Room links "https://<host>/r/<roomId>#k=<key>&t=<secret>" (PROTOCOL.md §2). The rules mirror
// Go's internal/crypto/link.go literally — no URL parser class, whose normalisation differs from
// the Go code and would break parity.
import { b64u, decode32 } from "./b64u";
import { CryptoError } from "./errors";
import { validRoomId } from "./secrets";
import { encodeUtf8 } from "../model/json";

// Link is a parsed room link. host is the origin (scheme + host, no path).
export type Link = {
  host: string;
  roomId: string;
  key: Uint8Array;
  secret: Uint8Array;
};

const linkRe = /^([A-Za-z]+:\/\/[^/?#]+)\/r\/([^/?#]+)#(?:k=([^&]*)&t=([^&]*)|t=([^&]*)&k=([^&]*))$/;
// Scheme and host, then the port. The host is a name that does not start or end with "." or "-", or
// an IPv6 address in brackets, which is checked by its characters only: it is a host the app already
// runs on. All of it is ASCII.
const originRe = /^(https?:\/\/(?:[a-z0-9_](?:[a-z0-9._-]*[a-z0-9_])?|\[[0-9a-f.]*:[0-9a-f:.]*\]))(:[0-9]{1,5})?$/i;

// parseOrigin validates a bare origin "scheme://host[:port]" and returns its normalised form (scheme
// and host in lowercase), or null. An optional port is 1–65535.
export function parseOrigin(s: string): string | null {
  const [, origin, portPart = ""] = originRe.exec(s) ?? [];
  const port = Number(portPart.slice(1) || 1);
  return origin === undefined || port < 1 || port > 65535 ? null : origin.toLowerCase() + portPart;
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
  const [, origin = "", roomId, k1, t1, t2 = "", k2 = ""] = linkRe.exec(url) ?? [];
  const host = parseOrigin(origin);
  if (encodeUtf8(url).length > 2048 || /[\0-\x20\x7f]/.test(url) || host === null || !validRoomId(roomId)) {
    throw new CryptoError("bad_link");
  }
  return { host, roomId, key: decode32(k1 ?? k2, "bad_link"), secret: decode32(t1 ?? t2, "bad_link") };
}

// formatLink formats the link, always with 'k' first: "<host>/r/<roomId>#k=<key>&t=<secret>".
export function formatLink(link: Link): string {
  return `${link.host}/r/${link.roomId}#k=${b64u(link.key)}&t=${b64u(link.secret)}`;
}
