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
  // Without the flag u, i folds only A–Z onto a–z.
  return codePoints(s) <= MAX_LINK_URL && /^https?:\/\/[^/?#]/i.test(s) && !/[^!-~\u0080-\uffff]/.test(s);
}

// linkHost returns the host part of the URL rule's point (d): everything between "://" and the
// first '/', '?', '#' or the end. For display only; "" when there is no scheme.
export function linkHost(url: string): string {
  return /:\/\/([^/?#]*)/.exec(trimAscii(url))?.[1] ?? "";
}
