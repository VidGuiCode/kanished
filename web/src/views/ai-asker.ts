// Who asks when an AI app signs in (P3-08c, PROTOCOL.md §12): what its return address says about it. Everybody can
// register an app with any name, so only the address tells the person where the access goes.
import { MAX_MEMBER_NAME } from "../model/types";
import { cut } from "../model/validate";

// KNOWN are whole addresses, not hosts: a page of the same website that only passes visitors on could be registered
// as well.
const KNOWN = /^https:\/\/(claude\.ai\/api\/mcp\/auth_callback|chatgpt\.com\/connector(_platform_oauth_redirect|\/oauth\/[A-Za-z0-9_-]+))$/;

// Of an unknown address on these websites the host alone would look like the real app (P3-FIX-10).
const KNOWN_HOST = /^(claude\.ai|chatgpt\.com)\.?$/;

export interface Asker {
  at: string; // where the answer goes: the host, or the whole address when only the host is known
  // The same as a name: the host, or the scheme of an app with an address scheme of its own. The scheme keeps its
  // colon, because "claude.ai:" can be registered by any program and must not look like the website (P3-REVIEW).
  short: string;
  isLocal: boolean; // a program on the person's own device: its address does not say which one it is
  isKnown: boolean; // claude.ai, ChatGPT or a local program
}

// askerOf reads a return address. null: this browser cannot open it.
export function askerOf(address: string): Asker | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const { protocol, host, hostname } = url;
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (/^https?:$/.test(protocol)) {
    const isKnown = isLocal || KNOWN.test(address);
    return { at: !isKnown && KNOWN_HOST.test(hostname) ? url.href : host, short: host, isLocal, isKnown };
  }
  // Such a scheme has a dot (RFC 8252 §7.1). The others can do something in this page.
  return protocol.includes(".") ? { at: `an app on this device (${protocol})`, short: protocol, isLocal: true, isKnown: false } : null;
}

// addressName is the name of an app that Kanished does not know. All members of the boards see it, so it says where
// the access goes. A long one is cut where the app can write what it likes: a host ends with its domain, a scheme
// begins with it (P3-REVIEW). One on the website of a known app must not get the name of that app.
export function addressName(asker: Asker): string {
  const { short } = asker;
  if (isOdd(asker)) return `Unknown app on ${short}`;
  if (short.length <= MAX_MEMBER_NAME) return short;
  return short.endsWith(":") ? `${short.slice(0, MAX_MEMBER_NAME - 2)}…:` : `…${short.slice(1 - MAX_MEMBER_NAME)}`;
}

// isOdd reports whether Kanished knows the website of an app, but not this address on it.
export const isOdd = ({ at }: Asker): boolean => at.includes("//");

// plainName is the name that an app gives itself, without control and direction characters, which could change how
// the text around it reads. It has at most max characters.
export function plainName(name: string, max: number): string {
  return cut(name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Z}]+/gu, " "), max);
}
