// Payload encryption (PROTOCOL.md §3–4): the blob of an envelope holds the UTF-8 JSON of a
// validated payload, sealed with purpose "event". A port of Go internal/events/codec.go.
import { open, seal } from "../crypto/aead";
import { decodeUtf8, encodeUtf8, parseJson } from "./json";
import { FUTURE, validatePayload, type Validation } from "./validate";
import type { Envelope, Payload } from "./types";

export { validatePayload };

// PayloadError is thrown when a blob's plaintext is not JSON or not a valid payload. Crypto
// failures are rethrown as CryptoError (e.g. code "decrypt" for a wrong key).
export class PayloadError extends Error {}

// isFutureEvent reports a payload that decrypted but has an unknown type or a v other than 1: it
// may come from a newer format version (PROTOCOL.md §4.6). Only the server knows whether it does,
// so the session asks for the room info before it writes another snapshot.
export const isFutureEvent = (err: unknown): boolean => err instanceof PayloadError && err.message === FUTURE;

// valid returns the payload of a check that found nothing wrong, and throws the reason of any other.
function valid(v: Validation): Payload {
  if (!v.ok) throw new PayloadError(v.reason);
  return v.payload;
}

// encryptPayload validates the payload (invalid → PayloadError before anything is encrypted),
// serialises it with JSON.stringify and seals it with purpose "event".
export async function encryptPayload(key: CryptoKey, roomId: string, payload: Payload): Promise<string> {
  valid(validatePayload(payload));
  return seal(key, roomId, "event", encodeUtf8(JSON.stringify(payload)));
}

// blobSize is the length of the blob that encryptPayload makes of a payload: base64url of the version, the
// nonce, the text and the tag.
export function blobSize(payload: Payload): number {
  return Math.ceil(((1 + 12 + encodeUtf8(JSON.stringify(payload)).length + 16) * 4) / 3);
}

// parsePayload reads a decrypted payload's bytes as Go DecodePayload does (PROTOCOL.md §4.2
// "Decoding the payload"). Returns undefined when they are not JSON; apply() then counts the event
// as ignored.
export function parsePayload(plaintext: Uint8Array): unknown {
  return parseJson(decodeUtf8(plaintext));
}

// decryptEnvelope opens the envelope's blob and decodes and validates the payload.
export async function decryptEnvelope(key: CryptoKey, roomId: string, env: Envelope): Promise<Payload> {
  return valid(validatePayload(parsePayload(await open(key, roomId, "event", env.blob))));
}
