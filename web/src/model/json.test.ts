// @vitest-environment node
// The rules themselves are proven against Go by testdata/vectors/decode.json and
// snapshots/content.json; here are the edges of the byte decoder and the cost of hostile input.
import { describe, expect, it } from "vitest";
import { decodeUtf8, isObject, MAX_JSON_DEPTH, parseJson, wellFormed } from "./json";

const BROKEN = "\ufffd";

describe("decodeUtf8", () => {
  it("keeps valid text of every length and a byte order mark", () => {
    const text = "\ufeffA\u007f\u0080\u07ff\u0800\ud7ff\ue000\uffff\u{10000}\u{10ffff}";
    expect(decodeUtf8(new TextEncoder().encode(text))).toBe(text);
    // The same text behind a broken byte takes the slow path and stays the same.
    expect(decodeUtf8(new Uint8Array([0xff, ...new TextEncoder().encode(text)]))).toBe(BROKEN + text);
  });

  it("gives one U+FFFD for each byte outside a valid sequence", () => {
    const cases: Array<[string, number[], string]> = [
      ["a lone continuation byte", [0x80], BROKEN],
      ["a cut two-byte sequence", [0xc3], BROKEN],
      ["a cut four-byte sequence", [0xf0, 0x9f, 0x98], BROKEN.repeat(3)],
      ["an overlong two-byte form", [0xc1, 0xbf], BROKEN.repeat(2)],
      ["an overlong three-byte form", [0xe0, 0x9f, 0xbf], BROKEN.repeat(3)],
      ["an overlong four-byte form", [0xf0, 0x8f, 0xbf, 0xbf], BROKEN.repeat(4)],
      ["a surrogate", [0xed, 0xa0, 0x80], BROKEN.repeat(3)],
      ["a value above U+10FFFF", [0xf4, 0x90, 0x80, 0x80], BROKEN.repeat(4)],
      ["a lead byte that does not exist", [0xf5, 0x41], `${BROKEN}A`],
      ["a cut sequence before a valid one", [0xe2, 0x82, 0xe2, 0x82, 0xac], `${BROKEN.repeat(2)}\u20ac`],
    ];
    for (const [name, bytes, want] of cases) expect(decodeUtf8(new Uint8Array(bytes)), name).toBe(want);
  });
});

describe("parseJson", () => {
  it("counts only brackets outside strings towards the depth", () => {
    const quoted = `"${"[".repeat(MAX_JSON_DEPTH + 1)}\\"["`;
    expect(parseJson(`[${quoted}]`)).toEqual([JSON.parse(quoted)]);
    expect(parseJson(`[${"[],".repeat(MAX_JSON_DEPTH)}[]]`)).toHaveLength(MAX_JSON_DEPTH + 1);
    expect(parseJson("[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH))).toBeDefined();
    expect(parseJson("[".repeat(MAX_JSON_DEPTH + 1) + "]".repeat(MAX_JSON_DEPTH + 1))).toBeUndefined();
  });

  it("stays linear on broken bytes, escapes and brackets", () => {
    const inputs = [
      new Uint8Array(1_000_000).fill(0xe2),
      new TextEncoder().encode(`"${"\\ud800".repeat(150_000)}"`),
      new TextEncoder().encode("[".repeat(1_000_000)),
    ];
    for (const bytes of inputs) {
      // The best of up to 3 runs: a busy machine only adds time.
      let elapsed = Infinity;
      for (let k = 0; k < 3 && elapsed >= 1000; k++) {
        const start = performance.now();
        parseJson(decodeUtf8(bytes));
        elapsed = Math.min(elapsed, performance.now() - start);
      }
      expect(elapsed).toBeLessThan(1000);
    }
  });
});

describe("wellFormed", () => {
  it("replaces a lone surrogate in every string and keeps the rest", () => {
    const data = { title: "Plan \ud83d draft \ud83d\ude00", n: 1, off: false, none: null, columns: [{ title: "\ude00\ud83d" }] };
    expect(wellFormed(data)).toEqual({ title: `Plan ${BROKEN} draft \u{1f600}`, n: 1, off: false, none: null, columns: [{ title: BROKEN + BROKEN }] });
    expect(data.title).toBe("Plan \ud83d draft \ud83d\ude00"); // the caller keeps its own object
    expect(wellFormed(undefined)).toBeUndefined();
    expect(wellFormed("")).toBe("");
  });

  it("gives what a reader makes of the unrepaired text", () => {
    for (const text of ["a\ud800", "\udc00b", "\ud800\ud800\udc00", "\ud83d\ude00", "\\ud800"]) {
      expect(parseJson(JSON.stringify(text)), JSON.stringify(text)).toBe(wellFormed(text));
    }
  });
});

describe("isObject", () => {
  it("takes neither a list nor null for an object", () => {
    expect([{}, { a: 1 }].every(isObject)).toBe(true);
    expect([null, undefined, [], "x", 1, true].some(isObject)).toBe(false);
  });
});
