// Reading decrypted JSON the way Go does (PROTOCOL.md §4.2 "Decoding the payload"): the same bytes
// must give the same text and the same values in the browser and in the bridge, or their boards
// differ. JSON.parse and TextDecoder alone differ from Go in a byte order mark, in broken UTF-8, in
// lone surrogate escapes and in very deep nesting.

// MAX_JSON_DEPTH is the deepest nesting of objects and arrays that is read. It is the fixed limit
// of Go's encoding/json; JSON.parse has none.
export const MAX_JSON_DEPTH = 10_000;

// JsonObject is an object from JSON.parse: its fields are own fields, whatever they are called.
export type JsonObject = Record<string, unknown>;

// isObject reports whether x is one: neither a list nor null.
export function isObject(x: unknown): x is JsonObject {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

// isStr reports whether x is a text.
export function isStr(x: unknown): x is string {
  return typeof x === "string";
}

// tryJson reads JSON by the rules of JSON.parse alone; undefined means the text is none.
export function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// decodeUtf8 decodes UTF-8 with one U+FFFD for every byte that is not part of a valid sequence, as
// Go does (TextDecoder makes one for a whole cut sequence). A byte order mark stays in the text,
// where JSON then refuses it.
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(replaceBrokenBytes(bytes));
  }
}

// replaceBrokenBytes returns a copy of bytes with the UTF-8 form of U+FFFD in place of every byte
// that is not part of a valid sequence.
function replaceBrokenBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length * 3);
  let n = 0;
  let i = 0;
  while (i < bytes.length) {
    const size = sequenceLength(bytes, i);
    if (size === 0) {
      out[n++] = 0xef;
      out[n++] = 0xbf;
      out[n++] = 0xbd;
      i += 1;
      continue;
    }
    for (let k = 0; k < size; k++) out[n++] = bytes[i++] ?? 0;
  }
  return out.subarray(0, n);
}

// sequenceLength returns the length of the valid UTF-8 sequence at i, or 0 when there is none: a
// stray or missing continuation byte, an overlong form, a surrogate, or a value above U+10FFFF.
function sequenceLength(bytes: Uint8Array, i: number): number {
  const lead = bytes[i] ?? 0;
  if (lead < 0x80) return 1;
  if (lead < 0xc2 || lead > 0xf4) return 0;
  const size = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  const second = bytes[i + 1] ?? 0;
  const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  if (second < low || second > high) return 0;
  for (let k = 2; k < size; k++) {
    if (((bytes[i + k] ?? 0) & 0xc0) !== 0x80) return 0;
  }
  return size;
}

// parseJson parses decoded text with JSON.parse (exact keys, the last duplicate key wins) and gives
// what Go reads: a \u escape of a lone surrogate becomes U+FFFD, and nesting beyond MAX_JSON_DEPTH
// is refused. undefined means the text is not JSON or is nested too deep.
export function parseJson(text: string): unknown {
  return tooDeep(text) ? undefined : tryJson(replaceLoneSurrogates(text));
}

// replaceLoneSurrogates rewrites the \u escapes of surrogates that form no pair. An escaped
// backslash is matched as a whole, so the text \\ud800 (a backslash and five characters) stays.
function replaceLoneSurrogates(text: string): string {
  if (!/\\u[dD][89a-fA-F]/.test(text)) return text;
  return text.replace(
    /\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[dD][89a-fA-F][0-9a-fA-F]{2}|\\[^u]/g,
    (m) => (m.length === 6 ? "\\ufffd" : m),
  );
}

// wellFormed returns value with U+FFFD for every surrogate that forms no pair, in all its strings.
// An own change goes through it before it is shown, checked and encrypted, so this app never writes
// text that a reader has to repair (PROTOCOL.md §4.2). Half an emoji can come from the clipboard or
// from an input method.
export function wellFormed<T>(value: T): T {
  if (typeof value === "string") return value.replace(/\p{Surrogate}/gu, "\ufffd") as T;
  if (Array.isArray(value)) return value.map((v: unknown) => wellFormed(v)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wellFormed<unknown>(v)])) as T;
  }
  return value;
}

// tooDeep reports whether objects and arrays are nested deeper than MAX_JSON_DEPTH. It counts the
// brackets outside strings, so a text that is not JSON at all is judged by JSON.parse afterwards.
function tooDeep(text: string): boolean {
  if (text.length <= MAX_JSON_DEPTH) return false;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // a backslash hides the next character
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth > MAX_JSON_DEPTH) return true;
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
    }
  }
  return false;
}
