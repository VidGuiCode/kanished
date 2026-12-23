// What this browser keeps about the person's AI apps (PROTOCOL.md §9.6), in localStorage under
// "kanished.ai.v1": the connections, each in the form of an "ai" entry of the person's list (§9.3),
// and the steps that are not finished. A step is written before its request is sent, so a tab that
// closes in between leaves enough to finish the change or to take it back on the next visit
// (device/ai.ts finishAiSteps). The secret of a connection is stored like the links of the rooms; the
// token an AI app gets is never stored.
import type { MyAi } from "../crypto/my-boards";
import { fitMyBoards, parseMyBoards } from "../crypto/my-boards";
import { isObject, isSecret32, ListFullError } from "../crypto/record";
import { validConnectionId } from "../crypto/ai";
import { validRoomId, validShortId } from "../crypto/secrets";

const KEY = "kanished.ai.v1";

// AiError is a failure of an operation on an AI app. code is one of api/messages.ts; the message is
// the code again and never holds a name or a secret. text is the server's own sentence, only where the
// person needs it (how long to wait); roomId is the board it happened on; unsure is AiFailure's.
export class AiError extends Error {
  readonly code: string;
  readonly roomId?: string;
  readonly text?: string;
  readonly unsure?: true;

  constructor(code: string, more: { roomId?: string; text?: string; unsure?: true } = {}) {
    super(code);
    this.name = "AiError";
    this.code = code;
    this.roomId = more.roomId;
    this.text = more.text;
    this.unsure = more.unsure;
  }
}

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
  | { do: "disconnect" }
  | { do: "new-token"; m: string } // m: the "mine" blob sent with a token nobody has seen yet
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
    throw new AiError("browser_storage");
  }
  let x: unknown = null;
  try {
    x = JSON.parse(raw ?? "null");
  } catch {
    // damaged beyond reading: nothing in it can be saved
  }
  if (!isObject(x)) return { v: 1, ai: [], known: {}, steps: [] };
  if (x.v !== 1 || !isKnown(x.known) || !Array.isArray(x.steps) || !x.steps.every(isStep)) throw new AiError("list_newer");
  return { ...x, v: 1, ai: parseAi(x.ai), known: x.known, steps: x.steps };
}

// parseAi checks the connections by the rules of the person's list.
function parseAi(ai: unknown): MyAi[] {
  try {
    return parseMyBoards(new TextEncoder().encode(JSON.stringify({ v: 1, boards: [], gone: [], ai }))).ai;
  } catch {
    throw new AiError("list_newer");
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
    case "token":
      return isRoom(x.r) && typeof x.n === "string" && (x.t === "" || isToken(x.t)) && typeof x.b === "string";
    case "remove":
      return isRoom(x.r) && typeof x.n === "string" && isToken(x.t);
    case "disconnect":
      return true;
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

// changeAiStore reads what is stored now, applies change and writes it back, all at once: another tab
// cannot write in between. It throws browser_storage when nothing can be saved, and ai_full when there
// would be more than 20 connections; the oldest disconnected ones make room first (§9.3).
export function changeAiStore(change: (store: AiStore) => void): void {
  const store = readAiStore();
  change(store);
  try {
    store.ai = fitMyBoards({ v: 1, boards: [], gone: [], ai: store.ai }).ai;
  } catch (err) {
    throw err instanceof ListFullError ? new AiError("ai_full") : err;
  }
  // What belongs to a connection goes with it. A token that is still open stays until it is closed.
  const active = new Set(store.ai.filter((a) => a.off !== true).map((a) => a.c));
  store.known = Object.fromEntries(Object.entries(store.known).filter(([c]) => active.has(c)));
  store.steps = store.steps.filter((s) => s.do === "connect" || s.do === "token" || active.has(s.c));
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    throw new AiError("browser_storage");
  }
}

// saveStep writes a step, or its newer form.
export function saveStep(step: AiStep): void {
  changeAiStore((store) => {
    const i = store.steps.findIndex((s) => s.id === step.id);
    if (i < 0) store.steps.push(step);
    else store.steps[i] = step;
  });
}

// dropStep takes a finished step away.
export function dropStep(step: AiStep): void {
  changeAiStore((store) => {
    store.steps = store.steps.filter((s) => s.id !== step.id);
  });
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
