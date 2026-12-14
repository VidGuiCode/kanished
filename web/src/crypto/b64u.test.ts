// @vitest-environment node
import { describe, expect, it } from "vitest";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";

describe("b64u", () => {
  it("round-trips lengths 0–40 and never emits =, + or /", () => {
    for (let n = 0; n <= 40; n++) {
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = (i * 7 + n) & 0xff;
      const s = b64u(b);
      expect(s).not.toMatch(/[=+/]/);
      expect(fromB64u(s)).toEqual(b);
    }
  });

  it("decodes the empty string to an empty array", () => {
    expect(fromB64u("")).toEqual(new Uint8Array(0));
  });

  it("rejects padding, standard base64, whitespace, length 1 mod 4 and trailing bits", () => {
    const bad = ["Zg==", "Zm9v+", "Zm9v/", "Zm 9v", "Zm9v\n", "Zm9v\r", "Zm9v\t", "Z", "Zh", "Zm9v=", "\x00"];
    for (const input of bad) {
      try {
        fromB64u(input);
        expect.unreachable(`fromB64u(${JSON.stringify(input)}) did not throw`);
      } catch (e) {
        expect(e).toBeInstanceOf(CryptoError);
        expect((e as CryptoError).code).toBe("bad_b64u");
      }
    }
  });

  it("encodes known values", () => {
    expect(b64u(new Uint8Array([0x66]))).toBe("Zg");
    expect(b64u(new TextEncoder().encode("foo"))).toBe("Zm9v");
    expect(b64u(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
  });
});
