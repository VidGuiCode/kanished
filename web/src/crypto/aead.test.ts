// @vitest-environment node
import { describe, expect, it } from "vitest";
import { aad, importKey, isPurpose, open, seal, sealWithNonce } from "./aead";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { newKey } from "./secrets";

const room1 = "AAAAAAAAAAAAAAAAAAAAAA";
const room2 = "AQIDBAUGBwgJCgsMDQ4PEA";

describe("aead", () => {
  it("exposes WebCrypto subtle in the test environment", () => {
    expect(crypto.subtle).toBeDefined();
  });

  it("aad formats kanished/1/<roomId>/<purpose>", () => {
    expect(new TextDecoder().decode(aad(room1, "event"))).toBe(`kanished/1/${room1}/event`);
  });

  it("importKey rejects a 31-byte key with bad_key", async () => {
    await expect(importKey(new Uint8Array(31))).rejects.toMatchObject({ code: "bad_key" });
  });

  it("round-trips empty, short and 64 KiB plaintexts with every purpose and a random nonce", async () => {
    const key = await importKey(newKey());
    const plaintexts = [new Uint8Array(0), new TextEncoder().encode("hello"), new Uint8Array(64 * 1024).fill(0x78)];
    for (const purpose of ["event", "snapshot", "token-name", "presence"]) {
      for (const pt of plaintexts) {
        const blob = await seal(key, room1, purpose, pt);
        const back = await open(key, room1, purpose, blob);
        expect(back).toEqual(pt);
      }
    }
  });

  it("two seals of the same plaintext differ (random nonce)", async () => {
    const key = await importKey(newKey());
    const pt = new TextEncoder().encode("same");
    const b1 = await seal(key, room1, "event", pt);
    const b2 = await seal(key, room1, "event", pt);
    expect(b1).not.toBe(b2);
  });

  it("open fails with the right code for wrong key, room, purpose and damaged blobs", async () => {
    const key = await importKey(newKey());
    const otherKey = await importKey(newKey());
    const blob = await seal(key, room1, "event", new TextEncoder().encode("hello"));
    const raw = fromB64u(blob);

    // Every single-bit flip of every byte position fails with a CryptoError, never a raw error.
    for (let i = 0; i < raw.length; i++) {
      const damaged = new Uint8Array(raw);
      damaged[i] = (damaged[i] ?? 0) ^ 0x01;
      await expect(open(key, room1, "event", b64u(damaged))).rejects.toBeInstanceOf(CryptoError);
    }

    const cases: Array<[string, CryptoKey, string, string, string, string]> = [
      ["wrong key", otherKey, room1, "event", blob, "decrypt"],
      ["wrong room", key, room2, "event", blob, "decrypt"],
      ["wrong purpose", key, room1, "snapshot", blob, "decrypt"],
      ["bad purpose", key, room1, "card", blob, "bad_purpose"],
      ["bad room id", key, "short", "event", blob, "bad_room_id"],
      ["empty blob", key, room1, "event", "", "bad_blob"],
      ["not b64u", key, room1, "event", `+${blob.slice(1)}`, "bad_blob"],
      ["version 0x02", key, room1, "event", b64u(new Uint8Array([0x02, ...raw.slice(1)])), "unsupported_blob_version"],
      ["version 0x00", key, room1, "event", b64u(new Uint8Array([0x00, ...raw.slice(1)])), "unsupported_blob_version"],
      ["truncated to 28 bytes", key, room1, "event", b64u(raw.slice(0, 28)), "bad_blob"],
      ["only version byte", key, room1, "event", b64u(raw.slice(0, 1)), "bad_blob"],
    ];
    for (const [name, k, r, p, b, code] of cases) {
      await expect(open(k, r, p, b)).rejects.toMatchObject({ name: "CryptoError", code });
      expect(name).toBeTruthy();
    }
  });

  it("sealWithNonce validates purpose, room id and nonce length", async () => {
    const key = await importKey(newKey());
    await expect(sealWithNonce(key, "short", "event", new Uint8Array(12), new Uint8Array(0))).rejects.toMatchObject({
      code: "bad_room_id",
    });
    await expect(sealWithNonce(key, room1, "card", new Uint8Array(12), new Uint8Array(0))).rejects.toMatchObject({
      code: "bad_purpose",
    });
    await expect(sealWithNonce(key, room1, "event", new Uint8Array(11), new Uint8Array(0))).rejects.toBeInstanceOf(
      CryptoError,
    );
  });

  it("isPurpose accepts exactly the eight purposes", () => {
    expect(isPurpose("event")).toBe(true);
    expect(isPurpose("snapshot")).toBe(true);
    expect(isPurpose("token-name")).toBe(true);
    expect(isPurpose("presence")).toBe(true);
    expect(isPurpose("ai-key")).toBe(true);
    expect(isPurpose("ai-owner-key")).toBe(true);
    expect(isPurpose("ai-list")).toBe(true);
    expect(isPurpose("my-boards")).toBe(true);
    expect(isPurpose("my-board")).toBe(false);
    expect(isPurpose("card")).toBe(false);
  });

  it("a CryptoError message never contains the blob", async () => {
    const key = await importKey(newKey());
    const blob = await seal(key, room1, "event", new TextEncoder().encode("hello"));
    try {
      await open(key, room2, "event", blob);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CryptoError);
      expect((e as Error).message).not.toContain(blob);
      for (let i = 0; i + 8 <= blob.length; i++) {
        expect((e as Error).message).not.toContain(blob.slice(i, i + 8));
      }
    }
  });
});
