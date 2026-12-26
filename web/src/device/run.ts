// How the operations of device/ai.ts and of the person's list run: one at a time in this browser, a
// write again when another device was faster, and every failure as a code and a text.
import { ApiError } from "../api/client";
import { errorCode, messageFor, rateLimitText } from "../api/messages";
import { ListFullError } from "../crypto/record";
import { newId } from "../crypto/secrets";
import { DeviceError } from "./errors";

// MAX_RETRIES is how often a change is made again after another device changed the list.
const MAX_RETRIES = 5;
const LOCK_WAIT_MS = 30_000;
const STORAGE_WAIT_MS = 5_000;

// Failure says why an operation did not work. roomId is the board it happened on; unsure: it may have
// worked all the same, because the server's answer is missing.
export type Failure = { ok: false; code: string; message: string; roomId?: string; unsure?: true };

export function codeOf(err: unknown): string {
  return err instanceof DeviceError || err instanceof ListFullError ? err.code : errorCode(err);
}

export function failure(err: unknown): Failure {
  const code = codeOf(err);
  const known = err instanceof DeviceError ? err : undefined;
  const message = known?.text ?? rateLimitText(err) ?? messageFor(code);
  return {
    ok: false,
    code,
    message,
    ...(known?.roomId !== undefined ? { roomId: known.roomId } : {}),
    ...(known?.unsure ? { unsure: true } : {}),
  };
}

export function isConflict(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === "conflict";
}

// refused reports whether a write surely did not happen: the server itself said no, or the request was
// never sent. Without an answer, or with one that is not the server's, nobody knows. A conflict counts
// as "not sure" too: it is also the answer to a request that a browser sent twice.
export function refused(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  if (err.status === 0) return err.code === "bad_request";
  if (err.code === "bad_response" || isConflict(err)) return false;
  return err.status < 500 || err.status === 507;
}

export function isOffline(err: unknown): boolean {
  const code = codeOf(err);
  return code === "network" || code === "timeout";
}

// quietly runs a write to this browser's storage whose failure changes nothing for the person. Work that does
// not wait is done when quietly returns, also without an await.
export async function quietly(work: () => unknown): Promise<void> {
  try {
    await work();
  } catch {
    // the next visit finds the work again
  }
}

// Again says that a write did not happen because another device was faster, or that its answer got
// lost: reading the list again shows which.
export class Again extends Error {
  readonly why: unknown;

  constructor(why: unknown) {
    super("again");
    this.why = why;
  }
}

// retry runs attempt until its write is done, at most MAX_RETRIES times again. attempt reads the
// list first, so it sees what is really stored.
export async function retry(attempt: () => Promise<void>): Promise<void> {
  for (let again = 0; ; again++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof Again)) throw err;
      if (again === MAX_RETRIES) throw err.why;
    }
  }
}

type LockName = "kanished.ai" | "kanished.code" | "kanished.storage";

const queues = new Map<LockName, Promise<unknown>>();

// oneAtATime waits until no other operation with this lock runs in any tab of this browser; after waitMs
// it throws busy. The browser gives the lock back when a tab closes, so a step that is stored
// while nobody has the lock was left behind. Every browser that can open a board has these locks;
// without them only this page is in line. An operation that needs both locks takes "kanished.ai" first.
export async function oneAtATime<T>(name: LockName, busy: string, work: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const locks = (navigator as Partial<Navigator>).locks;
  if (!locks) {
    const next = (queues.get(name) ?? Promise.resolve()).then(work);
    queues.set(name, next.catch(() => undefined));
    return next;
  }
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), waitMs);
  try {
    return await locks.request(name, { signal: wait.signal }, () => {
      clearTimeout(timer);
      return work();
    });
  } catch (err) {
    throw wait.signal.aborted ? new DeviceError(busy) : err;
  } finally {
    clearTimeout(timer);
  }
}

// MARK is the key in localStorage, and the name of the database, that hold a random id of the last change.
const MARK = "kanished.mark";
const SEEN_WAIT_MS = 1_000;
const DATABASE_WAIT_MS = 3_000;

let silent = false; // the database did not answer in time, and has not answered since

// ask gives the answer of the database, or nothing when there is none: the browser has no database, it refuses it, or
// it does not answer. No change waits for a silent database again: only the answer that came too late ends that.
function ask<T>(work: (done: (answer?: T) => void) => void): Promise<T | void> {
  return new Promise((resolve) => {
    const late = setTimeout(() => {
      silent = true;
      resolve();
    }, DATABASE_WAIT_MS);
    const done = (answer?: T): void => {
      clearTimeout(late);
      silent = false;
      resolve(answer);
    };
    try {
      work(done);
    } catch {
      done();
    }
  });
}

const openMarks = (): Promise<IDBDatabase | void> =>
  ask((done) => {
    const open = indexedDB.open(MARK);
    open.onerror = () => done();
    open.onupgradeneeded = () => open.result.createObjectStore(MARK);
    open.onsuccess = () => done(open.result);
  });

// catchUp waits until this tab sees the last change of the others, and gives the mark of the change that comes now.
// The lock alone is not enough: Firefox and Safari can give it to the next tab before the copy of localStorage which
// that tab reads has the change (D-044). A database is the same for every tab at any moment, so it says which mark has
// to be in localStorage. The new mark is there before anything is written: when a tab closes in between, the next one
// waits for SEEN_WAIT_MS and goes on.
const catchUp = (db: IDBDatabase): Promise<string | void> =>
  ask((done) => {
    const tx = db.transaction(MARK, "readwrite");
    const marks = tx.objectStore(MARK);
    const next = newId(8);
    const until = Date.now() + SEEN_WAIT_MS;
    // Each look is a new task, in which the change can be there. A timer would do that too, but a tab in the
    // background gets one only every second.
    const look = (): void => {
      const last = marks.get(0);
      last.onsuccess = () => {
        try {
          const seen = localStorage.getItem(MARK);
          if (last.result && last.result !== seen && Date.now() < until) return look();
          // Takes the space for the mark now. Without it every later change would wait for a mark that never comes.
          localStorage.setItem(MARK, seen ?? MARK);
          marks.put(next, 0);
        } catch {
          marks.clear(); // no space, or no localStorage at all
        }
      };
    };
    look();
    tx.oncomplete = () => done(next);
    tx.onabort = () => done();
    db.close(); // when tx is over
  });

// inStorage runs work while no other tab changes what this browser keeps: the rooms, the code and the AI apps.
// A tab reads localStorage from a copy of its own that can be some milliseconds old, so of two tabs that read,
// change and write at the same moment one would lose its change (P3-REVIEW); work begins when the copy is up to
// date. Every function that changes one of the three and returns no promise is called only in here; one that
// returns a promise comes here by itself.
//
// This is the innermost lock: work does not wait for anything, so it takes no other lock and sends no request.
// When there is no lock to get, work runs without it: the browser has none, it blocks them together with the
// storage, or a tab that sleeps has it. A board has to open then too.
export async function inStorage<T>(work: () => T): Promise<T> {
  let began = false;
  // Before the lock: when the database is silent, all tabs wait at the same time and not one after the other, which
  // would take longer than STORAGE_WAIT_MS.
  const db = !silent && "indexedDB" in globalThis ? await openMarks() : undefined;
  const change = async (): Promise<T> => {
    const mark = db && (await catchUp(db));
    began = true;
    try {
      return work();
    } finally {
      // The last write of this change: a tab that sees it sees the others too.
      if (mark) void quietly(() => localStorage.setItem(MARK, mark));
    }
  };
  if ((navigator as Partial<Navigator>).locks) {
    try {
      return await oneAtATime("kanished.storage", "", change, STORAGE_WAIT_MS);
    } catch (err) {
      if (began) throw err;
    }
  }
  return change();
}
