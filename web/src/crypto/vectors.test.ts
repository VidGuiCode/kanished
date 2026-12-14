// @vitest-environment node
// Runs every case of testdata/vectors/crypto.json (generated and checked by Go
// internal/crypto, PROTOCOL.md §13) against this TypeScript implementation, so both sides are
// proven byte-for-byte equal.
import { describe, expect, it } from "vitest";
import vectors from "../../../testdata/vectors/crypto.json";
import { aad, importKey, open, sealWithNonce } from "./aead";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { formatLink, parseLink } from "./link";
import { deriveLinkSecret, hashSecret, validRoomId } from "./secrets";
import { formatToken, parseToken } from "./token";

describe("crypto vectors (testdata/vectors/crypto.json)", () => {
  it("the file exists, has version 1 and every section is non-empty", () => {
    expect(vectors.version).toBe(1);
    expect(vectors.b64u.length).toBeGreaterThanOrEqual(7);
    expect(vectors.b64uErrors.length).toBeGreaterThanOrEqual(7);
    expect(vectors.hash.length).toBeGreaterThanOrEqual(2);
    expect(vectors.seal.length).toBeGreaterThanOrEqual(6);
    expect(vectors.openErrors.length).toBeGreaterThanOrEqual(12);
    expect(vectors.links.length).toBeGreaterThanOrEqual(4);
    expect(vectors.linkErrors.length).toBeGreaterThanOrEqual(15);
    expect(vectors.tokens.length).toBeGreaterThanOrEqual(2);
    expect(vectors.tokenErrors.length).toBeGreaterThanOrEqual(12);
    expect(vectors.linkSecrets.length).toBeGreaterThanOrEqual(5);
    expect(vectors.linkSecretErrors.length).toBeGreaterThanOrEqual(4);
  });

  it("exposes WebCrypto subtle", () => {
    expect(crypto.subtle).toBeDefined();
  });

  describe("b64u", () => {
    for (const c of vectors.b64u) {
      it(c.name, () => {
        const bytes = Uint8Array.from(atobHex(c.hex), (ch) => ch.charCodeAt(0));
        expect(b64u(bytes)).toBe(c.b64u);
        expect(Array.from(fromB64u(c.b64u)).map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(c.hex);
      });
    }
    function atobHex(hex: string): string {
      let out = "";
      for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      return out;
    }
  });

  describe("b64uErrors", () => {
    for (const c of vectors.b64uErrors) {
      it(c.name, () => {
        expect(() => fromB64u(c.input)).toThrowError(CryptoError);
        try {
          fromB64u(c.input);
        } catch (e) {
          expect((e as CryptoError).code).toBe("bad_b64u");
        }
      });
    }
  });

  describe("hash", () => {
    for (const c of vectors.hash) {
      it(c.name, async () => {
        expect(await hashSecret(fromB64u(c.secret))).toBe(c.hash);
      });
    }
  });

  describe("seal", () => {
    for (const c of vectors.seal) {
      it(c.name, async () => {
        const key = await importKey(fromB64u(c.key));
        const nonce = fromB64u(c.nonce);
        const plaintext = new TextEncoder().encode(c.plaintext);
        const blob = await sealWithNonce(key, c.roomId, c.purpose, nonce, plaintext);
        expect(blob).toBe(c.blob);
        expect(b64u(aad(c.roomId, c.purpose))).toBe(c.aad);
        expect(await open(key, c.roomId, c.purpose, c.blob)).toEqual(plaintext);
      });
    }
  });

  describe("openErrors", () => {
    for (const c of vectors.openErrors) {
      it(c.name, async () => {
        const key = await importKey(fromB64u(c.key));
        await expect(open(key, c.roomId, c.purpose, c.blob)).rejects.toMatchObject({
          name: "CryptoError",
          code: c.error,
        });
      });
    }
  });

  describe("links", () => {
    for (const c of vectors.links) {
      it(c.name, () => {
        const l = parseLink(c.input);
        expect(l.host).toBe(c.host);
        expect(l.roomId).toBe(c.roomId);
        expect(b64u(l.key)).toBe(c.key);
        expect(b64u(l.secret)).toBe(c.secret);
        expect(formatLink(l)).toBe(c.formatted);
        const again = parseLink(c.formatted);
        expect(formatLink(again)).toBe(c.formatted);
      });
    }
  });

  describe("linkErrors", () => {
    for (const c of vectors.linkErrors) {
      it(c.name, () => {
        try {
          parseLink(c.input);
          expect.unreachable("parseLink did not throw");
        } catch (e) {
          expect(e).toBeInstanceOf(CryptoError);
          expect((e as CryptoError).code).toBe("bad_link");
        }
      });
    }
  });

  describe("tokens", () => {
    for (const c of vectors.tokens) {
      it(c.name, () => {
        const t = parseToken(c.input);
        expect(t.kind).toBe(c.kind);
        expect(t.url).toBe(c.url);
        expect(t.roomId).toBe(c.roomId);
        expect(t.tokenId).toBe(c.tokenId);
        expect(b64u(t.secret)).toBe(c.secret);
        expect(b64u(t.key)).toBe(c.key);
        expect(formatToken(t)).toBe(c.formatted);
      });
    }
  });

  describe("tokenErrors", () => {
    for (const c of vectors.tokenErrors) {
      it(c.name, () => {
        try {
          parseToken(c.input);
          expect.unreachable("parseToken did not throw");
        } catch (e) {
          expect(e).toBeInstanceOf(CryptoError);
          expect((e as CryptoError).code).toBe("bad_token");
        }
      });
    }
  });

  describe("linkSecrets", () => {
    for (const c of vectors.linkSecrets) {
      it(c.name, async () => {
        const secret = await deriveLinkSecret(fromB64u(c.owner), c.role as "edit" | "view", c.version);
        expect(b64u(secret)).toBe(c.secret);
        expect(await hashSecret(secret)).toBe(c.hash);
      });
    }
  });

  describe("linkSecretErrors", () => {
    for (const c of vectors.linkSecretErrors) {
      it(c.name, async () => {
        await expect(
          deriveLinkSecret(fromB64u(c.owner), c.role as "edit" | "view", c.version),
        ).rejects.toThrowError();
      });
    }
  });

  it("validRoomId agrees with the vector room ids", () => {
    for (const c of vectors.links) expect(validRoomId(c.roomId)).toBe(true);
  });
});
