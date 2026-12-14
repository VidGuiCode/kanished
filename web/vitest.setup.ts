import { webcrypto } from "node:crypto";

// jsdom's window.crypto has no subtle; tests use Node's WebCrypto (same API as browsers).
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}
