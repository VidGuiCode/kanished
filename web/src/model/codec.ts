// Payload encryption (PROTOCOL.md §3–4): the blob of an envelope holds the UTF-8 JSON of a
// validated payload, sealed with purpose "event". A port of Go internal/events/codec.go.
import { open, seal } from "../crypto/aead";
import { validatePayload } from "./validate";
import type { Envelope, Payload } from "./types";

export { validatePayload };

// PayloadError is thrown when a blob's plaintext is not JSON or not a valid payload. Crypto
// failures are rethrown as CryptoError (e.g. code "decrypt" for a wrong key). reason is the fixed
// short text of the rule that failed (e.g. "unknown event type"); it never holds user text.
export class PayloadError extends Error {
  readonly code = "invalid_payload";
  readonly reason: string;

  constructor(reason: string) {
    super(`invalid payload: ${reason}`);
    this.name = "PayloadError";
    this.reason = reason;
  }
}

// isFutureEvent reports a payload that decrypted but has an unknown type or a v other than 1: it
// may come from a newer format version (PROTOCOL.md §4.6). Only the server knows whether it does,
// so the session asks for the room info before it writes another snapshot.
export function isFutureEvent(err: unknown): boolean {
  return err instanceof PayloadError && (err.reason === "unknown event type" || err.reason === "v must be 1");
}

// encryptPayload validates the payload (invalid → PayloadError before anything is encrypted),
// serialises it with JSON.stringify and seals it with purpose "event".
export async function encryptPayload(key: CryptoKey, roomId: string, payload: Payload): Promise<string> {
  const v = validatePayload(payload);
  if (!v.ok) throw new PayloadError(v.reason);
  return seal(key, roomId, "event", new TextEncoder().encode(JSON.stringify(payload)));
}

// parsePayloadText parses a decrypted payload's text with JSON.parse (exact keys, last duplicate
// key wins: PROTOCOL.md §4.2 "Decoding the payload"). Returns undefined when the text is not
// JSON; apply() then counts the event as ignored.
export function parsePayloadText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// decryptEnvelope opens the envelope's blob and decodes and validates the payload.
export async function decryptEnvelope(key: CryptoKey, roomId: string, env: Envelope): Promise<Payload> {
  const pt = await open(key, roomId, "event", env.blob);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(pt);
  const raw = parsePayloadText(text);
  if (raw === undefined) throw new PayloadError("not JSON");
  const v = validatePayload(raw);
  if (!v.ok) throw new PayloadError(v.reason);
  return v.payload;
}
