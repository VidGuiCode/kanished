// Who asks when an AI app signs in (P3-08c, PROTOCOL.md §12): what its return address says about it. Everybody can
// register an app with any name, so only the address tells the person where the access goes.
import { cut } from "../model/validate";

// KNOWN are whole addresses, not hosts: a page of the same website that only passes visitors on could be registered
// as well.
const KNOWN = /^https:\/\/(claude\.ai\/api\/mcp\/auth_callback|chatgpt\.com\/connector(_platform_oauth_redirect|\/oauth\/[A-Za-z0-9_-]+))$/;

export interface Asker {
  at: string; // where the answer goes, in full
  short: string; // the same as a name: the host, or the scheme of an app with an address scheme of its own
  isLocal: boolean; // a program on the person's own device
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
  if (/^https?:$/.test(protocol)) return { at: host, short: host, isLocal, isKnown: isLocal || KNOWN.test(address) };
  const short = protocol.slice(0, -1);
  // Such a scheme has a dot (RFC 8252 §7.1). The others can do something in this page.
  return short.includes(".") ? { at: `an app on this device (${short})`, short, isLocal: false, isKnown: false } : null;
}

// plainName is the name that an app gives itself, without control and direction characters, which could change how
// the text around it reads. It has at most max characters.
export function plainName(name: string, max: number): string {
  return cut(name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Z}]+/gu, " "), max);
}
