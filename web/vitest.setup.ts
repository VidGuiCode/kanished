import { webcrypto } from "node:crypto";
import { afterAll } from "vitest";

// jsdom's window.crypto has no subtle; tests use Node's WebCrypto (same API as browsers).
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

// ui/layers.ts looks at the address one task after a layer closed, and steps back in the history then, which takes
// some tasks more. A test file that ended before that would fail, because its page is gone.
const { setTimeout: later } = globalThis;
afterAll(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => later(resolve, 0));
});
