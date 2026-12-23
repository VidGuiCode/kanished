// @vitest-environment node
// Runs testdata/vectors/ai.json (PROTOCOL.md §13) against the browser's code for AI connections and
// personal codes. Go runs the same file in internal/crypto and internal/ailist; the merges are
// checked in device/merge.test.ts.
import { describe, expect, it } from "vitest";
import vectors from "../../../testdata/vectors/ai.json";
import { importKey, open, sealWithNonce, type Purpose } from "./aead";
import {
  aiAuth,
  aiOwnerKey,
  aiWrapKey,
  formatAiToken,
  openListKey,
  parseAiToken,
  validConnectionId,
  type ListKeyPurpose,
} from "./ai";
import { formatAiList, openAiList, parseAiList } from "./ai-list";
import { b64u, fromB64u } from "./b64u";
import { codeAuth, codeListKey, formatCode, parseCode } from "./code";
import { CryptoError, type CryptoErrorCode } from "./errors";
import { formatMyBoards, openMyBoards, parseMyBoards } from "./my-boards";
import { padRecord, recordId, type RecordPurpose } from "./record";
import { hashSecret } from "./secrets";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

// codeOf returns the code of the CryptoError that f throws. Its message must be a fixed text: words
// and nothing of the input.
async function codeOf(f: () => unknown): Promise<CryptoErrorCode> {
  try {
    await f();
  } catch (e) {
    expect(e).toBeInstanceOf(CryptoError);
    expect((e as CryptoError).message).toMatch(/^[a-z0-9 ]+(: [a-z ]+)?$/);
    return (e as CryptoError).code;
  }
  return expect.unreachable("nothing was thrown");
}

describe("AI connection and personal code vectors (testdata/vectors/ai.json)", () => {
  it("has version 1 and every section", () => {
    expect(vectors.version).toBe(1);
    const atLeast: [unknown[], number][] = [
      [vectors.aiTokens, 3],
      [vectors.aiTokenErrors, 20],
      [vectors.derive, 10],
      [vectors.recordIds, 2],
      [vectors.keyBlobs, 3],
      [vectors.listBlobs, 6],
      [vectors.openErrors, 26],
      [vectors.aiLists, 14],
      [vectors.aiListErrors, 45],
      [vectors.myBoards, 11],
      [vectors.myBoardsErrors, 49],
      [vectors.codes, 9],
      [vectors.codeErrors, 22],
    ];
    for (const [section, n] of atLeast) expect(section.length).toBeGreaterThanOrEqual(n);
  });

  describe("aiTokens", () => {
    it.each(vectors.aiTokens)("$name", async (c) => {
      const token = parseAiToken(c.input);
      expect(b64u(token)).toBe(c.secret);
      expect(await hashSecret(token)).toBe(c.hash);
      expect(formatAiToken(token)).toBe(c.input);
    });
  });

  describe("aiTokenErrors", () => {
    it.each(vectors.aiTokenErrors)("$name", async (c) => {
      expect(await codeOf(() => parseAiToken(c.input))).toBe("bad_token");
    });
  });

  describe("derive", () => {
    const derivations: Record<string, (secret: Uint8Array) => Promise<Uint8Array>> = {
      "kanished ai v1/manage": aiAuth,
      "kanished ai v1/owner": aiOwnerKey,
      "kanished ai v1/wrap": aiWrapKey,
      "kanished code v1/auth": codeAuth,
      "kanished code v1/key": codeListKey,
    };
    it("has a case for every derivation", () => {
      const cases = new Set(vectors.derive.map((c) => `${c.salt}/${c.info}`));
      expect([...cases].sort()).toEqual(Object.keys(derivations).sort());
    });
    it.each(vectors.derive)("$name", async (c) => {
      const value = await derivations[`${c.salt}/${c.info}`]?.(fromB64u(c.secret));
      if (value === undefined) return expect.unreachable("unknown derivation");
      expect(b64u(value)).toBe(c.value);
      expect(await hashSecret(value)).toBe(c.hash);
    });
  });

  describe("recordIds", () => {
    it.each(vectors.recordIds)("$name", async (c) => {
      expect(await hashSecret(fromB64u(c.auth))).toBe(c.hash);
      expect(await recordId(fromB64u(c.auth))).toBe(c.id);
    });
  });

  describe("keyBlobs", () => {
    it.each(vectors.keyBlobs)("$name", async (c) => {
      expect(validConnectionId(c.id)).toBe(true);
      const key = await importKey(fromB64u(c.key));
      expect(await sealWithNonce(key, c.id, c.purpose, fromB64u(c.nonce), fromB64u(c.plaintext))).toBe(c.blob);
      expect(b64u(await openListKey(key, c.id, c.purpose as ListKeyPurpose, c.blob))).toBe(c.plaintext);
    });
  });

  describe("listBlobs", () => {
    it.each(vectors.listBlobs)("$name", async (c) => {
      const key = await importKey(fromB64u(c.key));
      const purpose = c.purpose as RecordPurpose;
      const padded = padRecord(purpose, c.text);
      expect(padded.length).toBe(c.length);
      expect(await sealWithNonce(key, c.id, purpose, fromB64u(c.nonce), padded)).toBe(c.blob);
      expect(await openAny(key, c.id, purpose, c.blob)).toStrictEqual(JSON.parse(c.text));
    });
  });

  describe("openErrors", () => {
    it.each(vectors.openErrors)("$name", async (c) => {
      const key = await importKey(fromB64u(c.key));
      expect(await codeOf(() => openAny(key, c.id, c.purpose as Purpose, c.blob))).toBe(c.error);
    });
  });

  describe("aiLists", () => {
    it.each(vectors.aiLists)("$name", (c) => {
      const list = parseAiList(utf8(c.text));
      expect(list.boards.map(({ r, t, s, k, n }) => ({ r, t, s, k, n }))).toStrictEqual(c.boards);
      expect(parseAiList(utf8(formatAiList(list)))).toStrictEqual(list);
    });
  });

  describe("aiListErrors", () => {
    it.each(vectors.aiListErrors)("$name", async (c) => {
      expect(await codeOf(() => parseAiList(utf8(c.text)))).toBe("bad_blob");
    });
  });

  describe("myBoards", () => {
    it.each(vectors.myBoards)("$name", (c) => {
      const list = parseMyBoards(utf8(c.text));
      expect(list).toStrictEqual(JSON.parse(c.text));
      expect(JSON.parse(formatMyBoards(list))).toStrictEqual(JSON.parse(c.text));
    });
  });

  describe("myBoardsErrors", () => {
    it.each(vectors.myBoardsErrors)("$name", async (c) => {
      expect(await codeOf(() => parseMyBoards(utf8(c.text)))).toBe("bad_blob");
    });
  });

  describe("codes", () => {
    it.each(vectors.codes)("$name", async (c) => {
      const secret = await parseCode(c.input);
      expect(b64u(secret)).toBe(c.secret);
      expect(await formatCode(secret)).toBe(c.formatted);
      expect(await parseCode(c.formatted)).toEqual(secret);
    });
  });

  describe("codeErrors", () => {
    it.each(vectors.codeErrors)("$name", async (c) => {
      expect(await codeOf(() => parseCode(c.input))).toBe("bad_code");
    });
  });

  // The 12 check bits let 1 mistake in 4096 pass; in this code none of the 894 does.
  it("codeTypos: 868 of 868 wrong characters and 26 of 26 swaps of neighbours are caught (100 %)", async () => {
    const chars = [...vectors.codeTypos.code.replaceAll("-", "")];
    const caught = async (input: string[]): Promise<number> => {
      try {
        await parseCode(input.join(""));
        return 0;
      } catch {
        return 1;
      }
    };
    const typed = (i: number, by: string[]): string[] => [...chars.slice(0, i), ...by, ...chars.slice(i + by.length)];
    const got = { wrongCharacters: 0, wrongCharactersCaught: 0, swaps: 0, swapsCaught: 0 };
    for (const [i, right] of chars.entries()) {
      for (const wrong of "0123456789ABCDEFGHJKMNPQRSTVWXYZ") {
        if (wrong === right) continue;
        got.wrongCharacters++;
        got.wrongCharactersCaught += await caught(typed(i, [wrong]));
      }
      const next = chars[i + 1];
      if (next === undefined || next === right) continue;
      got.swaps++;
      got.swapsCaught += await caught(typed(i, [next, right]));
    }
    expect({ code: vectors.codeTypos.code, ...got }).toEqual(vectors.codeTypos);
    expect(got).toEqual({ wrongCharacters: 868, wrongCharactersCaught: 868, swaps: 26, swapsCaught: 26 });
  });
});

// openAny opens and reads a blob of one of the four purposes of sealed records.
async function openAny(key: CryptoKey, id: string, purpose: Purpose, blob: string): Promise<unknown> {
  switch (purpose) {
    case "ai-key":
    case "ai-owner-key":
      return openListKey(key, id, purpose, blob);
    case "ai-list":
      return openAiList(key, id, blob);
    case "my-boards":
      return openMyBoards(key, id, blob);
    default:
      return open(key, id, purpose, blob);
  }
}
