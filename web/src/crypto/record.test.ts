// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importKey, seal } from "./aead";
import { ListFullError, maxRecordBytes, openRecord, padRecord, parseList, sealRecord } from "./record";
import { newId, newKey } from "./secrets";

describe("sealed records", () => {
  it.each([
    [1, 4096],
    [4095, 4096],
    [4096, 4096],
    [4097, 8192],
    [16_384, 16_384],
  ])("a text of %i bytes becomes %i bytes that end in spaces", (length, padded) => {
    const bytes = padRecord("ai-list", "x".repeat(length));
    expect(bytes).toHaveLength(padded);
    expect(new TextDecoder().decode(bytes)).toBe("x".repeat(length) + " ".repeat(padded - length));
  });

  it("the length is counted in bytes", () => {
    expect(padRecord("ai-list", "\u00e9".repeat(2049))).toHaveLength(8192);
  });

  it("an empty text is refused, one over the limit is too long", () => {
    expect(() => padRecord("my-boards", "")).toThrow("malformed blob: empty list");
    for (const purpose of ["ai-list", "my-boards"] as const) {
      const limit = maxRecordBytes[purpose];
      expect(padRecord(purpose, "x".repeat(limit))).toHaveLength(limit);
      expect(() => padRecord(purpose, "x".repeat(limit + 1))).toThrow(ListFullError);
    }
  });

  it("only whole blocks up to the limit are opened", async () => {
    const key = await importKey(newKey());
    const id = newId(16);
    const text = await openRecord(key, id, "my-boards", await sealRecord(key, id, "my-boards", "{}"));
    expect(new TextDecoder().decode(text)).toBe("{}".padEnd(4096));
    for (const length of [0, 1, 4095, 4097, 184_320 + 4096]) {
      const blob = await seal(key, id, "my-boards", new Uint8Array(length));
      await expect(openRecord(key, id, "my-boards", blob)).rejects.toMatchObject({ code: "bad_blob" });
    }
    const longest = await seal(key, id, "my-boards", new Uint8Array(184_320));
    expect(await openRecord(key, id, "my-boards", longest)).toHaveLength(184_320);
  });

  it("broken bytes read as U+FFFD, nesting over 10 000 levels is refused", () => {
    const text = new Uint8Array([...new TextEncoder().encode('{"v":1,"x":"'), 0xff, 0x22, 0x7d]);
    expect(parseList(text)).toEqual({ v: 1, x: "\ufffd" });
    const nested = (n: number): Uint8Array =>
      new TextEncoder().encode(`{"v":1,"x":${"[".repeat(n)}${"]".repeat(n)}}`);
    expect(parseList(nested(9_999)).v).toBe(1);
    expect(() => parseList(nested(10_000))).toThrow("malformed blob");
  });
});
