// @vitest-environment node
// Property test (P1-14): a seeded PRNG generates 2 000 strings from a hostile alphabet plus the
// valid prefixes; parseLink, parseToken and fromB64u must either return or throw a CryptoError —
// never any other error, never a panic. Fixed seed: deterministic.
import { describe, expect, it } from "vitest";
import { CryptoError } from "./errors";
import { parseLink } from "./link";
import { parseToken } from "./token";
import { fromB64u } from "./b64u";

// Valid seeds from the shared vectors, so the property test also exercises the success paths.
const vectors = import.meta.glob("../../../testdata/vectors/crypto.json", { eager: true, import: "default" }) as Record<
  string,
  { links: { input: string }[]; tokens: { input: string }[] }
>;
const vectorFile = Object.values(vectors)[0];
const VALID_LINKS = vectorFile?.links.map((l) => l.input) ?? [];
const VALID_TOKENS = vectorFile?.tokens.map((t) => t.input) ?? [];

// mulberry32: small deterministic PRNG.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_=+/#&:.% \t";
const PREFIXES = ["https://", "http://", "kan_local_", "kan_web_", "/r/", "#k=", "&t="];

function randomString(rand: () => number): string {
  const len = Math.floor(rand() * 120);
  let s = "";
  if (rand() < 0.4) s += PREFIXES[Math.floor(rand() * PREFIXES.length)] ?? "";
  for (let i = 0; i < len; i++) s += ALPHABET[Math.floor(rand() * ALPHABET.length)] ?? "";
  return s;
}

describe("fuzz parseLink / parseToken / fromB64u (seeded, deterministic)", () => {
  it("2000 random strings: only CryptoError or a valid result", () => {
    const rand = mulberry32(0x5eed1234);
    let links = 0;
    let tokens = 0;
    let decoded = 0;
    const inputs: string[] = [...VALID_LINKS, ...VALID_TOKENS];
    for (let i = 0; i < 2000; i++) inputs.push(randomString(rand));
    for (const s of inputs) {
      try {
        const l = parseLink(s);
        links += 1;
        expect(l.key).toHaveLength(32);
        expect(l.secret).toHaveLength(32);
        expect(l.host).toBe(l.host.toLowerCase());
        // String() is stable: parse(format(l)) formats the same.
        expect(parseLink(l.host + "/r/" + l.roomId + "#k=" + b64uOf(l.key) + "&t=" + b64uOf(l.secret)).roomId).toBe(l.roomId);
      } catch (err) {
        expect(err, `parseLink threw a non-CryptoError for ${JSON.stringify(s.slice(0, 60))}`).toBeInstanceOf(CryptoError);
      }
      try {
        const t = parseToken(s);
        tokens += 1;
        expect(["local", "web"]).toContain(t.kind);
      } catch (err) {
        expect(err, `parseToken threw a non-CryptoError for ${JSON.stringify(s.slice(0, 60))}`).toBeInstanceOf(CryptoError);
      }
      try {
        const b = fromB64u(s);
        decoded += 1;
        expect(b).toBeInstanceOf(Uint8Array);
      } catch (err) {
        expect(err, `fromB64u threw a non-CryptoError for ${JSON.stringify(s.slice(0, 60))}`).toBeInstanceOf(CryptoError);
      }
    }
    // The vector seeds must succeed, otherwise the test proves nothing.
    expect(VALID_LINKS.length).toBeGreaterThan(0);
    expect(VALID_TOKENS.length).toBeGreaterThan(0);
    expect(links).toBeGreaterThanOrEqual(VALID_LINKS.length);
    expect(tokens).toBeGreaterThanOrEqual(VALID_TOKENS.length);
    expect(decoded).toBeGreaterThan(0);
  });
});

// b64uOf re-encodes bytes as base64url without padding (what formatLink uses).
function b64uOf(b: Uint8Array): string {
  let s = "";
  for (const byte of b) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
