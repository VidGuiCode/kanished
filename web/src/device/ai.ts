// The person's AI apps: connect one to some boards, change the boards and the rights later, give it a
// new token, disconnect it (PROTOCOL.md §9.2 and §9.6, FR-TOKEN-01/02/05/08). The views call these
// functions and nothing below them.
//
// An AI app reaches a board through a token of that board, whose secret is an entry of the
// connection's sealed list. So a board is opened with the token first and the list second, and closed
// in the same order. Every operation follows three rules:
//  - One at a time in this browser, also across tabs (oneAtATime), and always on a list that was read
//    just before. When another device was faster, the list is read again and only this one change is
//    made again.
//  - Before a request that opens something, a step is saved (ai-store.ts). finishAiSteps finishes what
//    a closed tab left, or takes it back.
//  - What cannot be closed is named: left in every result.
//
// With a personal code the connections are in the person's list too, so that every browser of the person
// can manage them (§9.3). One whose secret does not work here may have a newer one there.
//
// No operation throws. Room keys, secrets and board names never get into an error or a URL.
import { ApiClient, ApiError } from "../api/client";
import type { AiConnectionInfo } from "../api/client";
import { rateLimitText } from "../api/messages";
import { importKey, seal } from "../crypto/aead";
import { aiAuth, aiOwnerKey, aiWrapKey, formatAiToken, newAiToken, openListKey, sealListKey } from "../crypto/ai";
import type { AiBoard, AiList } from "../crypto/ai-list";
import { MAX_AI_BOARDS, openAiList, sealAiList } from "../crypto/ai-list";
import { b64u, fromB64u } from "../crypto/b64u";
import { parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { MAX_ADDRESS, MAX_AI } from "../crypto/my-boards";
import type { MyAi } from "../crypto/my-boards";
import { ListFullError } from "../crypto/record";
import { hashSecret, newId, newKey, newSecret } from "../crypto/secrets";
import { encryptPayload } from "../model/codec";
import { encodeUtf8, wellFormed } from "../model/json";
import { MAX_MEMBER_NAME, MAX_ROOM_NAME, T_MEMBER_JOINED } from "../model/types";
import { codePoints, cut } from "../model/validate";
import { changeAiStore, changeApps, dropStep, isOn, nextAt, readAiStore, saveStep, stepsForList, takeSecret } from "./ai-store";
import type { AiStep, AiStore, KnownBoard } from "./ai-store";
import { changeCode, noteChange, readCode, staysHere, useOf } from "./code";
import { hasApp, syncList } from "./code-sync";
import { DeviceError, orElse } from "./errors";
import { getRoom } from "./rooms";
import type { DeviceRoom } from "./rooms";
import { Again, codeOf, failure, inStorage, isConflict, isOffline, oneAtATime, quietly, refused, retry } from "./run";
import type { Failure } from "./run";

export { watchAiStore as watchAiApps } from "./ai-store";

// LANDED_MS: a request without an answer can still arrive at the server for a moment. After this time
// the server has given up reading it (its limit is 30 s), so what is not there now never comes.
export const LANDED_MS = 2 * 60_000;
const DEFAULT_NAME = "AI app";

type StepOf<K extends AiStep["do"]> = Extract<AiStep, { do: K }>;

export type AiAccess = "read" | "edit";

// AiLeft is a board that may still be open to an AI app because its token could not be closed.
export interface AiLeft {
  connectionId: string;
  roomId: string;
  name: string; // name of the board
}

// AiFailure says why something did not work. unsure: what the app may do on the board could have changed
// all the same, because the server's answer is missing. Reading the app again shows it.
export type AiFailure = Failure;

// AiResult is the outcome of an operation. A failure has a text for the person and, when it happened on
// one board, its room id. left names every board that could not be closed, also after a success.
export type AiResult<T = object> = (({ ok: true } & T) | AiFailure) & { left: AiLeft[] };

// AiApp is one connected AI app.
export interface AiApp {
  id: string; // connection id
  name: string; // may be ""
  address: string; // the exact return address of an app that signed in, "" for one that got a token
  connectedAt: number;
  // Disconnecting it was not finished. The next visit does it (finishAiSteps), or disconnecting again:
  // offer nothing else for it.
  ending: boolean;
}

// AiAppBoard is one board of an AI app. "open": access says what the app may do. "closed": the board's
// token was revoked somewhere else or ended. "gone": the board was burned or expired. "unknown": this
// browser could not check; message says why when trying again can help.
export interface AiAppBoard {
  roomId: string;
  name: string;
  status: "open" | "closed" | "gone" | "unknown";
  access: AiAccess | null;
  lastUsedAt: number | null;
  mayChange: boolean; // this browser has the owner link
  message?: string;
}

// AiAppState is what the server says about an AI app now.
export interface AiAppState {
  id: string;
  name: string;
  connectedAt: number;
  // The server does not know this browser's secret of the connection. It was deleted, or another browser
  // replaced the secret and the app works on: this browser cannot tell. It can only be removed here
  // (disconnectAiApp).
  gone: boolean;
  lastUsedDay: string | null; // "YYYY-MM-DD"
  tokenUnseen: boolean; // a token was made, but the person left before it was shown
  signedIn: boolean; // an app is signed in at the connection; one that got a token never is
  boards: AiAppBoard[];
}

// ---- Reading -----------------------------------------------------------------------------------

// listAiApps returns the connected AI apps of this browser, the newest first.
export function listAiApps(): { ok: true; apps: AiApp[] } | AiFailure {
  try {
    const { ai, steps } = readAiStore();
    const active = ai.filter(isOn).sort((a, b) => b.at - a.at || (a.c < b.c ? -1 : 1));
    const ending = new Set(steps.filter((s) => s.do === "disconnect").map((s) => s.c));
    return { ok: true, apps: active.map((a) => ({ id: a.c, name: a.n, address: a.u, connectedAt: a.at, ending: ending.has(a.c) })) };
  } catch (err) {
    return failure(err);
  }
}

// mayAllow reports whether this browser can open a board to an AI app: it has the owner link of a
// board of this server.
export function mayAllow(room: DeviceRoom): boolean {
  return room.role === "owner" && room.host === location.origin;
}

// mayEnd reports whether this browser has a link of a board that may end the access of an AI app there.
export function mayEnd(roomId: string): boolean {
  return linkOf(roomId, "edit") !== null;
}

// appsOn returns the names of the connected AI apps that have a board, as far as this browser knows.
export function appsOn(roomId: string): string[] {
  return orElse([], () => {
    const { ai, known } = readAiStore();
    return ai.filter((a) => isOn(a) && known[a.c]?.some((b) => b.r === roomId)).map((a) => a.n || DEFAULT_NAME);
  });
}

// appTokens returns the ids of the tokens that the connected AI apps have on their boards, as far as this browser
// knows.
export function appTokens(): Set<string> {
  return orElse(new Set(), () => {
    const { ai, known } = readAiStore();
    return new Set(ai.filter(isOn).flatMap((a) => (known[a.c] ?? []).map((b) => b.t)));
  });
}

// freeName is a name that no other app has: “Claude”, then “Claude 2”.
export function freeName(name: string, taken: string[]): string {
  let free = name;
  for (let n = 2; name !== "" && taken.includes(free); n++) free = `${cut(name, MAX_MEMBER_NAME - 4)} ${n}`;
  return free;
}

// readAiApp reads the boards of an AI app and asks every board what the app may do there. That is no
// use of a board: its timer goes on. A board that cannot be checked does not fail the others.
export async function readAiApp(id: string, api = new ApiClient()): Promise<{ ok: true; app: AiAppState } | AiFailure> {
  try {
    const entry = connection(id);
    const base = { id, name: entry.n, connectedAt: entry.at };
    let opened: Opened;
    try {
      opened = await openConnection(api, id);
    } catch (err) {
      if (codeOf(err) !== "ai_gone") throw err;
      connection(id); // it can be disconnected in the person's list by now: then it is no app any more
      const boards = (readAiStore().known[id] ?? []).map((b): AiAppBoard => boardOf(b, "unknown"));
      return { ok: true, app: { ...base, gone: true, lastUsedDay: null, tokenUnseen: false, signedIn: false, boards } };
    }
    const { info, list } = opened;
    const steps = readAiStore().steps.filter((s) => s.c === id);
    const tokenUnseen = steps.some((s) => s.do === "new-token" && s.m === info.mine);
    const checked = await Promise.all(list.boards.map(async (b) => ({ b, board: await checkBoard(api, b) })));
    // A board that was removed while its entry could not be: the person is done with it. It is left out
    // only when its token is surely closed. A tab that closed in between can have left it open.
    const removed = (b: AiBoard): boolean => steps.some((s) => s.do === "remove" && s.r === b.r && s.t === b.t);
    const boards = checked.filter(({ b, board }) => !(isOver(board) && removed(b))).map(({ board }) => board);
    // A token that was revoked on its board: the app has that board no more (appsOn). One that another browser
    // added belongs to the app here too (appTokens).
    const over = new Set(checked.filter(({ board }) => isOver(board)).map(({ b }) => b.t));
    const mine = new Set((readAiStore().known[id] ?? []).map((b) => b.t));
    const more = list.boards.filter(({ t }) => !over.has(t) && !mine.has(t));
    if (over.size + more.length > 0) {
      await quietly(() => changeApps(({ known }) => {
        known[id] = [...(known[id] ?? []).filter((b) => !over.has(b.t)), ...more.map(({ r, t, n }) => ({ r, t, n }))];
      }));
    }
    return { ok: true, app: { ...base, gone: false, lastUsedDay: info.lastUsedDay, signedIn: info.signedIn, tokenUnseen, boards } };
  } catch (err) {
    return failure(err);
  }
}

function boardOf(b: { r: string; n: string }, status: AiAppBoard["status"]): AiAppBoard {
  const room = getRoom(b.r);
  const name = room !== null && room.name !== "" ? room.name : b.n;
  return { roomId: b.r, name, status, access: null, lastUsedAt: null, mayChange: room !== null && mayAllow(room) };
}

async function checkBoard(api: ApiClient, b: KnownBoard): Promise<AiAppBoard> {
  const link = linkOf(b.r, "edit");
  if (link === null) return boardOf(b, (await isGone(api, b)) ? "gone" : "unknown");
  try {
    const token = (await api.withSecret(link.secret).listTokens(b.r)).find((t) => t.tokenId === b.t);
    if (token === undefined) return boardOf(b, "closed");
    return { ...boardOf(b, "open"), access: token.rights, lastUsedAt: token.lastUsedAt };
  } catch (err) {
    if (codeOf(err) === "room_not_found") return boardOf(b, "gone");
    return { ...boardOf(b, "unknown"), message: failure(err).message };
  }
}

// isOver reports whether an entry surely opens nothing any more.
function isOver(board: AiAppBoard): boolean {
  return board.status === "closed" || board.status === "gone";
}

// ---- Operations --------------------------------------------------------------------------------

// connectAiApp connects a new AI app to 1 to 20 boards and returns its token, which exists only in this
// result: the person copies it, and it is never stored. Call aiTokenShown when it is on screen. address
// is the app's exact return address when it asked for the connection itself, else "". When a step fails,
// everything made before is taken back.
export function connectAiApp(
  input: { name: string; address?: string; boards: { roomId: string; access: AiAccess }[] },
  api = new ApiClient(),
): Promise<AiResult<{ id: string; token: string }>> {
  return run(async () => {
    const boards = [...new Map(input.boards.map((b) => [b.roomId, b])).values()];
    if (boards.length === 0) throw new DeviceError("ai_no_board");
    if (boards.length > MAX_AI_BOARDS) throw new DeviceError("ai_boards_full");
    const address = wellFormed(input.address ?? "");
    if (codePoints(address) > MAX_ADDRESS) throw new DeviceError("bad_request");
    const proof = boards.map((b) => ownBoard(b.roomId))[0] as OwnBoard; // checks all before the first request

    const c = newId(16);
    const x = newSecret();
    const step: StepOf<"connect"> = { id: newId(8), do: "connect", c, at: Date.now(), x: b64u(x) };
    await changeApps((store) => {
      if (store.ai.filter(isOn).length >= MAX_AI) throw new DeviceError("ai_full");
      store.steps.push(step);
    });
    const made: StepOf<"token">[] = [];
    try {
      const list: AiList = { v: 1, boards: [] };
      for (const b of boards) list.boards.push(await openBoard(api, c, ownBoard(b.roomId), b.access, input.name, made));
      const { token, keys, sealList } = await newKeys(c, x);
      const body = {
        ...keys,
        room: proof.link.roomId,
        roomSecret: proof.link.secret,
        connectionId: c,
        list: await sealList(list),
      };
      step.sent = true;
      step.at = Date.now();
      await saveStep(step);
      const client = api.withSecret(await aiAuth(x));
      await client.createAiConnection(body).catch(async (err: unknown) => {
        if (refused(err)) delete step.sent;
        else if (await client.getAiConnection().then(() => true, () => false)) return; // only the answer got lost
        throw err;
      });
      // One that opens a board which stays on this device stays here too, before any sync can see it.
      await inStorage(() => {
        if (boards.some((b) => staysHere(b.roomId))) changeCode((s) => void s.only.push(c));
        changeAiStore((store) => {
          const at = Date.now();
          store.ai.push({ c, x: [at, b64u(x)], n: cut(input.name, MAX_ROOM_NAME), u: address, at });
          store.known[c] = list.boards.map(({ r, t, n }) => ({ r, t, n }));
          store.steps = store.steps.filter((s) => s.c !== c);
          store.steps.push({ id: newId(8), do: "new-token", c, at, m: body.mine }); // nobody has seen it yet
        });
      });
      noteChange();
      return { id: c, token };
    } catch (err) {
      await settle([...made, step], (s) => takeBack(api, s));
      throw err;
    }
  });
}

// setAiBoard opens a board to a connected AI app, also one that was closed somewhere else. When it is
// open already, only the rights change.
export function setAiBoard(id: string, roomId: string, access: AiAccess, api = new ApiClient()): Promise<AiResult> {
  return run(async () => {
    const entry = connection(id);
    const own = ownBoard(roomId);
    // The secret in the list would open a board that stays on this device to everybody who has the code.
    // Another device can have put the app into the list since the last sync.
    if (staysHere(roomId) && (!staysHere(id) || (await hasApp(api, id)))) throw new DeviceError("ai_only_here", { roomId });
    const made: StepOf<"token">[] = [];
    const add: { board: AiBoard | null; sent: boolean } = { board: null, sent: false };
    try {
      await changeList(api, id, roomId, async (boards) => {
        const now = boards.find((b) => b.r === roomId);
        if (now !== undefined) {
          if (now.t === add.board?.t) return null; // written, only the answer got lost
          // The board is in the list: by this browser before, or by another device a moment ago. When
          // its token still works, that one stays and only its rights change.
          if (await setRights(api, own, now.t, access)) {
            await keepToken(id, now);
            await settle(made, (s) => takeBack(api, s));
            add.board = null;
            return null;
          }
        } else if (boards.length >= MAX_AI_BOARDS) {
          throw new DeviceError("ai_boards_full");
        }
        const board = (add.board ??= await openBoard(api, id, own, access, entry.n, made));
        add.sent = true;
        return now === undefined ? [...boards, board] : boards.map((b) => (b === now ? { ...b, ...board } : b));
      });
    } catch (err) {
      // What cannot be closed now is left to the next visit: when the list has the token after all, the
      // board is open as the person asked for.
      const closed = await settle(made, (s) => takeBack(api, s));
      throw add.sent && !closed ? unsure(err, roomId) : err;
    }
    if (add.board !== null) for (const s of made) await quietly(() => dropStep(s));
    return {};
  });
}

// setAiRights changes only what an AI app may do on a board that is open to it. It counts from the app's
// next call. It never opens a board that was closed somewhere else.
export function setAiRights(id: string, roomId: string, access: AiAccess, api = new ApiClient()): Promise<AiResult> {
  return run(async () => {
    const own = ownBoard(roomId);
    const { list } = await openForChange(api, id);
    const board = list.boards.find((b) => b.r === roomId);
    if (board === undefined || !(await setRights(api, own, board.t, access))) throw new DeviceError("ai_board_closed", { roomId });
    await keepToken(id, board);
    return {};
  });
}

// removeAiBoard closes a board for an AI app. later is true when the access has ended but the list
// could not be changed yet: the next visit does it.
export function removeAiBoard(id: string, roomId: string, api = new ApiClient()): Promise<AiResult<{ later: boolean }>> {
  return run(async () => {
    const { list } = await openForChange(api, id);
    const found = { board: list.boards.find((b) => b.r === roomId) };
    if (found.board === undefined) {
      // An addition whose answer got lost, here or in another browser, can still be on its way. The list is
      // written once more as it is: a write for the older version is refused then.
      await changeList(api, id, roomId, async (boards) => {
        found.board = boards.find((b) => b.r === roomId);
        return found.board === undefined ? boards : null;
      });
    }
    const { board } = found;
    if (board === undefined) return { later: false };
    const step: StepOf<"remove"> = { id: newId(8), do: "remove", c: id, at: Date.now(), r: roomId, n: board.n, t: board.t };
    await quietly(() => changeApps((store) => { // a browser that cannot save can still end access
      // Another token that was made for this board and is not in the list has to end too.
      for (const s of store.steps) if (s.do === "token" && s.c === id && s.r === roomId && s.t !== board.t) s.end = true;
      store.steps.push(step);
    }));
    let closed: boolean | undefined;
    let reopened: boolean;
    try {
      closed = await closeToken(api, board);
      reopened = await takeFromList(api, step, closed);
    } catch (err) {
      if (closed === true) return { later: true };
      if (closed === undefined) {
        await quietly(() => dropStep(step)); // the board is still open, and the person is told so
        throw err;
      }
      // Its token stays open, and it can have left the list all the same: it is named from now on.
      await quietly(() => endRemoval(step, false));
      throw unsure(err, roomId);
    }
    if (reopened) throw unsure(new DeviceError("conflict"), roomId); // it is open again with another token
    return { later: false };
  });
}

// newAiAppToken gives an AI app a new token, which exists only in this result. Call aiTokenShown when it
// is on screen. The old one stops at once; the boards stay as they are. unsure in a failure: the old one can have
// stopped all the same.
export function newAiAppToken(id: string, api = new ApiClient()): Promise<AiResult<{ token: string }>> {
  return run(async () => {
    // The person can leave before the token is on screen. The next visit then knows it by "mine".
    const step: StepOf<"new-token"> = { id: newId(8), do: "new-token", c: id, at: Date.now(), m: "" };
    const made: { now?: NewKeys } = {};
    let sure = true; // the server took no request whose answer got lost
    try {
      await retry(async () => {
        const { info, list, client, x } = await openForChange(api, id);
        if (info.mine === step.m) return; // done, only the answer got lost
        let { now } = made;
        if (now?.x !== b64u(x)) {
          now = made.now = await newKeys(id, x); // again when another browser replaced the secret meanwhile
          step.m = now.keys.mine;
          await saveStep(step);
        }
        const body = { ...now.keys, ifVersion: info.version, list: await now.sealList(list) };
        await write(client.replaceAiToken(body).catch((err: unknown) => {
          if (!refused(err) && !isConflict(err)) sure = false;
          throw err;
        }));
      });
    } catch (err) {
      if (!sure) throw unsure(err);
      await quietly(() => dropStep(step));
      throw err;
    }
    await quietly(() => changeApps((store) => {
      store.steps = store.steps.filter((s) => s.do !== "new-token" || s.c !== id || s.id === step.id);
    }));
    return { token: made.now?.token ?? "" };
  });
}

// aiTokenShown says that the person sees the token of an AI app now. Until then the next visit says that
// it was never shown (AiAppState.tokenUnseen). A page that leaves for another website waits for it.
export function aiTokenShown(id: string): Promise<void> {
  return quietly(() => changeApps((store) => {
    store.steps = store.steps.filter((s) => s.do !== "new-token" || s.c !== id);
  }));
}

// disconnectAiApp ends an AI app: every board is closed, then the connection is deleted. A board that
// could not be closed is in left; the app does not reach it any more all the same, because its token no
// longer opens the list. later is true when every board is closed but the connection could not be
// deleted yet: the next visit does it.
//
// An app that this browser cannot manage any more (AiAppState.gone) may work on, so that is ai_gone and the
// app stays on the page. remove: the person knows that and wants it off this browser. Then the boards that
// this browser knows of are closed, and the result says gone.
export function disconnectAiApp(id: string, api = new ApiClient(), remove = false): Promise<AiResult<{ later: boolean; gone?: true }>> {
  return run(async () => {
    connection(id);
    // An earlier try can have got further than this browser heard: its step knows that.
    const isEarlier = (s: AiStep): s is StepOf<"disconnect"> => s.do === "disconnect" && s.c === id;
    const step = readAiStore().steps.find(isEarlier) ?? { id: newId(8), do: "disconnect", c: id, at: Date.now() };
    const how = await disconnect(api, step, remove);
    if (how === "gone" && !remove) throw new DeviceError("ai_gone");
    noteChange(); // also when it is not finished: the next sync goes on with it
    return { later: how === "later", ...(how === "gone" ? { gone: true as const } : {}) };
  });
}

// hasAiSteps reports whether an operation left something undone, or is still at work: after
// finishAiSteps the apps have to be read again.
export function hasAiSteps(): boolean {
  return orElse(false, () => readAiStore().steps.length > 0);
}

// finishAiSteps finishes or takes back what an earlier visit left undone: a closed tab, or a server
// that could not be reached. The page calls it when it opens. It asks the server only when there is
// something to do. left names what is still open after it. end: the person asked to end the access that
// left named, so no token of it stays, also not one that the list has.
export function finishAiSteps(api = new ApiClient(), end = false): Promise<AiResult> {
  return run(async () => {
    const order: AiStep["do"][] = ["disconnect", "remove", "token", "connect"];
    const steps = readAiStore().steps.filter((s) => order.includes(s.do));
    if (end) {
      const tokens = steps.filter((s) => s.do === "token");
      for (const s of tokens) s.end = true;
      // Kept for the next visit, but a browser that cannot save can still end access.
      await quietly(() => changeApps((store) => void (store.steps = store.steps.map((s) => tokens.find((t) => t.id === s.id) ?? s))));
    }
    steps.sort((a, b) => order.indexOf(a.do) - order.indexOf(b.do));
    if (await finishSteps(api, steps)) noteChange();
    return {};
  });
}

// finishSteps finishes steps and returns whether the connections of this browser are others after it.
async function finishSteps(api: ApiClient, steps: AiStep[]): Promise<boolean> {
  const before = JSON.stringify(readAiStore().ai);
  await settle(steps, (s) => finishStep(api, s));
  return JSON.stringify(readAiStore().ai) !== before;
}

// finishForList finishes what other browsers wait to see in the person's list: the new secrets that
// planNewSecrets noted, once the list is under the new personal code, and an app that is being
// disconnected. It runs after a sync and returns whether the list has to be written again. It never
// throws: what fails is tried again after the next sync.
export async function finishForList(api: ApiClient): Promise<boolean> {
  const open = (): AiStep[] => {
    const s = readCode();
    if (s === null || useOf(s) !== "on") return [];
    // While a new code waits, the list is under the old one: a new secret in it would be no secret.
    return stepsForList(s.only).filter((x) => x.do === "disconnect" || s.next === undefined);
  };
  let changed = false;
  if (orElse(0, () => open().length) === 0) return false;
  await run(async () => {
    changed = await finishSteps(api, open());
    return {};
  });
  return changed;
}

// forgetAiLeft stops naming a board that this browser cannot close, when the person says so.
export function forgetAiLeft(left: AiLeft): Promise<void> {
  return quietly(() => changeApps((store) => {
    store.steps = store.steps.filter((s) => s.do !== "token" || s.c !== left.connectionId || s.r !== left.roomId);
  }));
}

// ---- The list of a connection ------------------------------------------------------------------

type Found = { info: AiConnectionInfo; client: ApiClient; x: Uint8Array }; // x: the secret that works
type Opened = Found & { list: AiList; listKey: CryptoKey; raw: Uint8Array }; // raw: the bytes of listKey

// connection returns the stored entry of a connected AI app.
function connection(id: string): MyAi {
  const entry = readAiStore().ai.find((a) => a.c === id && isOn(a));
  if (entry === undefined) throw new DeviceError("ai_gone");
  return entry;
}

// isListed reports whether other browsers of the person can know a connection by the personal code. Nobody
// has seen a first code that is not confirmed.
function isListed(id: string): boolean {
  const use = useOf(readCode());
  return (use === "on" || use === "ended") && !staysHere(id);
}

// findConnection reads a connection from the server. When the stored secret is not known there, another
// one can have taken its place: the one this browser planned, whose answer got lost, or the one another
// browser put into the person's list. ai_gone is thrown only when neither works; a list that cannot be read
// is an error of its own, because it says nothing about the app.
async function findConnection(api: ApiClient, id: string): Promise<Found> {
  const [, stored] = connection(id).x;
  let found = await findWith(api, stored);
  if (found !== null) return found;
  const planned = readAiStore().steps.find((s) => s.do === "new-secret" && s.c === id);
  if (planned?.do === "new-secret" && (found = await findWith(api, planned.x)) !== null) {
    const { mine } = found.info;
    const { x } = planned;
    await quietly(() => inStorage(() => takeSecret(id, x, mine)));
    noteChange();
    return found;
  }
  if (isListed(id)) {
    await syncList(api);
    const [, newest] = connection(id).x; // throws ai_gone when another browser disconnected it
    if (newest !== stored) found = await findWith(api, newest);
  }
  if (found === null) throw new DeviceError("ai_gone");
  return found;
}

// findWith reads a connection with one secret. null: the server does not know that secret.
async function findWith(api: ApiClient, secret: string): Promise<Found | null> {
  const x = fromB64u(secret);
  const client = api.withSecret(await aiAuth(x));
  try {
    return { info: await inRecord(client.getAiConnection()), client, x };
  } catch (err) {
    if (codeOf(err) === "ai_gone") return null;
    throw err;
  }
}

// openToApps returns the boards that the connected AI apps of a person's list open. It reads them with the
// secrets in that list, because another browser can have changed them; for an app that cannot be read, the
// boards that this browser saw last count. here are the boards it is about: one of them is left out when
// its token is surely closed. read are the apps whose secret works. Nothing is changed.
export async function openToApps(api: ApiClient, ai: readonly MyAi[], here: readonly string[]): Promise<{ rooms: Set<string>; read: MyAi[] }> {
  const rooms = new Set<string>();
  const read: MyAi[] = [];
  if (here.length === 0) return { rooms, read };
  const { known } = readAiStore();
  const look = async (a: MyAi): Promise<void> => {
    let boards: KnownBoard[] = known[a.c] ?? [];
    try {
      const found = await findWith(api, a.x[1]);
      if (found !== null) {
        boards = (await openList(a.c, found)).list.boards;
        read.push(a);
      }
    } catch {
      // no answer, or a list that does not open
    }
    for (const b of boards) if (!here.includes(b.r) || !isOver(await checkBoard(api, b))) rooms.add(b.r);
  };
  await Promise.all(ai.filter(isOn).map(look));
  return { rooms, read };
}

// openConnection reads a connection and opens its list. It throws ai_unreadable when the list does not
// open.
async function openConnection(api: ApiClient, id: string): Promise<Opened> {
  return openList(id, await findConnection(api, id));
}

async function openList(id: string, found: Found): Promise<Opened> {
  try {
    const raw = await openListKey(await importKey(await aiOwnerKey(found.x)), id, "ai-owner-key", found.info.mine);
    const listKey = await importKey(raw);
    return { ...found, raw, listKey, list: await openAiList(listKey, id, found.info.list) };
  } catch {
    throw new DeviceError("ai_unreadable");
  }
}

// openForChange is openConnection for an operation: it also remembers which boards the list holds. That
// is a help for later: no operation, least of all one that ends access, fails because it cannot be saved.
async function openForChange(api: ApiClient, id: string): Promise<Opened> {
  const opened = await openConnection(api, id);
  await quietly(() => saveKnown(id, opened.list.boards));
  return opened;
}

function saveKnown(c: string, boards: KnownBoard[]): Promise<void> {
  return changeApps((store) => {
    store.known[c] = boards.map(({ r, t, n }) => ({ r, t, n }));
  });
}

// changeList changes the entry of one board in the list of a connection. change gets the boards as the
// server has them now and returns the new ones, or null when there is nothing (more) to write. Entries of
// other boards that surely open nothing any more leave the list with the same write, so they never take
// the place of a board. One that cannot be checked stays.
async function changeList(
  api: ApiClient,
  id: string,
  roomId: string,
  change: (boards: AiBoard[]) => Promise<AiBoard[] | null>,
): Promise<void> {
  await retry(async () => {
    const { info, list, listKey, client } = await openForChange(api, id);
    const over = await Promise.all(list.boards.map(async (b) => b.r !== roomId && isOver(await checkBoard(api, b))));
    const boards = await change(list.boards.filter((_, i) => !over[i]));
    if (boards === null) return;
    const blob = await sealList(listKey, id, { ...list, boards });
    await write(client.replaceAiList({ ifVersion: info.version, list: blob }));
    await quietly(() => saveKnown(id, boards));
  });
}

// write waits for a write to a connection and throws Again when it may be made once more, also when
// another browser replaced the secret just before it.
async function write(answer: Promise<unknown>): Promise<void> {
  try {
    await inRecord(answer);
  } catch (err) {
    throw refused(err) && codeOf(err) !== "ai_gone" ? err : new Again(err);
  }
}

interface NewKeys {
  x: string; // the secret of the connection that keys.mine is sealed for
  token: string;
  keys: { tokenHash: string; wrapped: string; mine: string };
  sealList: (list: AiList) => Promise<string>;
}

// newKeys makes a token with a new list key: the sealed copies of the key for both sides and the
// function that seals a list with it.
async function newKeys(c: string, x: Uint8Array): Promise<NewKeys> {
  const token = newAiToken();
  const raw = newKey();
  const keys = {
    tokenHash: await hashSecret(token),
    wrapped: await sealListKey(await importKey(await aiWrapKey(token)), c, "ai-key", raw),
    mine: await sealListKey(await importKey(await aiOwnerKey(x)), c, "ai-owner-key", raw),
  };
  const listKey = await importKey(raw);
  return { x: b64u(x), token: formatAiToken(token), keys, sealList: (list) => sealList(listKey, c, list) };
}

// sealList seals the list of a connection. One that is too long throws ai_boards_full.
async function sealList(listKey: CryptoKey, c: string, list: AiList): Promise<string> {
  try {
    return await sealAiList(listKey, c, list);
  } catch (err) {
    throw err instanceof ListFullError ? new DeviceError("ai_boards_full") : err;
  }
}

// inRecord turns the server's "not here" for a connection into ai_gone.
async function inRecord<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    throw err instanceof ApiError && err.status === 404 && err.code === "not_found" ? new DeviceError("ai_gone") : err;
  }
}

// ---- The token of one board --------------------------------------------------------------------

type OwnBoard = { link: Link; room: DeviceRoom };

// linkOf returns the link this browser has for a board of this server, when its role is at least edit:
// that role may see and close the tokens of the board.
function linkOf(roomId: string, role: "edit" | "owner"): Link | null {
  const room = getRoom(roomId);
  if (room === null || room.host !== location.origin) return null;
  return room.role === "owner" || room.role === role ? parseLink(room.link) : null;
}

// ownBoard returns a board this person owns; any other throws ai_not_owner.
function ownBoard(roomId: string): OwnBoard {
  const room = getRoom(roomId);
  const link = linkOf(roomId, "owner");
  if (room === null || link === null) throw new DeviceError("ai_not_owner", { roomId });
  return { link, room };
}

// onBoard names the board in an error of one of its requests. changes: the request changes what an AI app
// may do there, so without an answer nobody knows whether it did.
async function onBoard<T>(roomId: string, answer: Promise<T>, changes = false): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    if (err instanceof DeviceError) throw err;
    if (changes && !refused(err)) throw unsure(err, roomId);
    throw new DeviceError(codeOf(err), { roomId, text: rateLimitText(err) ?? undefined });
  }
}

// unsure is the error of a change that may have happened all the same (AiFailure).
function unsure(err: unknown, roomId?: string): DeviceError {
  return new DeviceError(codeOf(err), { roomId, text: failure(err).message, unsure: true });
}

// openBoard makes the token of a board for a connection and announces it as a member. It returns the
// entry for the list. The step of the token goes into made before the first request.
async function openBoard(
  api: ApiClient,
  c: string,
  { link, room }: OwnBoard,
  access: AiAccess,
  appName: string,
  made: StepOf<"token">[],
): Promise<AiBoard> {
  const { roomId } = link;
  const client = api.withSecret(link.secret);
  const key = await importKey(link.key);
  const secret = newSecret();
  const name = cut(appName, MAX_MEMBER_NAME) || DEFAULT_NAME;
  const nameBlob = await seal(key, roomId, "token-name", encodeUtf8(JSON.stringify({ name })));
  const secretHash = await hashSecret(secret);
  const n = cut(room.name, MAX_ROOM_NAME);
  const step: StepOf<"token"> = { id: newId(8), do: "token", c, at: Date.now(), r: roomId, n, t: "", b: nameBlob };
  await saveStep(step);
  made.push(step);
  const answer = client.createToken(roomId, { secretHash, kind: "web", rights: access, nameBlob }).catch(async (err: unknown) => {
    if (refused(err)) {
      made.splice(made.indexOf(step), 1); // there is no token
      await quietly(() => dropStep(step));
    }
    throw err;
  });
  step.t = (await onBoard(roomId, answer)).tokenId;
  await saveStep(step);
  // Who announces it: this person, or the token itself when they never set a name on this board.
  const memberId = `tok_${step.t}`;
  const payload = { v: 1, type: T_MEMBER_JOINED, by: room.joined ? room.memberId : memberId, at: Date.now(), data: { memberId, name, kind: "agent" } };
  const blob = await encryptPayload(key, roomId, payload);
  await onBoard(roomId, client.postEvent(roomId, { id: newId(16), blob }));
  return { r: roomId, t: step.t, s: b64u(secret), k: b64u(link.key), n };
}

// setRights changes the rights of a board's token. false: the token does not work any more.
async function setRights(api: ApiClient, { link }: OwnBoard, tokenId: string, access: AiAccess): Promise<boolean> {
  try {
    await onBoard(link.roomId, api.withSecret(link.secret).setTokenRights(link.roomId, tokenId, access), true);
    return true;
  } catch (err) {
    if (codeOf(err) === "not_found") return false;
    throw err;
  }
}

// isGone reports whether a board that this browser has no link of was burned or expired: every secret hears that,
// also that of the app's token. A board of another server is not asked about here.
async function isGone(api: ApiClient, { r, s }: { r: string; s?: string }): Promise<boolean> {
  if ((getRoom(r)?.host ?? location.origin) !== location.origin) return false;
  try {
    await api.withSecret(s === undefined ? newSecret() : fromB64u(s)).getRoom(r);
    return false;
  } catch (err) {
    return codeOf(err) === "room_not_found";
  }
}

// closeToken revokes a board's token. true: it does not work any more, also because the board is gone.
// false: this browser cannot do it, because it has no link of the board that may.
async function closeToken(api: ApiClient, b: { r: string; t: string }): Promise<boolean> {
  const link = linkOf(b.r, "edit");
  if (link === null) return isGone(api, b);
  try {
    await onBoard(b.r, api.withSecret(link.secret).revokeToken(b.r, b.t), true);
    return true;
  } catch (err) {
    const code = codeOf(err);
    if (code === "not_found" || code === "room_not_found") return true;
    if (code === "unauthorized" || code === "forbidden") return false;
    throw err;
  }
}

// ---- Steps that are not finished ---------------------------------------------------------------

// settle finishes steps one after another and takes away those that are done. One that fails stays for
// the next visit; without a connection to the server the others are not tried. It returns whether all are
// done.
async function settle<S extends AiStep>(steps: readonly S[], finish: (step: S) => Promise<boolean>): Promise<boolean> {
  let all = true;
  for (const step of steps) {
    try {
      const done = await finish(step);
      all = all && done;
      await (done ? dropStep(step) : saveStep(step));
    } catch (err) {
      all = false;
      await quietly(() => saveStep(step));
      if (isOffline(err)) return false;
    }
  }
  return all;
}

// keepToken ends the steps that would close the token of a board again. The person has just opened that
// board, so an earlier try that was not finished must not close it on the next visit.
async function keepToken(c: string, board: { r: string; t: string }): Promise<void> {
  if (readAiStore().steps.some((s) => isStepOf(s, c, board))) {
    await changeApps((store) => {
      store.steps = store.steps.filter((s) => !isStepOf(s, c, board));
    });
  }
}

// isStepOf reports whether a step is there to close one token of a board.
function isStepOf(step: AiStep, c: string, { r, t }: { r: string; t: string }): boolean {
  return (step.do === "token" || step.do === "remove") && step.c === c && step.r === r && step.t === t;
}

// finishStep finishes a step of an earlier visit. It returns whether the step is done.
async function finishStep(api: ApiClient, step: AiStep): Promise<boolean> {
  switch (step.do) {
    case "disconnect":
      return (await disconnect(api, step)) !== "later";
    case "remove":
      await takeFromList(api, step, await closeToken(api, step));
      return true;
    case "token":
      return (step.end !== true && (await hasToken(api, step))) || takeBack(api, step);
    case "new-secret":
      await renewSecret(api, step);
      return true;
    default:
      return takeBack(api, step);
  }
}

// hasToken reports whether the token of a step is in the list of its connection after all: only the last
// answer got lost, or the tab closed when everything was done. It throws when nobody can say, also when
// the server does not know this browser's secret: the app may work on.
async function hasToken(api: ApiClient, step: StepOf<"token">): Promise<boolean> {
  const entry = readAiStore().ai.find((a) => a.c === step.c && isOn(a));
  // Its id was never known, or this browser never finished the connection or ended it: no list has it.
  if (step.t === "" || entry === undefined) return false;
  const { list } = await openForChange(api, step.c);
  return list.boards.some((b) => b.r === step.r && b.t === step.t);
}

// takeBack undoes what a step made: it closes the token of a board, or deletes a connection that was
// never finished. It returns whether the step is done. The time alone never ends a step, because the
// clock of a device can be wrong.
async function takeBack(api: ApiClient, step: AiStep): Promise<boolean> {
  const age = Date.now() - step.at;
  if (step.do === "token") {
    if (step.t === "" && !(await findToken(api, step))) return step.none === true && age > LANDED_MS;
    return step.t === "" || closeToken(api, step);
  }
  if (step.do !== "connect" || step.sent !== true) return true;
  try {
    await inRecord(api.withSecret(await aiAuth(fromB64u(step.x))).deleteAiConnection());
    return true;
  } catch (err) {
    if (codeOf(err) !== "ai_gone") throw err;
    return age > LANDED_MS; // the request that makes it can still be on its way
  }
}

// findToken looks for a token whose id the server's answer did not bring, by its sealed name. It
// returns false when the token is not there now (step.none) or this browser cannot look, and true when it
// was found (step.t) or its board is gone.
async function findToken(api: ApiClient, step: StepOf<"token">): Promise<boolean> {
  const link = linkOf(step.r, "edit");
  if (link === null) {
    delete step.none; // an earlier look says nothing about now
    return isGone(api, step);
  }
  try {
    const tokens = await onBoard(step.r, api.withSecret(link.secret).listTokens(step.r));
    step.t = tokens.find((t) => t.nameBlob === step.b)?.tokenId ?? "";
    if (step.t === "") step.none = true;
    else delete step.none;
    return step.t !== "";
  } catch (err) {
    const code = codeOf(err);
    if (code === "room_not_found") return true;
    if (code !== "unauthorized" && code !== "forbidden") throw err;
    delete step.none;
    return false;
  }
}

// takeFromList takes the board of a "remove" step off the list and ends the step. When its token could
// not be closed, a "token" step names it from then on. It returns whether the list has the board with
// another token: another browser opened it again meanwhile.
async function takeFromList(api: ApiClient, step: StepOf<"remove">, closed: boolean): Promise<boolean> {
  const is = (b: AiBoard): boolean => b.r === step.r && b.t === step.t;
  let reopened = false;
  try {
    await changeList(api, step.c, step.r, async (boards) => {
      reopened = boards.some((b) => b.r === step.r && !is(b));
      return boards.some(is) ? boards.filter((b) => !is(b)) : null;
    });
  } catch (err) {
    if (codeOf(err) !== "ai_gone") throw err; // else there is no list any more
  }
  await endRemoval(step, closed);
  return reopened;
}

// endRemoval ends a "remove" step and what earlier tries left for the same token. One "token" step names
// the token when it could not be closed.
function endRemoval(step: StepOf<"remove">, closed: boolean): Promise<void> {
  return changeApps((store) => {
    store.steps = store.steps.filter((s) => !isStepOf(s, step.c, step));
    if (!closed) store.steps.push(openToken(step.c, step));
  });
}

// openToken is the step of a token that could not be closed.
function openToken(c: string, { r, t, n }: { r: string; t: string; n: string }): StepOf<"token"> {
  return { id: newId(8), do: "token", c, at: Date.now(), r, n, t, b: "", end: true };
}

// addOpen adds the steps of tokens that could not be closed, but none that an earlier try left already.
function addOpen(store: AiStore, open: StepOf<"token">[]): void {
  const isNew = (s: StepOf<"token">): boolean => !store.steps.some((x) => x.do === "token" && x.end === true && isStepOf(x, s.c, s));
  store.steps.push(...open.filter(isNew));
}

// renewSecret gives a connection the secret of a step. The AI app's token and the boards stay. When the
// server does not know the connection any more, the step is done too.
async function renewSecret(api: ApiClient, step: StepOf<"new-secret">): Promise<void> {
  const { c, x: secret } = step;
  const x = fromB64u(secret);
  try {
    await retry(async () => {
      const { info, client, raw, x: present } = await openConnection(api, c);
      if (b64u(present) === secret) return; // done, only the answer got lost
      const mine = await sealListKey(await importKey(await aiOwnerKey(x)), c, "ai-owner-key", raw);
      step.m = info.mine;
      await saveStep(step);
      await write(client.replaceAiSecret({ ifVersion: info.version, newAuthHash: await hashSecret(await aiAuth(x)), mine }));
      await inStorage(() => takeSecret(c, secret, mine));
    });
  } catch (err) {
    if (codeOf(err) !== "ai_gone") throw err;
  }
}

// disconnect closes every board of a connection, deletes it and marks it as disconnected ("done").
// "later": every board is closed but the server could not delete the connection. "gone": the server does
// not know this browser's secret, and another browser may still manage the connection. With remove the
// boards this browser knows of are closed then, and it forgets the connection without a mark; else the
// connection stays and the step ends, so that the page can say it and ask. Only the version that was read
// is deleted: a board that another browser opens meanwhile is closed in the next round.
//
// step.x tells "done" from "gone" on a later visit: the server was asked to delete the connection with this
// secret, it does not know the secret any more, and the person's list has no newer one.
async function disconnect(api: ApiClient, step: StepOf<"disconnect">, remove = false): Promise<"done" | "later" | "gone"> {
  const { c } = step;
  const isActive = (): boolean => readAiStore().ai.some((a) => a.c === c && a.off !== true);
  const tried = new Set<string>();
  const open: StepOf<"token">[] = [];
  let offline = false;
  let gone = false;
  let allTried = false;
  try {
    await retry(async () => {
      gone = allTried = false;
      let found: Found | null = null;
      try {
        found = await findConnection(api, c);
      } catch (err) {
        if (codeOf(err) !== "ai_gone") throw err;
        if (!isActive()) return; // another browser disconnected it
        gone = !isListed(c) || connection(c).x[1] !== step.x;
        if (gone && !remove) return;
      }
      let boards: KnownBoard[] = readAiStore().known[c] ?? [];
      if (found !== null) {
        try {
          const { list } = await openList(c, found);
          boards = list.boards;
          await quietly(() => saveKnown(c, list.boards));
        } catch {
          // a list that does not open: the boards that this browser saw last are closed
        }
      }
      await quietly(() => saveStep(step)); // a browser that cannot save can still end access
      for (const b of boards.filter(({ t }) => !tried.has(t))) {
        tried.add(b.t);
        const closed = !offline && (await closeToken(api, b).catch((err: unknown) => {
          offline = isOffline(err);
          return false;
        }));
        if (!closed) open.push(openToken(c, b));
      }
      allTried = true;
      if (found === null) return;
      step.x = b64u(found.x);
      await quietly(() => saveStep(step));
      await inRecord(found.client.deleteAiConnection(found.info.version)).catch(async (err: unknown) => {
        if (refused(err) || isConflict(err)) {
          delete step.x;
          await quietly(() => saveStep(step));
        }
        // Another browser can have replaced the secret just now: reading again decides that too.
        throw isConflict(err) || codeOf(err) === "ai_gone" ? new Again(err) : err;
      });
    });
  } catch (err) {
    if (allTried && open.length === 0 && !isConflict(err)) return "later";
    if (open.length > 0) await quietly(() => changeApps((store) => addOpen(store, open)));
    throw err;
  }
  // The list has the app as before, also one whose answer is still missing: it must not bring it back here.
  if (gone && remove) {
    await quietly(() => inStorage(() => {
      if (useOf(readCode()) !== "off" && !staysHere(c)) changeCode((s) => void s.only.push(c));
    }));
  }
  await changeApps((store) => {
    if (!gone) store.ai = store.ai.map((a) => (a.c === c && a.off !== true ? { ...a, off: true, at: nextAt(a) } : a));
    else if (remove) store.ai = store.ai.filter((a) => a.c !== c);
    else store.steps = store.steps.filter((s) => s.do !== "disconnect" || s.c !== c);
    addOpen(store, open);
  });
  return gone ? "gone" : "done";
}

// leftOpen returns the boards that may still be open to an AI app although no list should have them.
export function leftOpen(): AiLeft[] {
  const left = new Map<string, AiLeft>();
  void quietly(() => {
    for (const s of readAiStore().steps) {
      if (s.do !== "token" || s.none === true) continue;
      const { name } = boardOf(s, "unknown");
      left.set(`${s.c} ${s.r}`, { connectionId: s.c, roomId: s.r, name });
    }
  });
  return [...left.values()];
}

// ---- Running an operation ----------------------------------------------------------------------

// run makes an operation the only one of this browser and turns every failure into a result.
async function run<T extends object>(operation: () => Promise<T>): Promise<AiResult<T>> {
  try {
    return await oneAtATime("kanished.ai", "ai_busy", async () => {
      const outcome = await operation().then((value) => ({ ok: true as const, ...value }), failure);
      return { ...outcome, left: leftOpen() };
    });
  } catch (err) {
    return { ...failure(err), left: [] };
  }
}
