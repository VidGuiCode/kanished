// @vitest-environment node
import { describe, expect, it } from "vitest";
import { codeAuth, codeListKey, formatCode, newCode, parseCode } from "./code";
import { CryptoError } from "./errors";

describe("personal code", () => {
  it("a new code is 16 random bytes, shown as 7 groups of 4 characters", async () => {
    const secret = newCode();
    expect(secret.length).toBe(16);
    expect(secret).not.toEqual(newCode());
    expect(await formatCode(secret)).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
  });

  it("500 random codes are read back, also in small letters and with letters for digits", async () => {
    for (let i = 0; i < 500; i++) {
      const secret = newCode();
      const code = await formatCode(secret);
      expect(await parseCode(code)).toEqual(secret);
      const typed = code.replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", i % 2 === 0 ? "I" : "l");
      expect(await parseCode(typed.toLowerCase())).toEqual(secret);
    }
  });

  it("a wrong code is refused with a fixed text that holds nothing of it", async () => {
    const code = await formatCode(newCode());
    for (const bad of ["", code.slice(1), `${code}0`, code.replace("-", "."), `${code}\n`]) {
      await expect(parseCode(bad)).rejects.toThrow(/^invalid code$/);
      await expect(parseCode(bad)).rejects.toBeInstanceOf(CryptoError);
    }
  });

  it("a secret of another length is refused everywhere", async () => {
    for (const f of [formatCode, codeAuth, codeListKey]) {
      await expect(f(new Uint8Array(15))).rejects.toMatchObject({ code: "bad_code" });
    }
  });

  it("the bearer secret and the list key are two secrets", async () => {
    const secret = newCode();
    expect(await codeAuth(secret)).not.toEqual(await codeListKey(secret));
  });
});
