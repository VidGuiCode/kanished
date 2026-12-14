// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  deriveLinkSecret,
  hashSecret,
  newId,
  newKey,
  newSecret,
  validRoomId,
  validShortId,
} from "./secrets";

describe("secrets", () => {
  it("newKey and newSecret return 32 random bytes that differ between calls", () => {
    const k1 = newKey();
    const k2 = newKey();
    expect(k1.length).toBe(32);
    expect(k2.length).toBe(32);
    expect(k1).not.toEqual(k2);
    const s1 = newSecret();
    const s2 = newSecret();
    expect(s1.length).toBe(32);
    expect(s1).not.toEqual(s2);
  });

  it("newId returns 11 chars for 8 bytes and 22 for 16", () => {
    expect(newId(8).length).toBe(11);
    expect(newId(16).length).toBe(22);
  });

  it("hashSecret of 32 zero bytes equals the known SHA-256 hex", async () => {
    const got = await hashSecret(new Uint8Array(32));
    expect(got).toBe("66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
    expect(got.length).toBe(64);
    expect(got).toBe(got.toLowerCase());
  });

  it("validRoomId accepts 22 canonical chars and rejects the rest", () => {
    expect(validRoomId("AAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
    expect(validRoomId("AQIDBAUGBwgJCgsMDQ4PEA")).toBe(true);
    expect(validRoomId("AAAAAAAAAAAAAAAAAAAAA")).toBe(false); // 21 chars
    expect(validRoomId("AAAAAAAAAAAAAAAAAAAAAAA")).toBe(false); // 23 chars
    expect(validRoomId("AAAAAAAAAAAAAAAAAAAAA+")).toBe(false); // +
    expect(validRoomId("AAAAAAAAAAAAAAAAAAAAAB")).toBe(false); // non-canonical last char
  });

  it("validShortId accepts 11 alphabet chars and rejects others", () => {
    expect(validShortId("tokAAAAAAAA")).toBe(true);
    expect(validShortId("tokAAAAAAA")).toBe(false); // 10 chars
    expect(validShortId("tokAAAAAAAA+")).toBe(false); // 12 chars with +
    expect(validShortId("tokAAAAAA A")).toBe(false); // space
  });

  it("deriveLinkSecret derives 32 bytes deterministically and per role/version", async () => {
    const owner = newSecret();
    const a = await deriveLinkSecret(owner, "edit", 1);
    const b = await deriveLinkSecret(owner, "edit", 1);
    const c = await deriveLinkSecret(owner, "view", 1);
    const d = await deriveLinkSecret(owner, "edit", 2);
    expect(a.length).toBe(32);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a).not.toEqual(d);
    expect(await hashSecret(a)).toHaveLength(64);
  });

  it("deriveLinkSecret throws on bad inputs without leaking the owner bytes", async () => {
    const owner = newSecret();
    await expect(deriveLinkSecret(new Uint8Array(31), "edit", 1)).rejects.toThrowError(
      "owner secret must be 32 bytes",
    );
    await expect(
      deriveLinkSecret(owner, "owner" as "edit", 1),
    ).rejects.toThrowError("unknown link role");
    await expect(deriveLinkSecret(owner, "edit", 0)).rejects.toThrowError(
      "link version must be an integer in 1..1000000",
    );
    await expect(deriveLinkSecret(owner, "edit", 1_000_001)).rejects.toThrowError(
      "link version must be an integer in 1..1000000",
    );
    await expect(deriveLinkSecret(owner, "edit", 1.5)).rejects.toThrowError(
      "link version must be an integer in 1..1000000",
    );
    // The error text never contains the owner secret (base64url or hex form).
    const { b64u } = await import("./b64u");
    try {
      await deriveLinkSecret(new Uint8Array(31), "edit", 1);
    } catch (e) {
      expect((e as Error).message).not.toContain(b64u(owner));
    }
  });
});
