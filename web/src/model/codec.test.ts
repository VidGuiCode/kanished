// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importKey, seal } from "../crypto/aead";
import { CryptoError } from "../crypto/errors";
import { newKey } from "../crypto/secrets";
import { b64u, fromB64u } from "../crypto/b64u";
import cryptoVectors from "../../../testdata/vectors/crypto.json";
import { blobSize, decryptEnvelope, encryptPayload, isFutureEvent, parsePayload, PayloadError, validatePayload } from "./codec";
import type { Envelope, Payload } from "./types";

const room1 = "AAAAAAAAAAAAAAAAAAAAAA";

describe("codec", () => {
  it("round-trips a payload", async () => {
    const key = await importKey(newKey());
    const p: Payload = {
      v: 1,
      type: "card.created",
      by: "memberAna01",
      at: 1795770000000,
      data: { cardId: "card0000001", columnId: "colTodo0001", title: "Hello <b> & \"q\"", after: null },
    };
    const blob = await encryptPayload(key, room1, p);
    const back = await decryptEnvelope(key, room1, { seq: 1, id: "evt0000000000000000001", actor: "link:owner", ts: 1795770001000, blob });
    expect(back).toEqual(p);
  });

  it("wrong key throws CryptoError code decrypt", async () => {
    const key = await importKey(newKey());
    const other = await importKey(newKey());
    const blob = await encryptPayload(key, room1, { v: 1, type: "card.deleted", by: "memberAna01", at: 1, data: { cardId: "card0000001" } });
    await expect(decryptEnvelope(other, room1, { seq: 1, id: "e", actor: "link:owner", ts: 1, blob })).rejects.toMatchObject({
      name: "CryptoError",
      code: "decrypt",
    });
  });

  it("non-JSON plaintext and invalid payloads throw PayloadError", async () => {
    const key = await importKey(newKey());
    const notJSON = await seal(key, room1, "event", new TextEncoder().encode("not json"));
    await expect(decryptEnvelope(key, room1, { seq: 1, id: "e", actor: "link:owner", ts: 1, blob: notJSON })).rejects.toBeInstanceOf(PayloadError);
    const badPayload = await seal(key, room1, "event", new TextEncoder().encode(JSON.stringify({ v: 2, type: "card.deleted", by: "memberAna01", at: 1, data: {} })));
    await expect(decryptEnvelope(key, room1, { seq: 1, id: "e", actor: "link:owner", ts: 1, blob: badPayload })).rejects.toBeInstanceOf(PayloadError);
  });

  it("isFutureEvent finds the two payloads that can come from a newer version", async () => {
    const key = await importKey(newKey());
    const sealText = async (text: string): Promise<string> => seal(key, room1, "event", new TextEncoder().encode(text));
    const env = (blob: string): Envelope => ({ seq: 1, id: "e", actor: "link:owner", ts: 1, blob });

    // An unknown type and a v other than 1 may come from a newer format version (§4.6).
    const unknownType = await sealText(JSON.stringify({ v: 1, type: "card.invented", by: "memberAna01", at: 1, data: {} }));
    const futureV = await sealText(JSON.stringify({ v: 2, type: "card.deleted", by: "memberAna01", at: 1, data: { cardId: "card0000001" } }));
    for (const blob of [unknownType, futureV]) {
      const err = await decryptEnvelope(key, room1, env(blob)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PayloadError);
      expect(isFutureEvent(err)).toBe(true);
    }

    // Not JSON, a broken payload, a wrong key and a plain error are not future events.
    const notJSON = await sealText("not json");
    const badData = await sealText(JSON.stringify({ v: 1, type: "card.deleted", by: "memberAna01", at: 1, data: { cardId: "nope" } }));
    for (const blob of [notJSON, badData]) {
      const err = await decryptEnvelope(key, room1, env(blob)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PayloadError);
      expect(isFutureEvent(err)).toBe(false);
    }
    const wrongKey = await seal(await importKey(newKey()), room1, "event", new TextEncoder().encode("{}"));
    expect(isFutureEvent(await decryptEnvelope(key, room1, env(wrongKey)).catch((e: unknown) => e))).toBe(false);
    expect(isFutureEvent(new Error("boom"))).toBe(false);
    expect(isFutureEvent(undefined)).toBe(false);
  });

  it("decryptEnvelope reads the text as Go does: no byte order mark, no lone surrogate", async () => {
    const key = await importKey(newKey());
    const text = '{"v":1,"type":"room.renamed","by":"memberAna01","at":1,"data":{"name":"a\\ud800"}}';
    const open = async (plain: string): Promise<Payload> =>
      decryptEnvelope(key, room1, { seq: 1, id: "e", actor: "link:owner", ts: 1, blob: await seal(key, room1, "event", new TextEncoder().encode(plain)) });
    expect((await open(text)).data).toEqual({ name: "a\ufffd" });
    const err = await open(`\ufeff${text}`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayloadError);
    expect(isFutureEvent(err)).toBe(false);
  });

  it("blobSize is the length of the blob, before anything is encrypted", async () => {
    const key = await importKey(newKey());
    for (const text of ["a", "ab", "abc", "ünï🚀", '"\n']) {
      const p: Payload = { v: 1, type: "room.renamed", by: "memberAna01", at: 1, data: { name: text } };
      expect(blobSize(p), text).toBe((await encryptPayload(key, room1, p)).length);
    }
  });

  it("encryptPayload throws before encrypting an invalid payload", async () => {
    const key = await importKey(newKey());
    await expect(encryptPayload(key, room1, { v: 1, type: "card.deleted", by: "ai", at: 1, data: {} })).rejects.toBeInstanceOf(PayloadError);
  });

  it("decrypts the event payload json case of crypto.json", async () => {
    const sc = cryptoVectors.seal.find((c) => c.name === "event payload json");
    expect(sc).toBeDefined();
    const key = await importKey(fromB64u(sc!.key));
    const env: Envelope = { seq: 1, id: "evt0000000000000000001", actor: "link:owner", ts: 1795770001000, blob: sc!.blob };
    const p = await decryptEnvelope(key, sc!.roomId, env);
    expect(p.type).toBe("card.created");
    expect(p.by).toBe("memberAna01");
    expect(p.at).toBe(1795770000000);
    expect(p.data).toEqual({ cardId: "card0000001", columnId: "colTodo0001", title: "Hello", after: null });
    // The same blob opens with the crypto module directly.
    const { open } = await import("../crypto/aead");
    const pt = await open(key, sc!.roomId, "event", sc!.blob);
    expect(new TextDecoder().decode(pt)).toBe(sc!.plaintext);
    expect(b64u(new TextEncoder().encode(sc!.plaintext))).toBeTruthy();
  });

  it("parsePayload parses JSON with JSON.parse's key rules", () => {
    const parsePayloadText = (text: string): unknown => parsePayload(new TextEncoder().encode(text));
    expect(parsePayloadText('{"v":1,"type":"card.deleted"}')).toEqual({ v: 1, type: "card.deleted" });
    // PROTOCOL.md §4.2 "Decoding the payload": the last duplicate key wins.
    expect(parsePayloadText('{"a":1,"a":2}')).toEqual({ a: 2 });
    // Text that is not JSON gives undefined, so apply() counts the event as ignored.
    expect(parsePayloadText('{"v":1,')).toBeUndefined();
    // JSON null is parsed, not "not JSON": validatePayload then refuses it.
    expect(parsePayloadText("null")).toBeNull();
  });

  it("validatePayload is re-exported", () => {
    expect(validatePayload({ v: 1, type: "card.deleted", by: "memberAna01", at: 1, data: { cardId: "card0000001" } }).ok).toBe(true);
  });

  it("CryptoError is the crypto module's error", () => {
    expect(new CryptoError("decrypt").code).toBe("decrypt");
  });
});
