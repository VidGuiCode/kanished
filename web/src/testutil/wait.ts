// The real clock, kept when this module loads, before any test installs fake timers: waitUntil
// must keep polling on real time while a test drives the code's own timers with a fake clock.
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;

// waitUntil polls cond on the real clock until it is true, or fails after timeoutMs with the name
// of what it waited for (P2-FIX-26). Use it for work a test does not control — WebCrypto, a fake
// fetch, a promise chain of unknown length — instead of a fixed sleep or a fixed number of
// setTimeout(0) ticks: Node runs WebCrypto off the main thread, and a busy machine outruns any
// fixed wait. It never moves a fake clock (vi.waitFor does), so a test that holds a backoff timer
// still sees it hold. Timers the code under test sets itself are driven with vi.useFakeTimers().
// The default timeout stays under Vitest's 5 s test timeout, so a failure names the condition.
export async function waitUntil(cond: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const start = realNow();
  while (!cond()) {
    if (realNow() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => realSetTimeout(r, 5));
  }
}
