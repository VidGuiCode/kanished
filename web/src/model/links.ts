// Link URL rule (P2-11, PROTOCOL.md §4.3 "Link URL rule"): a card's links accept only http and
// https URLs, checked by the same rule in TypeScript and Go — no URL parser, so both agree.
import { MAX_LINK_URL } from "./types";
import { codePoints, trimAscii } from "./validate";

// isLinkUrl reports whether v is a link URL: after trimming, (a) 1–2000 code points,
// (b) it starts with http:// or https:// compared with ASCII-only case folding, (c) it contains
// no character with code point <= U+0020 or U+007F, and (d) it has a non-empty host part: at
// least one character between "://" and the first '/', '?', '#' or the end. Nothing else is
// checked.
export function isLinkUrl(v: string): boolean {
  const s = trimAscii(v);
  if (s === "") return false;
  if (codePoints(s) > MAX_LINK_URL) return false;
  if (!hasSchemePrefix(s)) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return false;
  }
  return linkHost(s) !== "";
}

// linkHost returns the host part of the URL rule's point (d): everything between "://" and the
// first '/', '?', '#' or the end. For display only; "" when there is no scheme.
export function linkHost(url: string): string {
  const s = trimAscii(url);
  const at = s.indexOf("://");
  if (at < 0) return "";
  const rest = s.slice(at + 3);
  let end = rest.length;
  for (const stop of ["/", "?", "#"]) {
    const i = rest.indexOf(stop);
    if (i >= 0 && i < end) end = i;
  }
  return rest.slice(0, end);
}

// hasSchemePrefix reports whether the URL starts with http:// or https://, comparing only ASCII
// letters and lowercasing only A–Z (no Unicode case folding).
function hasSchemePrefix(s: string): boolean {
  const p = fold(s, 8);
  return p.startsWith("http://") || p.startsWith("https://");
}

// fold lowercases only ASCII A–Z of the first n characters.
function fold(s: string, n: number): string {
  let out = "";
  for (let i = 0; i < Math.min(n, s.length); i++) {
    const c = s[i] ?? "";
    out += c >= "A" && c <= "Z" ? String.fromCharCode(c.charCodeAt(0) + 32) : c;
  }
  return out;
}
