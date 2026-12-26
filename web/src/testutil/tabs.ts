// What several tabs of one browser share, with the delays of a real one: a localStorage whose copy in this tab gets
// the writes of another tab late, and a small IndexedDB, which is the same for all tabs at any moment.

const { setTimeout: later } = globalThis; // also when a test has a clock of its own

// LateStorage is localStorage of this tab. other() is a write of another tab: this tab sees it after catchUp().
export class LateStorage {
  readonly stored = new Map<string, string>(); // what the browser has
  readonly writes: string[] = []; // the keys that this tab wrote, in order
  private copy = new Map<string, string>(); // what this tab reads

  getItem(key: string): string | null {
    return this.copy.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.writes.push(key);
    this.copy.set(key, value);
    this.stored.set(key, value);
  }

  removeItem(key: string): void {
    this.writes.push(key);
    this.copy.delete(key);
    this.stored.delete(key);
  }

  other(key: string, value: string): void {
    this.stored.set(key, value);
  }

  catchUp(): void {
    this.copy = new Map(this.stored);
  }
}

type Handler = (() => void) | null;

interface FakeRequest {
  result?: unknown;
  onsuccess: Handler;
  onerror: Handler;
  onupgradeneeded: Handler;
}

// FakeDatabase is indexedDB with one database of one store. onGet runs at every read, before its answer. When it opens
// "never", or "without an answer" to what it is asked then, answer() ends that and also gives the answers of before.
export class FakeDatabase {
  readonly values = new Map<unknown, unknown>(); // what is committed
  onGet = (): void => {};
  opens: "well" | "with an error" | "never" | "without an answer" = "well";
  opened = 0; // how often
  private made = false;
  private waiting: (() => void)[] = [];

  answer(): void {
    this.opens = "well";
    for (const work of this.waiting.splice(0)) later(work, 0);
  }

  // soon does work in a task of its own, or at the next answer() when the database is silent now.
  private soon(silent: FakeDatabase["opens"], work: () => void): void {
    if (this.opens === silent) this.waiting.push(work);
    else later(work, 0);
  }

  open(): FakeRequest {
    const req: FakeRequest = { onsuccess: null, onerror: null, onupgradeneeded: null };
    const db = {
      createObjectStore: () => (this.made = true),
      transaction: () => this.transaction(),
      close: () => {},
    };
    this.opened++;
    this.soon("never", () => {
      if (this.opens === "with an error") return req.onerror?.();
      req.result = db;
      if (!this.made) req.onupgradeneeded?.();
      if (!this.made) throw new Error("no store was made");
      req.onsuccess?.();
    });
    return req;
  }

  // A transaction ends when a task of it asks nothing more; an error in a handler takes its writes back.
  private transaction(): object {
    const puts = new Map<unknown, unknown>();
    const tx: { oncomplete: Handler; onabort: Handler; objectStore(): object } = {
      oncomplete: null,
      onabort: null,
      objectStore: () => ({
        get: (key: unknown): FakeRequest => ask(() => (this.onGet(), puts.get(key) ?? this.values.get(key))),
        put: (value: unknown, key: unknown): FakeRequest => ask(() => void puts.set(key, value)),
        clear: (): FakeRequest => ask(() => [...this.values.keys(), ...puts.keys()].forEach((key) => puts.set(key, undefined))),
      }),
    };
    let open = 0;
    const ask = (work: () => unknown): FakeRequest => {
      const req: FakeRequest = { onsuccess: null, onerror: null, onupgradeneeded: null };
      open++;
      this.soon("without an answer", () => {
        try {
          req.result = work();
          req.onsuccess?.();
        } catch {
          return tx.onabort?.();
        }
        if (--open > 0) return;
        for (const [key, value] of puts) this.values.set(key, value);
        tx.oncomplete?.();
      });
      return req;
    };
    return tx;
  }
}
