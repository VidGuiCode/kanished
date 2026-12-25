// What this browser keeps about the person's AI apps (PROTOCOL.md §9.6), in localStorage under
// "kanished.ai.v1": the connections, each in the form of an "ai" entry of the person's list (§9.3),
// and the steps that are not finished. A step is written before its request is sent, so a tab that
// closes in between leaves enough to finish the change or to take it back on the next visit
// (device/ai.ts finishAiSteps). The secret of a connection is stored like the links of the rooms; the
// token an AI app gets is never stored. The functions here that change the store and return no promise are
// called only inside inStorage (device/run.ts).
import { b64u } from "../crypto/b64u";
import type { MyAi } from "../crypto/my-boards";
import { fitMyBoards, parseMyBoards } from "../crypto/my-boards";
import { isSecret32, ListFullError } from "../crypto/record";
import { validConnectionId } from "../crypto/ai";
import { newId, newSecret, validRoomId, validShortId } from "../crypto/secrets";
import { isObject } from "../model/json";
import { readCode } from "./code";
import { joinAi } from "./code-rules";
import { DeviceError } from "./errors";
import { inStorage, quietly } from "./run";

const KEY = "kanished.ai.v1";

// KnownBoard is a board of a connection as this browser last saw its list: the room, the id of its
// token and the board's name. It is only used when the server does not have the list any more.
export interface KnownBoard {
  r: string;
  t: string;
  n: string;
}

// AiStep is one step that is not finished. c is the connection, at the time it was written.
export type AiStep = { id: string; c: string; at: number } & (
  | { do: "connect"; x: string; sent?: true } // a new connection; sent: the server may have it
  // A token of a board that no list should hold. t is "" until the server's answer named it; b is its sealed
  // name, by which the board's token list shows it. none: it was looked for and is not there (yet).
  // end: its access has to end. Without it the step is the start of an opening that may be finished: a
  // token that the list has after all stays.
  | { do: "token"; r: string; n: string; t: string; b: string; none?: true; end?: true }
  | { do: "remove"; r: string; n: string; t: string } // close a board of a connection
  | { do: "disconnect"; x?: string } // x: the server was asked to delete the connection with this secret
  | { do: "new-token"; m: string } // m: the "mine" blob sent with a token nobody has seen yet
  // x takes the place of the secret, because the personal code is a new one. m: the server was asked to do
  // it and may have x now; it is the "mine" blob from before. due: the new code is in use.
  | { do: "new-secret"; x: string; m?: string; due?: true }
);

export interface AiStore {
  v: 1;
  ai: MyAi[];
  known: Record<string, KnownBoard[]>; // by connection id
  steps: AiStep[];
}

// readAiStore reads what is stored; nothing or text that is no JSON object reads as empty. Something a
// newer version wrote throws list_newer, so that this version never writes over it.
export function readAiStore(): AiStore {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    throw new DeviceError("browser_storage");
  }
  let x: unknown = null;
  try {
    x = JSON.parse(raw ?? "null");
  } catch {
    // damaged beyond reading: nothing in it can be saved
  }
  if (!isObject(x)) return { v: 1, ai: [], known: {}, steps: [] };
  if (x.v !== 1 || !isKnown(x.known) || !Array.isArray(x.steps) || !x.steps.every(isStep)) throw new DeviceError("list_newer");
  return { ...x, v: 1, ai: parseAi(x.ai), known: x.known, steps: x.steps };
}

// parseAi checks the connections by the rules of the person's list.
function parseAi(ai: unknown): MyAi[] {
  try {
    return parseMyBoards(new TextEncoder().encode(JSON.stringify({ v: 1, boards: [], gone: [], ai }))).ai;
  } catch {
    throw new DeviceError("list_newer");
  }
}

function isKnown(x: unknown): x is AiStore["known"] {
  return isObject(x) && Object.values(x).every((boards) => Array.isArray(boards) && boards.every(isKnownBoard));
}

function isKnownBoard(x: unknown): x is KnownBoard {
  return isObject(x) && isRoom(x.r) && isToken(x.t) && typeof x.n === "string";
}

function isStep(x: unknown): x is AiStep {
  if (!isObject(x) || typeof x.id !== "string" || typeof x.c !== "string" || !validConnectionId(x.c)) return false;
  if (!Number.isSafeInteger(x.at)) return false;
  switch (x.do) {
    case "connect":
      return isSecret32(x.x);
    case "new-secret":
      return isSecret32(x.x) && (x.m === undefined || typeof x.m === "string");
    case "token":
      return isRoom(x.r) && typeof x.n === "string" && (x.t === "" || isToken(x.t)) && typeof x.b === "string";
    case "remove":
      return isRoom(x.r) && typeof x.n === "string" && isToken(x.t);
    case "disconnect":
      return x.x === undefined || isSecret32(x.x);
    case "new-token":
      return typeof x.m === "string";
    default:
      return false;
  }
}

function isRoom(x: unknown): x is string {
  return typeof x === "string" && validRoomId(x);
}

function isToken(x: unknown): x is string {
  return typeof x === "string" && validShortId(x);
}

// changeAiStore reads what is stored now, applies change and writes it back. Only inside inStorage no other tab
// writes in between: a sync and an operation with the apps hold two different locks (P3-REVIEW). It throws
// browser_storage when nothing can be saved, and ai_full when there would be more than 20 connections; the
// oldest disconnected ones make room first (§9.3), but not one that the person's list still has as connected:
// without it the end would never get there.
export function changeAiStore(change: (store: AiStore) => void): void {
  const store = readAiStore();
  change(store);
  const inList = new Set<string>();
  void quietly(() => {
    const s = readCode();
    for (const a of s?.list.ai ?? []) if (a.off !== true && s?.only.includes(a.c) === false) inList.add(a.c);
  });
  const isUnsentEnd = (a: MyAi): boolean => a.off === true && inList.has(a.c);
  try {
    const fit = new Set(fitMyBoards({ v: 1, boards: [], gone: [], ai: store.ai.filter((a) => !isUnsentEnd(a)) }).ai);
    store.ai = store.ai.filter((a) => fit.has(a) || isUnsentEnd(a));
  } catch (err) {
    throw err instanceof ListFullError ? new DeviceError("ai_full") : err;
  }
  // What belongs to a connection goes with it. A token that is still open stays until it is closed.
  const active = new Set(store.ai.filter((a) => a.off !== true).map((a) => a.c));
  store.known = Object.fromEntries(Object.entries(store.known).filter(([c]) => active.has(c)));
  store.steps = store.steps.filter((s) => s.do === "connect" || s.do === "token" || active.has(s.c));
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    throw new DeviceError("browser_storage");
  }
}

// changeApps is changeAiStore for a change that stands alone.
export const changeApps = (change: (store: AiStore) => void): Promise<void> => inStorage(() => changeAiStore(change));

// saveStep writes a step, or its newer form.
export function saveStep(step: AiStep): Promise<void> {
  return changeApps((store) => {
    const i = store.steps.findIndex((s) => s.id === step.id);
    if (i < 0) store.steps.push(step);
    else store.steps[i] = step;
  });
}

// dropStep takes a finished step away.
export function dropStep(step: AiStep): Promise<void> {
  return changeApps((store) => {
    store.steps = store.steps.filter((s) => s.id !== step.id);
  });
}

// planNewSecrets notes, before the list goes under a new personal code, that each of these connections has
// to get a new secret after it: whoever has the old code can know the old ones. finishForList
// (device/ai.ts) then sends them. It throws when the note cannot be saved: the code is not changed then.
export function planNewSecrets(connections: readonly MyAi[]): void {
  if (connections.length === 0) return;
  changeAiStore((store) => {
    const { ai, full } = joinAi(store.ai, connections);
    if (full) throw new DeviceError("ai_full"); // one of them would keep its old secret
    store.ai = ai;
    const planned = new Set(store.steps.filter((s) => s.do === "new-secret").map((s) => s.c));
    for (const { c } of connections) {
      if (!planned.has(c)) store.steps.push({ id: newId(8), do: "new-secret", c, at: Date.now(), x: b64u(newSecret()) });
    }
  });
}

// stepsForList returns the steps that other browsers wait to see in the person's list: a new secret, and an
// app that is being disconnected. only is what stays on this device.
export function stepsForList(only: readonly string[]): AiStep[] {
  return readAiStore().steps.filter((s) => (s.do === "new-secret" || s.do === "disconnect") && !only.includes(s.c));
}

// takeSecret makes the planned secret of a connection the one in use: the server has it, with mine as its
// "mine" blob now. By that blob a token is known that nobody has seen yet.
export function takeSecret(c: string, secret: string, mine: string): void {
  changeAiStore((store) => {
    store.ai = store.ai.map((a) => (a.c === c && a.x[1] !== secret ? { ...a, x: [nextAt(a), secret] } : a));
    const done = store.steps.find((s) => s.do === "new-secret" && s.c === c);
    for (const s of store.steps) if (s.do === "new-token" && done?.do === "new-secret" && s.c === c && s.m === done.m) s.m = mine;
    store.steps = store.steps.filter((s) => s !== done);
  });
}

// dropNewSecrets forgets the secrets that were planned for a new code which this browser gives up before it
// was in use. One that the server may have stays: without it this browser could not manage the app. So does
// one of an earlier new code that is in use (keepNewSecrets).
export function dropNewSecrets(): void {
  changeAiStore((store) => {
    store.steps = store.steps.filter((s) => s.do !== "new-secret" || s.m !== undefined || s.due === true);
  });
}

// keepNewSecrets says that the code for which secrets were planned is in use now: whoever has the replaced
// one can know the old secrets, whatever happens to a code after this one.
export function keepNewSecrets(): void {
  if (!readAiStore().steps.some((s) => s.do === "new-secret")) return;
  changeAiStore((store) => {
    for (const s of store.steps) if (s.do === "new-secret") s.due = true;
  });
}

// nextAt returns the time of a new value of a connection: later than every one it has.
export function nextAt({ at, x }: MyAi): number {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(Date.now(), at + 1, x[0] + 1));
}

// watchAiStore calls changed when another tab of this browser changed the AI apps. It returns the
// function that ends it.
export function watchAiStore(changed: () => void): () => void {
  const listen = (ev: StorageEvent): void => {
    if (ev.key === KEY || ev.key === null) changed(); // null: the storage was emptied
  };
  window.addEventListener("storage", listen);
  return () => window.removeEventListener("storage", listen);
}
