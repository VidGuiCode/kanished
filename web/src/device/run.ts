// How the operations of device/ai.ts and of the person's list run: one at a time in this browser, a
// write again when another device was faster, and every failure as a code and a text.
import { ApiError } from "../api/client";
import { errorCode, messageFor, rateLimitText } from "../api/messages";
import { ListFullError } from "../crypto/record";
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
    ...(known?.unsure === true ? { unsure: true } : {}),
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
  if (locks === undefined) {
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

// inStorage runs work while no other tab changes what this browser keeps: the rooms, the code and the AI apps.
// A tab reads localStorage from a copy of its own that can be some milliseconds old, so of two tabs that read,
// change and write at the same moment one would lose its change (P3-REVIEW). Every function that changes one of
// the three and returns no promise is called only in here; one that returns a promise comes here by itself.
//
// This is the innermost lock: work does not wait for anything, so it takes no other lock and sends no request.
// When there is no lock to get, work runs without it: the browser has none, it blocks them together with the
// storage, or a tab that sleeps has it. A board has to open then too.
export async function inStorage<T>(work: () => T): Promise<T> {
  let began = false;
  if ((navigator as Partial<Navigator>).locks !== undefined) {
    try {
      return await oneAtATime("kanished.storage", "", async () => {
        began = true;
        return work();
      }, STORAGE_WAIT_MS);
    } catch (err) {
      if (began) throw err;
    }
  }
  return work();
}
