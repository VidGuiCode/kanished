// Reconnect backoff (PROTOCOL.md §7): exponential 1 s → 30 s with jitter, reset after a success.
// Random numbers come from crypto.getRandomValues, never Math.random (PROTOCOL.md §1).

// cryptoRandom returns a uniform random number in [0, 1).
export function cryptoRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] ?? 0) / 2 ** 32;
}

// backoffDelay returns the wait before reconnect attempt `attempt` (0-based): base 1000 * 2^a
// capped at 30 s, jittered to 75–125% of the base, and clamped to [1 s, 30 s]. A negative or NaN
// attempt behaves like 0.
export function backoffDelay(attempt: number, random: () => number = cryptoRandom): number {
  const a = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const base = Math.min(30000, 1000 * 2 ** Math.min(a, 15));
  const delay = Math.round(base * (0.75 + 0.5 * random()));
  return Math.min(30000, Math.max(1000, delay));
}
