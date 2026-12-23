// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importKey, open, seal } from "./aead";
import {
  aiAuth,
  aiOwnerKey,
  aiWrapKey,
  formatAiToken,
  newAiToken,
  openListKey,
  parseAiToken,
  sealListKey,
  validConnectionId,
} from "./ai";
import { newId, newKey, newSecret } from "./secrets";

describe("AI token", () => {
  it("a new token is 32 random bytes and is written as 50 characters", () => {
    const token = newAiToken();
    expect(token.length).toBe(32);
    expect(token).not.toEqual(newAiToken());
    expect(formatAiToken(token)).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    expect(parseAiToken(formatAiToken(token))).toEqual(token);
  });

  it("refuses to write a token of another length", () => {
    expect(() => formatAiToken(new Uint8Array(31))).toThrow("invalid token");
    expect(() => formatAiToken(new Uint8Array(0))).toThrow("invalid token");
  });

  it("an error holds nothing of the token", () => {
    const text = formatAiToken(newAiToken());
    for (const bad of [text.slice(1), text.slice(0, -1), `${text}x`, text.replace("_ai_", "_AI_")]) {
      expect(() => parseAiToken(bad)).toThrow(/^invalid token$/);
    }
  });
});

describe("secrets of an AI connection", () => {
  it("every derived secret is another one", async () => {
    const x = newSecret();
    const all = [x, await aiAuth(x), await aiOwnerKey(x), await aiWrapKey(x)];
    expect(new Set(all.map((s) => s.join())).size).toBe(4);
  });

  it("a secret of another length is refused", async () => {
    for (const derive of [aiAuth, aiOwnerKey, aiWrapKey]) {
      await expect(derive(new Uint8Array(16))).rejects.toMatchObject({ code: "bad_key" });
    }
  });

  it("a connection id has the form of a room id", () => {
    expect(validConnectionId(newId(16))).toBe(true);
    expect(validConnectionId(newId(8))).toBe(false);
  });
});

describe("sealed list key", () => {
  it("both copies open to the list key, each only with its own key and purpose", async () => {
    const c = newId(16);
    const listKey = newKey();
    const w = await importKey(await aiWrapKey(newAiToken()));
    const m = await importKey(await aiOwnerKey(newSecret()));
    const wrapped = await sealListKey(w, c, "ai-key", listKey);
    const mine = await sealListKey(m, c, "ai-owner-key", listKey);
    expect(await openListKey(w, c, "ai-key", wrapped)).toEqual(listKey);
    expect(await openListKey(m, c, "ai-owner-key", mine)).toEqual(listKey);
    for (const wrong of [
      () => openListKey(m, c, "ai-key", wrapped),
      () => openListKey(w, c, "ai-owner-key", wrapped),
      () => openListKey(w, newId(16), "ai-key", wrapped),
      () => openListKey(m, c, "ai-key", mine),
    ]) {
      await expect(wrong()).rejects.toMatchObject({ code: "decrypt" });
    }
  });

  it("only 32 bytes are a list key", async () => {
    const c = newId(16);
    const key = await importKey(newKey());
    await expect(sealListKey(key, c, "ai-key", new Uint8Array(33))).rejects.toMatchObject({ code: "bad_key" });
    const blob = await seal(key, c, "ai-key", new Uint8Array(33));
    await expect(openListKey(key, c, "ai-key", blob)).rejects.toMatchObject({ code: "bad_key" });
  });

  it("a blob of one purpose or id never opens as another", async () => {
    const key = await importKey(newKey());
    const purposes = ["event", "snapshot", "token-name", "presence", "ai-key", "ai-owner-key", "ai-list", "my-boards"];
    const id = newId(16);
    const plaintext = newKey();
    for (const from of purposes) {
      const blob = await seal(key, id, from, plaintext);
      for (const to of purposes) {
        const opened = open(key, id, to, blob);
        if (from === to) expect(await opened).toEqual(plaintext);
        else await expect(opened).rejects.toMatchObject({ code: "decrypt" });
      }
      await expect(open(key, newId(16), from, blob)).rejects.toMatchObject({ code: "decrypt" });
    }
  });
});
