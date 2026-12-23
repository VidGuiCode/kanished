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
// No operation throws. Room keys, secrets and board names never get into an error or a URL.
import { ApiClient, ApiError } from "../api/client";
import type { AiConnectionInfo } from "../api/client";
import { errorCode, messageFor, rateLimitText } from "../api/messages";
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
import { wellFormed } from "../model/json";
import { MAX_MEMBER_NAME, MAX_ROOM_NAME, T_MEMBER_JOINED } from "../model/types";
import { codePoints, trimAscii } from "../model/validate";
import { AiError, changeAiStore, dropStep, readAiStore, saveStep } from "./ai-store";
import type { AiStep } from "./ai-store";
import { getRoom } from "./rooms";
import type { DeviceRoom } from "./rooms";

export { watchAiStore as watchAiApps } from "./ai-store";

// MAX_RETRIES is how often a change is made again after another device changed the list.
const MAX_RETRIES = 5;
// LANDED_MS: a request without an answer can still arrive at the server for a moment. After this time
// the server has given up reading it (its limit is 30 s), so what is not there now never comes.
export const LANDED_MS = 2 * 60_000;
const LOCK_WAIT_MS = 30_000;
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
export type AiFailure = { ok: false; code: string; message: string; roomId?: string; unsure?: true };

// AiResult is the outcome of an operation. A failure has a text for the person and, when it happened on
// one board, its room id. left names every board that could not be closed, also after a success.
export type AiResult<T = object> = (({ ok: true } & T) | AiFailure) & { left: AiLeft[] };

// AiApp is one connected AI app.
export interface AiApp {
  id: string; // connection id
  name: string; // may be ""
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
  // The server does not know this browser's secret of the connection. It was deleted, or another browser
  // replaced the secret and the app works on: this browser cannot tell. It can only be removed here
  // (disconnectAiApp).
  gone: boolean;
  lastUsedDay: string | null; // "YYYY-MM-DD"
  tokenUnseen: boolean; // a token was made, but the person left before it was shown
  boards: AiAppBoard[];
}

// ---- Reading -----------------------------------------------------------------------------------

// listAiApps returns the connected AI apps of this browser, the newest first.
export function listAiApps(): { ok: true; apps: AiApp[] } | AiFailure {
  try {
    const { ai, steps } = readAiStore();
    const active = ai.filter((a) => a.off !== true).sort((a, b) => b.at - a.at || (a.c < b.c ? -1 : 1));
    const ending = new Set(steps.filter((s) => s.do === "disconnect").map((s) => s.c));
    return { ok: true, apps: active.map((a) => ({ id: a.c, name: a.n, connectedAt: a.at, ending: ending.has(a.c) })) };
  } catch (err) {
    return failure(err);
  }
}

// mayAllow reports whether this browser can open a board to an AI app: it has the owner link of a
// board of this server.
export function mayAllow(room: DeviceRoom): boolean {
  return room.role === "owner" && room.host === location.origin;
}

// readAiApp reads the boards of an AI app and asks every board what the app may do there. That is no
// use of a board: its timer goes on. A board that cannot be checked does not fail the others.
export async function readAiApp(id: string, api = new ApiClient()): Promise<{ ok: true; app: AiAppState } | AiFailure> {
  try {
    const entry = connection(id);
    const base = { id, name: entry.n };
    let opened: Opened;
    try {
      opened = await openConnection(api, entry);
    } catch (err) {
      if (codeOf(err) !== "ai_gone") throw err;
      const boards = (readAiStore().known[id] ?? []).map((b): AiAppBoard => boardOf(b, "unknown"));
      return { ok: true, app: { ...base, gone: true, lastUsedDay: null, tokenUnseen: false, boards } };
    }
    const { info, list } = opened;
    const steps = readAiStore().steps.filter((s) => s.c === id);
    const tokenUnseen = steps.some((s) => s.do === "new-token" && s.m === info.mine);
    const checked = await Promise.all(list.boards.map(async (b) => ({ b, board: await checkBoard(api, b) })));
    // A board that was removed while its entry could not be: the person is done with it. It is left out
    // only when its token is surely closed. A tab that closed in between can have left it open.
    const removed = (b: AiBoard): boolean => steps.some((s) => s.do === "remove" && s.r === b.r && s.t === b.t);
    const boards = checked.filter(({ b, board }) => !(isOver(board) && removed(b))).map(({ board }) => board);
    return { ok: true, app: { ...base, gone: false, lastUsedDay: info.lastUsedDay, tokenUnseen, boards } };
  } catch (err) {
    return failure(err);
  }
}

function boardOf(b: { r: string; n: string }, status: AiAppBoard["status"]): AiAppBoard {
  const room = getRoom(b.r);
  const name = room !== null && room.name !== "" ? room.name : b.n;
  return { roomId: b.r, name, status, access: null, lastUsedAt: null, mayChange: room !== null && mayAllow(room) };
}

async function checkBoard(api: ApiClient, b: AiBoard): Promise<AiAppBoard> {
  const link = linkOf(b.r, "edit");
  if (link === null) return boardOf(b, "unknown");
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
    if (boards.length === 0) throw new AiError("ai_no_board");
    if (boards.length > MAX_AI_BOARDS) throw new AiError("ai_boards_full");
    const address = wellFormed(input.address ?? "");
    if (codePoints(address) > MAX_ADDRESS) throw new AiError("bad_request");
    const proof = boards.map((b) => ownBoard(b.roomId))[0] as OwnBoard; // checks all before the first request

    const c = newId(16);
    const x = newSecret();
    const step: StepOf<"connect"> = { id: newId(8), do: "connect", c, at: Date.now(), x: b64u(x) };
    changeAiStore((store) => {
      if (store.ai.filter((a) => a.off !== true).length >= MAX_AI) throw new AiError("ai_full");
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
      saveStep(step);
      const client = api.withSecret(await aiAuth(x));
      await client.createAiConnection(body).catch(async (err: unknown) => {
        if (refused(err)) delete step.sent;
        else if (await client.getAiConnection().then(() => true, () => false)) return; // only the answer got lost
        throw err;
      });
      changeAiStore((store) => {
        const at = Date.now();
        store.ai.push({ c, x: [at, b64u(x)], n: cut(input.name, MAX_ROOM_NAME), u: address, at });
        store.known[c] = list.boards.map(({ r, t, n }) => ({ r, t, n }));
        store.steps = store.steps.filter((s) => s.c !== c);
        store.steps.push({ id: newId(8), do: "new-token", c, at, m: body.mine }); // nobody has seen it yet
      });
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
    const made: StepOf<"token">[] = [];
    const add: { board: AiBoard | null; sent: boolean } = { board: null, sent: false };
    try {
      await changeList(api, entry, roomId, async (boards) => {
        const now = boards.find((b) => b.r === roomId);
        if (now !== undefined) {
          if (now.t === add.board?.t) return null; // written, only the answer got lost
          // The board is in the list: by this browser before, or by another device a moment ago. When
          // its token still works, that one stays and only its rights change.
          if (await setRights(api, own, now.t, access)) {
            keepToken(id, now);
            await settle(made, (s) => takeBack(api, s));
            add.board = null;
            return null;
          }
        } else if (boards.length >= MAX_AI_BOARDS) {
          throw new AiError("ai_boards_full");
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
    if (add.board !== null) for (const s of made) quietly(() => dropStep(s));
    return {};
  });
}

// setAiRights changes only what an AI app may do on a board that is open to it. It counts from the app's
// next call. It never opens a board that was closed somewhere else.
export function setAiRights(id: string, roomId: string, access: AiAccess, api = new ApiClient()): Promise<AiResult> {
  return run(async () => {
    const own = ownBoard(roomId);
    const { list } = await openForChange(api, connection(id));
    const board = list.boards.find((b) => b.r === roomId);
    if (board === undefined || !(await setRights(api, own, board.t, access))) throw new AiError("ai_board_closed", { roomId });
    keepToken(id, board);
    return {};
  });
}

// removeAiBoard closes a board for an AI app. later is true when the access has ended but the list
// could not be changed yet: the next visit does it.
export function removeAiBoard(id: string, roomId: string, api = new ApiClient()): Promise<AiResult<{ later: boolean }>> {
  return run(async () => {
    const entry = connection(id);
    const { list } = await openForChange(api, entry);
    const found = { board: list.boards.find((b) => b.r === roomId) };
    if (found.board === undefined) {
      // An addition whose answer got lost, here or in another browser, can still be on its way. The list is
      // written once more as it is: a write for the older version is refused then.
      await changeList(api, entry, roomId, async (boards) => {
        found.board = boards.find((b) => b.r === roomId);
        return found.board === undefined ? boards : null;
      });
    }
    const { board } = found;
    if (board === undefined) return { later: false };
    const step: StepOf<"remove"> = { id: newId(8), do: "remove", c: id, at: Date.now(), r: roomId, n: board.n, t: board.t };
    quietly(() => { // a browser that cannot save can still end access
      changeAiStore((store) => {
        // Another token that was made for this board and is not in the list has to end too.
        for (const s of store.steps) if (s.do === "token" && s.c === id && s.r === roomId && s.t !== board.t) s.end = true;
        store.steps.push(step);
      });
    });
    let closed: boolean | undefined;
    let reopened: boolean;
    try {
      closed = await closeToken(api, roomId, board.t);
      reopened = await takeFromList(api, step, closed);
    } catch (err) {
      if (closed === true) return { later: true };
      if (closed === undefined) {
        quietly(() => dropStep(step)); // the board is still open, and the person is told so
        throw err;
      }
      // Its token stays open, and it can have left the list all the same: it is named from now on.
      quietly(() => endRemoval(step, false));
      throw unsure(err, roomId);
    }
    if (reopened) throw unsure(new AiError("conflict"), roomId); // it is open again with another token
    return { later: false };
  });
}

// newAiAppToken gives an AI app a new token, which exists only in this result. Call aiTokenShown when it
// is on screen. The old one stops at once; the boards stay as they are.
export function newAiAppToken(id: string, api = new ApiClient()): Promise<AiResult<{ token: string }>> {
  return run(async () => {
    const entry = connection(id);
    const x = fromB64u(entry.x[1]);
    const { token, keys, sealList } = await newKeys(id, x);
    const client = api.withSecret(await aiAuth(x));
    // The person can leave before the token is on screen. The next visit then knows it by "mine".
    const step: AiStep = { id: newId(8), do: "new-token", c: id, at: Date.now(), m: keys.mine };
    saveStep(step);
    let sure = true; // the server took no request whose answer got lost
    try {
      await retry(async () => {
        const { info, list } = await openForChange(api, entry);
        if (info.mine === keys.mine) return; // done, only the answer got lost
        const body = { ...keys, ifVersion: info.version, list: await sealList(list) };
        await write(client.replaceAiToken(body).catch((err: unknown) => {
          if (!refused(err) && !isConflict(err)) sure = false;
          throw err;
        }));
      });
    } catch (err) {
      if (sure) quietly(() => dropStep(step));
      throw err;
    }
    quietly(() => {
      changeAiStore((store) => {
        store.steps = store.steps.filter((s) => s.do !== "new-token" || s.c !== id || s.id === step.id);
      });
    });
    return { token };
  });
}

// aiTokenShown says that the person sees the token of an AI app now. Until then the next visit says that
// it was never shown (AiAppState.tokenUnseen).
export function aiTokenShown(id: string): void {
  quietly(() => {
    changeAiStore((store) => {
      store.steps = store.steps.filter((s) => s.do !== "new-token" || s.c !== id);
    });
  });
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
    const step: StepOf<"disconnect"> = { id: newId(8), do: "disconnect", c: id, at: Date.now() };
    const how = await disconnect(api, connection(id), step, remove);
    if (how === "gone" && !remove) throw new AiError("ai_gone");
    return { later: how === "later", ...(how === "gone" ? { gone: true as const } : {}) };
  });
}

// hasAiSteps reports whether an operation left something undone, or is still at work: after
// finishAiSteps the apps have to be read again.
export function hasAiSteps(): boolean {
  try {
    return readAiStore().steps.length > 0;
  } catch {
    return false;
  }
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
      quietly(() => changeAiStore((store) => void (store.steps = store.steps.map((s) => tokens.find((t) => t.id === s.id) ?? s))));
    }
    steps.sort((a, b) => order.indexOf(a.do) - order.indexOf(b.do));
    await settle(steps, (s) => finishStep(api, s));
    return {};
  });
}

// forgetAiLeft stops naming a board that this browser cannot close, when the person says so.
export function forgetAiLeft(left: AiLeft): void {
  quietly(() => {
    changeAiStore((store) => {
      store.steps = store.steps.filter((s) => s.do !== "token" || s.c !== left.connectionId || s.r !== left.roomId);
    });
  });
}

// ---- The list of a connection ------------------------------------------------------------------

type Opened = { info: AiConnectionInfo; list: AiList; listKey: CryptoKey; client: ApiClient };

// connection returns the stored entry of a connected AI app.
function connection(id: string): MyAi {
  const entry = readAiStore().ai.find((a) => a.c === id && a.off !== true);
  if (entry === undefined) throw new AiError("ai_gone");
  return entry;
}

// openConnection reads a connection and opens its list. It throws ai_gone when the server does not have
// it any more and ai_unreadable when the list does not open.
async function openConnection(api: ApiClient, entry: MyAi): Promise<Opened> {
  const x = fromB64u(entry.x[1]);
  const client = api.withSecret(await aiAuth(x));
  const info = await inRecord(client.getAiConnection());
  try {
    const listKey = await importKey(await openListKey(await importKey(await aiOwnerKey(x)), entry.c, "ai-owner-key", info.mine));
    return { info, listKey, client, list: await openAiList(listKey, entry.c, info.list) };
  } catch {
    throw new AiError("ai_unreadable");
  }
}

// openForChange is openConnection for an operation: it also remembers which boards the list holds. That
// is a help for later: no operation, least of all one that ends access, fails because it cannot be saved.
async function openForChange(api: ApiClient, entry: MyAi): Promise<Opened> {
  const opened = await openConnection(api, entry);
  quietly(() => saveKnown(entry.c, opened.list.boards));
  return opened;
}

function saveKnown(c: string, boards: AiBoard[]): void {
  changeAiStore((store) => {
    store.known[c] = boards.map(({ r, t, n }) => ({ r, t, n }));
  });
}

// changeList changes the entry of one board in the list of a connection. change gets the boards as the
// server has them now and returns the new ones, or null when there is nothing (more) to write. Entries of
// other boards that surely open nothing any more leave the list with the same write, so they never take
// the place of a board. One that cannot be checked stays.
async function changeList(
  api: ApiClient,
  entry: MyAi,
  roomId: string,
  change: (boards: AiBoard[]) => Promise<AiBoard[] | null>,
): Promise<void> {
  await retry(async () => {
    const { info, list, listKey, client } = await openForChange(api, entry);
    const over = await Promise.all(list.boards.map(async (b) => b.r !== roomId && isOver(await checkBoard(api, b))));
    const boards = await change(list.boards.filter((_, i) => !over[i]));
    if (boards === null) return;
    const blob = await sealAiList(listKey, entry.c, { ...list, boards });
    await write(client.replaceAiList({ ifVersion: info.version, list: blob }));
    quietly(() => saveKnown(entry.c, boards));
  });
}

// Again says that a write did not happen because another device was faster, or that its answer got
// lost: reading the list again shows which.
class Again extends Error {
  readonly why: unknown;

  constructor(why: unknown) {
    super("again");
    this.why = why;
  }
}

// write waits for a write to a connection and throws Again when it may be made once more.
async function write(answer: Promise<unknown>): Promise<void> {
  try {
    await inRecord(answer);
  } catch (err) {
    throw refused(err) ? err : new Again(err);
  }
}

// retry runs attempt until its write is done, at most MAX_RETRIES times again. attempt reads the
// list first, so it sees what is really stored.
async function retry(attempt: () => Promise<void>): Promise<void> {
  for (let again = 0; ; again++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof Again)) throw err;
      if (again === MAX_RETRIES) throw err.why;
    }
  }
}

// newKeys makes a token with a new list key: the sealed copies of the key for both sides and the
// function that seals a list with it.
async function newKeys(c: string, x: Uint8Array): Promise<{
  token: string;
  keys: { tokenHash: string; wrapped: string; mine: string };
  sealList: (list: AiList) => Promise<string>;
}> {
  const token = newAiToken();
  const raw = newKey();
  const keys = {
    tokenHash: await hashSecret(token),
    wrapped: await sealListKey(await importKey(await aiWrapKey(token)), c, "ai-key", raw),
    mine: await sealListKey(await importKey(await aiOwnerKey(x)), c, "ai-owner-key", raw),
  };
  const listKey = await importKey(raw);
  return { token: formatAiToken(token), keys, sealList: (list) => sealAiList(listKey, c, list) };
}

// inRecord turns the server's "not here" for a connection into ai_gone.
async function inRecord<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    throw err instanceof ApiError && err.status === 404 && err.code === "not_found" ? new AiError("ai_gone") : err;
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
  if (room === null || link === null) throw new AiError("ai_not_owner", { roomId });
  return { link, room };
}

// onBoard names the board in an error of one of its requests. changes: the request changes what an AI app
// may do there, so without an answer nobody knows whether it did.
async function onBoard<T>(roomId: string, answer: Promise<T>, changes = false): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    if (err instanceof AiError) throw err;
    if (changes && !refused(err)) throw unsure(err, roomId);
    throw new AiError(codeOf(err), { roomId, text: rateLimitText(err) ?? undefined });
  }
}

// unsure is the error of a change that may have happened all the same (AiFailure).
function unsure(err: unknown, roomId: string): AiError {
  return new AiError(codeOf(err), { roomId, text: failure(err).message, unsure: true });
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
  const nameBlob = await seal(key, roomId, "token-name", new TextEncoder().encode(JSON.stringify({ name })));
  const secretHash = await hashSecret(secret);
  const n = cut(room.name, MAX_ROOM_NAME);
  const step: StepOf<"token"> = { id: newId(8), do: "token", c, at: Date.now(), r: roomId, n, t: "", b: nameBlob };
  saveStep(step);
  made.push(step);
  const answer = client.createToken(roomId, { secretHash, kind: "web", rights: access, nameBlob }).catch((err: unknown) => {
    if (refused(err)) {
      made.splice(made.indexOf(step), 1); // there is no token
      quietly(() => dropStep(step));
    }
    throw err;
  });
  step.t = (await onBoard(roomId, answer)).tokenId;
  saveStep(step);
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

// closeToken revokes a board's token. true: it does not work any more, also because the board is gone.
// false: this browser cannot do it, because it has no link of the board that may.
async function closeToken(api: ApiClient, roomId: string, tokenId: string): Promise<boolean> {
  const link = linkOf(roomId, "edit");
  if (link === null) return false;
  try {
    await onBoard(roomId, api.withSecret(link.secret).revokeToken(roomId, tokenId), true);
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
      if (done) dropStep(step);
      else saveStep(step);
    } catch (err) {
      all = false;
      quietly(() => saveStep(step));
      if (isOffline(err)) return false;
    }
  }
  return all;
}

// keepToken ends the steps that would close the token of a board again. The person has just opened that
// board, so an earlier try that was not finished must not close it on the next visit.
function keepToken(c: string, board: { r: string; t: string }): void {
  if (readAiStore().steps.some((s) => isStepOf(s, c, board))) {
    changeAiStore((store) => {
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
      return (await disconnect(api, connection(step.c), step)) !== "later";
    case "remove":
      await takeFromList(api, step, await closeToken(api, step.r, step.t));
      return true;
    case "token":
      return (step.end !== true && (await isListed(api, step))) || takeBack(api, step);
    default:
      return takeBack(api, step);
  }
}

// isListed reports whether the token of a step is in the list of its connection after all: only the last
// answer got lost, or the tab closed when everything was done. It throws when nobody can say, also when
// the server does not know this browser's secret: the app may work on.
async function isListed(api: ApiClient, step: StepOf<"token">): Promise<boolean> {
  const entry = readAiStore().ai.find((a) => a.c === step.c && a.off !== true);
  // Its id was never known, or this browser never finished the connection or ended it: no list has it.
  if (step.t === "" || entry === undefined) return false;
  const { list } = await openForChange(api, entry);
  return list.boards.some((b) => b.r === step.r && b.t === step.t);
}

// takeBack undoes what a step made: it closes the token of a board, or deletes a connection that was
// never finished. It returns whether the step is done. The time alone never ends a step, because the
// clock of a device can be wrong.
async function takeBack(api: ApiClient, step: AiStep): Promise<boolean> {
  const age = Date.now() - step.at;
  if (step.do === "token") {
    if (step.t === "" && !(await findToken(api, step))) return step.none === true && age > LANDED_MS;
    return step.t === "" || closeToken(api, step.r, step.t);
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
    return false;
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
    await changeList(api, connection(step.c), step.r, async (boards) => {
      reopened = boards.some((b) => b.r === step.r && !is(b));
      return boards.some(is) ? boards.filter((b) => !is(b)) : null;
    });
  } catch (err) {
    if (codeOf(err) !== "ai_gone") throw err; // else there is no list any more
  }
  endRemoval(step, closed);
  return reopened;
}

// endRemoval ends a "remove" step and what earlier tries left for the same token. One "token" step names
// the token when it could not be closed.
function endRemoval(step: StepOf<"remove">, closed: boolean): void {
  changeAiStore((store) => {
    store.steps = store.steps.filter((s) => !isStepOf(s, step.c, step));
    if (!closed) store.steps.push(openToken(step.c, step));
  });
}

// openToken is the step of a token that could not be closed.
function openToken(c: string, { r, t, n }: { r: string; t: string; n: string }): StepOf<"token"> {
  return { id: newId(8), do: "token", c, at: Date.now(), r, n, t, b: "", end: true };
}

// disconnect closes every board of a connection, deletes it and marks it as disconnected ("done").
// "later": every board is closed but the server could not delete the connection. "gone": the server does
// not know this browser's secret, and another browser may still manage the connection. With remove the
// boards this browser knows of are closed then, and it forgets the connection without a mark; else the
// connection stays and the step ends, so that the page can say it and ask. Only the version that was read
// is deleted: a board that another browser opens meanwhile is closed in the next round.
async function disconnect(api: ApiClient, entry: MyAi, step: StepOf<"disconnect">, remove = false): Promise<"done" | "later" | "gone"> {
  const { c } = entry;
  const client = api.withSecret(await aiAuth(fromB64u(entry.x[1])));
  const tried = new Set<string>();
  const open: AiStep[] = [];
  let offline = false;
  let gone = false;
  let allTried = false;
  try {
    await retry(async () => {
      allTried = false;
      let boards: { r: string; t: string; n: string }[];
      let version: number | undefined;
      try {
        const { info, list } = await openForChange(api, entry);
        [boards, version] = [list.boards, info.version];
      } catch (err) {
        gone = codeOf(err) === "ai_gone";
        if (gone && !remove) return;
        if (!gone && codeOf(err) !== "ai_unreadable") throw err;
        boards = readAiStore().known[c] ?? [];
      }
      quietly(() => saveStep(step)); // a browser that cannot save can still end access
      for (const b of boards.filter(({ t }) => !tried.has(t))) {
        tried.add(b.t);
        const closed = !offline && (await closeToken(api, b.r, b.t).catch((err: unknown) => {
          offline = isOffline(err);
          return false;
        }));
        if (!closed) open.push(openToken(c, b));
      }
      allTried = true;
      if (gone) return;
      await inRecord(client.deleteAiConnection(version)).catch((err: unknown) => {
        // Another browser can have replaced the secret just now: reading again decides that too.
        throw isConflict(err) || codeOf(err) === "ai_gone" ? new Again(err) : err;
      });
    });
  } catch (err) {
    if (allTried && open.length === 0 && !isConflict(err)) return "later";
    if (open.length > 0) quietly(() => changeAiStore((store) => void store.steps.push(...open)));
    throw err;
  }
  changeAiStore((store) => {
    if (!gone) store.ai = store.ai.map((a) => (a.c === c ? { ...a, off: true, at: Math.max(Date.now(), a.at + 1) } : a));
    else if (remove) store.ai = store.ai.filter((a) => a.c !== c);
    else store.steps = store.steps.filter((s) => s.do !== "disconnect" || s.c !== c);
    store.steps.push(...open);
  });
  return gone ? "gone" : "done";
}

// leftOpen returns the boards that may still be open to an AI app although no list should have them.
function leftOpen(): AiLeft[] {
  const left = new Map<string, AiLeft>();
  quietly(() => {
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
    return await oneAtATime(async () => {
      const outcome = await operation().then((value) => ({ ok: true as const, ...value }), failure);
      return { ...outcome, left: leftOpen() };
    });
  } catch (err) {
    return { ...failure(err), left: [] };
  }
}

let queue: Promise<unknown> = Promise.resolve();

// oneAtATime waits until no other operation runs in any tab of this browser. The browser gives the lock
// back when a tab closes, so a step that is stored while nobody has the lock was left behind. Every
// browser that can open a board has these locks; without them only this page is in line.
async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const locks = (navigator as Partial<Navigator>).locks;
  if (locks === undefined) {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  }
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), LOCK_WAIT_MS);
  try {
    return await locks.request("kanished.ai", { signal: wait.signal }, () => {
      clearTimeout(timer);
      return work();
    });
  } catch (err) {
    throw wait.signal.aborted ? new AiError("ai_busy") : err;
  } finally {
    clearTimeout(timer);
  }
}

function codeOf(err: unknown): string {
  if (err instanceof AiError) return err.code;
  if (err instanceof ListFullError) return "ai_boards_full";
  return errorCode(err);
}

function failure(err: unknown): AiFailure {
  const code = codeOf(err);
  const known = err instanceof AiError ? err : undefined;
  const message = known?.text ?? rateLimitText(err) ?? messageFor(code);
  return {
    ok: false,
    code,
    message,
    ...(known?.roomId !== undefined ? { roomId: known.roomId } : {}),
    ...(known?.unsure === true ? { unsure: true } : {}),
  };
}

function isConflict(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === "conflict";
}

// refused reports whether a write surely did not happen: the server itself said no, or the request was
// never sent. Without an answer, or with one that is not the server's, nobody knows. A conflict counts
// as "not sure" too: it is also the answer to a request that a browser sent twice.
function refused(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  if (err.status === 0) return err.code === "bad_request";
  if (err.code === "bad_response" || isConflict(err)) return false;
  return err.status < 500 || err.status === 507;
}

function isOffline(err: unknown): boolean {
  const code = codeOf(err);
  return code === "network" || code === "timeout";
}

// cut makes a name of at most max code points that is valid text without spaces at its ends.
function cut(name: string, max: number): string {
  return trimAscii([...trimAscii(wellFormed(name))].slice(0, max).join(""));
}

// quietly runs a write to this browser's storage whose failure changes nothing for the person.
function quietly(work: () => void): void {
  try {
    work();
  } catch {
    // the next visit finds the step again
  }
}
