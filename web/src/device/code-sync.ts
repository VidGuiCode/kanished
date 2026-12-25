// Keeps this browser and the person's list on the server in step (PROTOCOL.md §9.5). syncList reads the
// list, merges it with this browser's copy, adds the changes of this device, writes it when it is another
// one, and then makes the rooms of this device follow it. It also makes the first list of a new code and
// puts the list under a new code, because both have to survive a closed tab and a lost answer like any
// other change: the next sync finds in the store what is not finished.
//
// A sync that fails takes nothing away: the rooms stay, and the changes wait for the next one.
//
// The functions here that change what is stored and return no promise are called only inside inStorage.
import { ApiClient, ApiError, permanentCode } from "../api/client";
import type { Role } from "../api/client";
import { importKey } from "../crypto/aead";
import { aiAuth } from "../crypto/ai";
import { b64u, fromB64u } from "../crypto/b64u";
import { codeAuth, codeListKey, parseCode } from "../crypto/code";
import { formatLink, parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { formatMyBoards, MAX_AI, openMyBoards, parseMyBoards, sealMyBoards } from "../crypto/my-boards";
import type { MyAi, MyBoards } from "../crypto/my-boards";
import { recordId } from "../crypto/record";
import { hashSecret } from "../crypto/secrets";
import { changeAiStore, dropNewSecrets, keepNewSecrets, planNewSecrets, readAiStore, stepsForList } from "./ai-store";
import { changeCode, forgetCode, noteChange, readCode, staysHere, useOf } from "./code";
import type { CodeStore } from "./code";
import {
  afterLost, applyTodo, compareForCode, doubts, EMPTY, joinAi, joinCopy, linkInUse, missing, noteInto, otherLink, ownDoubts, ROLES, sendingOf,
  settleRooms, takeLink,
} from "./code-rules";
import type { LinkInUse, Works } from "./code-rules";
import { DeviceError } from "./errors";
import { mergeMyBoards } from "./merge";
import { changeRooms, getRoom, listRooms, removeRoomNow, roleRank, updateRoomNow } from "./rooms";
import type { DeviceRoom } from "./rooms";
import { Again, codeOf, inStorage, isOffline, oneAtATime, quietly, refused, retry } from "./run";

// MAX_PROOFS is how many boards are shown to the server, one after the other, to make the first list.
const MAX_PROOFS = 5;

// withCode makes work the only one of this browser that changes the code or syncs. The hook of the rooms
// (device/code.ts) does not wait for it.
export function withCode<T>(work: () => Promise<T>): Promise<T> {
  return oneAtATime("kanished.code", "code_busy", work);
}

// Synced is what a sync that worked still has to say. aiFull: there are more than 20 AI apps together, so
// some stay on this device. waits: why a new code has to wait; the list is in step under the old one.
export interface Synced {
  aiFull: boolean;
  waits?: ApiError;
}

// syncList syncs once. It does nothing without a code and throws code_ended when the server does not have
// the list any more.
export function syncList(api: ApiClient): Promise<Synced> {
  return withCode(async () => {
    const use = useOf(readCode());
    let synced: Synced = { aiFull: false };
    if (use === "off") return synced;
    if (use === "ended") throw new DeviceError("code_ended");
    const once = (): Promise<void> => retry(async () => {
      synced = await syncOnce(api);
    });
    await once();
    if (await takeBetterLinks(api)) await once();
    return synced;
  });
}

// syncOnce reads, merges and writes once. It throws Again when the write may be made once more.
async function syncOnce(api: ApiClient): Promise<Synced> {
  const before = readCode();
  if (before === null) return { aiFull: false };
  const found = await findList(api, before);
  if (found !== null && found.code !== before.code) await inStorage(() => adoptNext(found.code));
  const server = found?.list ?? EMPTY;
  const merged = mergeMyBoards(before.list, server);
  const own = ownDoubts(before, listRooms(), merged).filter((d) => !goodLinks.has(`${d.secret} ${d.inList}`));
  const works = await askLinks(api, [...doubts(merged, before.todo), ...own]);
  for (const d of own) if (works(d.roomId, d.secret) === true) goodLinks.add(`${d.secret} ${d.inList}`);
  const inCopy = new Set(before.list.ai.map((a) => a.c));
  const alive = await aliveApps(api, server, activeHere().filter((a) => inCopy.has(a.c) && !before.only.includes(a.c)));

  // The store can have changed meanwhile: it is read again, and what is sent is made in one step.
  const ready = await inStorage(() => {
    const s = readCode();
    if (s === null || s.code !== found?.code || useOf(s) !== (found === null ? "pending" : "on")) return null; // stopped, or another code
    if (s.sending !== undefined) {
      const known = afterLost(s, s.sending, server);
      Object.assign(s, known);
      changeCode((x) => {
        Object.assign(x, known);
        delete x.sending;
      });
    }
    const added = addedApps(s, server);
    if (added.length > 0) {
      s.only = s.only.filter((c) => !added.includes(c));
      changeCode((x) => void (x.only = s.only));
    }
    const { list: base, ended } = joinCopy(s.list, server, alive);
    // An app that was disconnected ends here now: when its end has no place in the list, nothing else would
    // say it, and this browser would add the app again as a new one.
    const off = [...ended, ...base.ai.filter((a) => a.off === true)].filter((a) => !s.only.includes(a.c)).map((a) => a.c);
    if (activeHere().some((a) => off.includes(a.c))) {
      void quietly(() => changeAiStore((x) => void (x.ai = x.ai.map((a) => (off.includes(a.c) ? { ...a, off: true } : a)))));
    }
    // A link that was asked for (ownDoubts) and gave no answer waits.
    const unsure = own.filter((d) => works(d.roomId, d.secret) !== true).map((d) => d.roomId);
    const sent = { ...s.todo, boards: [...s.todo.boards, ...missing(base, listRooms(), s).filter((b) => !unsure.includes(b.r))] };
    const { list: made, left } = applyTodo(base, sent, works, Date.now());
    const apps = withApps(s, made, ended);
    const all = { code: s.code, next: s.next, base, sent, left, apps, list: base, isNew: false };
    try {
      const text = formatMyBoards({ ...made, ai: apps.ai });
      all.list = parseMyBoards(new TextEncoder().encode(text)); // as every browser reads it, and kept as our copy
      all.isNew = text !== found?.text;
    } catch (failed) {
      return { ...all, failed }; // the list is full
    }
    if (all.isNew || s.next !== undefined) void quietly(() => changeCode((x) => void (x.sending = sendingOf(sent, left, all.list))));
    return all;
  });
  if (ready === null) return { aiFull: false };
  const { next, base, sent, left, apps, list } = ready;
  let waits: ApiError | undefined;
  try {
    if ("failed" in ready) throw ready.failed;
    if (found === null) await sendFirst(api, next ?? "", list);
    else {
      if (next !== undefined) waits = await sendUnderNew(api, found, next, list);
      if ((next === undefined || waits !== undefined) && ready.isNew) {
        const { client, key, id } = await keysOf(api, found.code);
        await client.replaceMyBoards({ ifVersion: found.version, list: await sealMyBoards(key, id, list) });
      }
    }
  } catch (err) {
    // What other devices changed arrives here all the same.
    if (found !== null) await quietly(() => inStorage(() => settle(found.code, base, EMPTY, [], apps.stay, works)));
    if (!refused(err) || isGone(err)) throw new Again(err); // reading again shows whether it was done
    if (next !== undefined && waits === undefined) await inStorage(() => refuseNext(next, codeOf(err)));
    throw err;
  }
  const full = await inStorage(() => {
    const taken = waits === undefined ? next : undefined;
    if (taken !== undefined) adoptNext(taken);
    return settle(taken ?? ready.code, list, sent, left, apps.stay, works);
  });
  return { aiFull: full || apps.full, waits };
}

// ---- The list on the server --------------------------------------------------------------------

export interface FoundOnServer {
  code: string;
  version: number;
  list: MyBoards;
  text: string; // the text of list as this browser would write it
}

// readList reads the list of a code. One that this version cannot read, for whatever reason, throws
// list_newer.
export async function readList(api: ApiClient, code: string): Promise<FoundOnServer> {
  const { client, key, id } = await keysOf(api, code);
  const answer = await client.getMyBoards().catch((err: unknown) => {
    // The answer ends early when the list is replaced while it is sent (PROTOCOL.md §6.5).
    const cut = err instanceof ApiError && (err.code === "network" || (err.code === "bad_response" && err.status === 200));
    if (cut) return client.getMyBoards();
    throw err;
  });
  try {
    const list = await openMyBoards(key, id, answer.list);
    return { code, version: answer.version, list, text: JSON.stringify(mergeMyBoards(list, list)) };
  } catch {
    throw new DeviceError("list_newer"); // also when it is nested too deep to be written
  }
}

// keysOf derives what a code opens the list with: the client that may ask for it, the key of the list,
// its record id and the hash the server knows it by.
export async function keysOf(api: ApiClient, code: string): Promise<{ client: ApiClient; key: CryptoKey; id: string; hash: string }> {
  const secret = await parseCode(code);
  const auth = await codeAuth(secret);
  return {
    client: api.withSecret(auth),
    key: await importKey(await codeListKey(secret)),
    id: await recordId(auth),
    hash: await hashSecret(auth),
  };
}

// isGone reports whether the server itself said that it has no list for a code: it never had one, or the
// code was replaced, deleted or not used for a year. A page of a proxy says nothing about that.
export function isGone(err: unknown): boolean {
  return err instanceof ApiError && ((err.status === 404 && err.code === "not_found") || (err.status === 410 && err.code === "gone"));
}

// findList reads the list of the code in use, or of the new one when that took its place already and only
// the answer got lost. null: the first list is not made yet. When the server has neither, this browser
// stops using them, keeps its rooms and a code that the person has not saved, and code_ended is thrown.
async function findList(api: ApiClient, s: CodeStore): Promise<FoundOnServer | null> {
  const { code, next } = s;
  if (code === undefined && s.nextAt === undefined) return null;
  for (const one of [code, next]) {
    if (one === undefined) continue;
    try {
      return await readList(api, one);
    } catch (err) {
      if (!isGone(err)) throw err;
      if (code === undefined && (err as ApiError).status === 404) return null;
    }
  }
  await inStorage(() => {
    void quietly(dropNewSecrets);
    changeCode((x) => {
      if (x.code !== code || x.next !== next) return;
      remindOfOwnerKeys(x);
      x.ended = true;
      dropNext(x);
      if (x.code !== undefined && !x.saved) x.unsaved = x.code;
      delete x.code;
      delete x.refused;
      delete x.sending;
    });
  });
  throw new DeviceError("code_ended");
}

// sendFirst makes the list of the first code. The server wants to see a link of a board it has: the first
// of the boards in the list that works, the person's own boards before the others. The server counts the new lists
// of each board, so one that had too many of them, perhaps by others, says nothing about the next (P3-REVIEW).
async function sendFirst(api: ApiClient, next: string, list: MyBoards): Promise<void> {
  const { client, key, id } = await keysOf(api, next);
  const blob = await sealMyBoards(key, id, list);
  const listed = new Set(list.boards.filter((b) => linkInUse(b) !== null).map((b) => b.r));
  const rooms = listRooms().filter((r) => r.host === location.origin && listed.has(r.roomId));
  rooms.sort((a, b) => roleRank(b.role) - roleRank(a.role)); // of the same role the last opened first
  let limited: unknown;
  for (const room of rooms.slice(0, MAX_PROOFS)) {
    await inStorage(() => changeCode((x) => {
      if (x.next === next) x.nextAt = Date.now(); // from now on the server may have it
    }));
    try {
      await client.createMyBoards({ room: room.roomId, roomSecret: parseLink(room.link).secret, list: blob });
      return;
    } catch (err) {
      if (codeOf(err) === "rate_limited") limited ??= err;
      else if (permanentCode(err) !== "forbidden") throw err; // else this link does not work any more
    }
  }
  if (limited !== undefined) throw limited;
  const only = readCode()?.only ?? [];
  const stays = listRooms().some((r) => r.host === location.origin && only.includes(r.roomId));
  throw new DeviceError(stays ? "code_only_here" : "code_no_board");
}

// sendUnderNew puts the list under the new code; the old one is refused from then on. Whoever has the old
// code can know the secrets of the AI connections in the list, so each gets a new one after it. It returns
// the server's answer when that takes no new code for now, which can last a day.
async function sendUnderNew(api: ApiClient, found: FoundOnServer, next: string, list: MyBoards): Promise<ApiError | undefined> {
  const apps = list.ai.filter((a) => a.off !== true);
  if (apps.length > 0) readAiStore(); // when it cannot be read, nobody knows whether one that stays here is meant
  await inStorage(() => planNewSecrets(apps.filter((a) => !staysHere(a.c))));
  const { client } = await keysOf(api, found.code);
  const { key, id, hash } = await keysOf(api, next);
  try {
    await client.replaceMyCode({ ifVersion: found.version, newAuthHash: hash, list: await sealMyBoards(key, id, list) });
    return undefined;
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) return err;
    throw err;
  }
}

// ---- What this browser keeps -------------------------------------------------------------------

function dropNext(s: CodeStore): void {
  delete s.next;
  delete s.nextAt;
}

// adoptNext makes the new code the one in use: the server has its list. A code that took the place of
// another one was saved by the person before it was sent; the first one was not shown yet.
function adoptNext(next: string): void {
  if (readCode()?.code !== undefined) void quietly(keepNewSecrets);
  changeCode((s) => {
    if (s.next !== next) return;
    s.saved = s.code !== undefined;
    s.code = next;
    dropNext(s);
    for (const key of ["ended", "refused", "unsaved"] as const) delete s[key];
  });
}

// refuseNext forgets a new code that the server refused for good. The person has not seen a first one; one
// that should take the place of another is named in refused, because the person saved it.
function refuseNext(next: string, why: string): void {
  const s = readCode();
  if (s === null || s.next !== next) return;
  if (s.code === undefined && s.ended !== true) {
    forgetCode();
    return;
  }
  void quietly(dropNewSecrets);
  changeCode((x) => {
    dropNext(x);
    if (x.code !== undefined) x.refused = why;
  });
}

// remindOfOwnerKeys brings the reminder to save the owner key back for the boards whose owner link this
// browser had in the list of s, before it stops using that list: nothing else keeps them now. It comes back
// once, also where it was dismissed; the person can dismiss it again. A board that stays on this device never
// relied on the list, so its reminder stays as it is. Storage that refuses the change stops nothing.
export function remindOfOwnerKeys(s: CodeStore): void {
  const relied = (r: DeviceRoom): boolean =>
    r.host === location.origin && r.role === "owner" && !r.ownerKeySaved && !s.only.includes(r.roomId) && compareForCode(s.list, r) === "shared";
  changeRooms((rooms) => rooms.map((r) => (relied(r) ? { ...r, ownerKeyReminderOff: false } : r)));
}

// settle makes the rooms, the AI apps and the copy of this browser follow a list. sent are the changes
// that are in it, except those of the rooms in left; stay are AI apps that stay on this device from now on.
// What stayed before is read again here: the person can have opened such a room by a link meanwhile. The
// rooms are written first: when the page closes in between, the next sync does the same once more. It
// returns whether some AI apps had no place here.
export function settle(
  code: string | undefined, list: MyBoards, sent: MyBoards, left: string[], stay: readonly string[], works?: Works,
): boolean {
  const s = readCode();
  if (s === null || s.code !== code) return false;
  let apps: string[] | null = null; // cannot be read
  void quietly(() => (apps = activeApps().map((a) => a.c)));
  let after = s;
  const written = changeRooms((rooms) => {
    const settled = settleRooms({ ...s, only: [...new Set([...s.only, ...stay])] }, rooms, list, sent, left, apps, works);
    after = settled.store;
    return settled.rooms;
  });
  if (!written) throw new DeviceError("code_storage");
  changeCode((x) => {
    Object.assign(x, after);
    if (sent !== EMPTY) delete x.sending; // it arrived
  });

  let full = false;
  void quietly(() => {
    const { ai } = readAiStore();
    const joined = joinAi(ai, list.ai.filter((a) => !after.only.includes(a.c)));
    full = joined.full;
    if (JSON.stringify(joined.ai) !== JSON.stringify(ai)) changeAiStore((store) => void (store.ai = joined.ai));
  });
  return full;
}

export function activeApps(): MyAi[] {
  return readAiStore().ai.filter((a) => a.off !== true);
}

// activeHere is activeApps, and none when they cannot be read.
function activeHere(): MyAi[] {
  let apps: MyAi[] = [];
  void quietly(() => (apps = activeApps()));
  return apps;
}

// addedApps returns the AI apps that stay on this device although another device put them into the list: from
// now on they belong to it like any other. One that the person removed here is not in the store, and stays away.
function addedApps(s: CodeStore, server: MyBoards): string[] {
  let added: string[] = [];
  void quietly(() => {
    const listed = new Set(server.ai.map((a) => a.c));
    added = readAiStore().ai.map((a) => a.c).filter((c) => listed.has(c) && s.only.includes(c));
  });
  return added;
}

// aliveApps returns apps without those that ended, although the list does not say it: when it has 20 entries,
// the end of an app may have had no place in it (joinCopy). Only then the server is asked for one that is not
// in the list.
export async function aliveApps(api: ApiClient, list: MyBoards, apps: readonly MyAi[]): Promise<Set<string>> {
  const alive = new Set<string>();
  for (const { c, x } of apps) {
    try {
      const isAsked = list.ai.length >= MAX_AI && !list.ai.some((a) => a.c === c);
      if (isAsked) await api.withSecret(await aiAuth(fromB64u(x[1]))).getAiConnection();
      alive.add(c);
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
  return alive;
}

// withApps adds the AI apps of this browser to those of a list. One that stays on this device is left out,
// and so is a new one that opens a board that stays here: its secret would open that board to everybody
// who has the code; stay names those, and those of ended whose end could not be saved here: without it they
// would go into the list again. full: some had no place.
function withApps(s: CodeStore, list: MyBoards, ended: readonly MyAi[] = []): { ai: MyAi[]; stay: string[]; full: boolean } {
  const stay: string[] = [];
  try {
    const { ai, known } = readAiStore();
    const listed = new Set(list.ai.map((a) => a.c));
    for (const { c, off } of ai) {
      if (off === true || listed.has(c)) continue;
      if (ended.some((a) => a.c === c) || known[c]?.some((b) => s.only.includes(b.r)) === true) stay.push(c);
    }
    const only = new Set([...s.only, ...stay]);
    return { ...joinAi(list.ai, ai.filter((a) => !only.has(a.c))), stay };
  } catch {
    return { ai: list.ai, stay, full: false }; // the boards go on without them
  }
}

// countUnsent returns how many boards and AI apps have a change that is not in the list yet. An app that
// waits for its new secret, for its end or for a place in the list counts too, and so does a new code in place
// of the one in use.
export function countUnsent(s: CodeStore): number {
  const { boards, gone } = s.todo;
  const listed = new Set(s.list.ai.flatMap((a) => [a.c, JSON.stringify(a)]));
  const { ai, stay } = withApps(s, s.list);
  const noPlace = activeHere().filter((a) => ![...s.only, ...stay].includes(a.c) && !listed.has(a.c));
  const apps = new Set([...ai.filter((a) => !listed.has(JSON.stringify(a))), ...noPlace].map((a) => a.c));
  void quietly(() => {
    for (const { c } of stepsForList(s.only)) apps.add(c);
  });
  const codes = s.code !== undefined && s.next !== undefined ? 1 : 0;
  return boards.length + gone.length + missing(s.list, listRooms(), s).length + apps.size + codes;
}

// ---- Asking whether a link works ---------------------------------------------------------------

// Links of the list that the server refused in this page: they are not asked for again at every sync.
const refusedLinks = new Set<string>();
// Every link that the server refused when it was asked for last, for removeFailed.
const deadLinks = new Set<string>();
// Links of this device that worked, each with the one that the list had instead (ownDoubts).
const goodLinks = new Set<string>();

// forgetAnswers makes this page ask for every link again.
export function forgetAnswers(): void {
  refusedLinks.clear();
  deadLinks.clear();
  goodLinks.clear();
}

// askLink asks the server what a link may do. null: it does not work. undefined: nobody knows. It throws
// only when the server cannot be reached. The answer counts as a use of the board, so a sync asks only for
// links that are not the ones it knows.
async function askLink(api: ApiClient, roomId: string, secret: string): Promise<Role | null | undefined> {
  try {
    const { role } = await api.withSecret(fromB64u(secret)).getRoom(roomId);
    deadLinks.delete(secret);
    return role;
  } catch (err) {
    if (isOffline(err)) throw err;
    const code = permanentCode(err);
    if (code !== "unauthorized" && code !== "room_not_found") return undefined;
    deadLinks.add(secret);
    return null;
  }
}

// askLinks asks for several links. Those without an answer stay unknown.
export async function askLinks(api: ApiClient, links: { roomId: string; secret: string }[]): Promise<Works> {
  const answers = new Map<string, boolean>();
  try {
    for (const { roomId, secret } of links) {
      const role = await askLink(api, roomId, secret);
      if (role !== undefined) answers.set(`${roomId} ${secret}`, role !== null);
    }
  } catch {
    // no connection: the others are not tried
  }
  return (roomId, secret) => answers.get(`${roomId} ${secret}`);
}

// takeBetterLinks gives a room of this device the link of the list when that is another one, may do at
// least as much and works for just what the list says. The link of the room stays as long as nobody knows,
// and an owner link always: it cannot be reset, so no other one is better. When the server refuses the join
// link of the list and the view link of this device works, the list has to get that one, or the code would
// open the board with a dead link. This is noted as a change; the result says whether there is one.
async function takeBetterLinks(api: ApiClient): Promise<boolean> {
  let noted = false;
  const s = readCode();
  if (s?.code === undefined) return noted;
  const waits = new Set([...s.only, ...[...s.todo.boards, ...s.todo.gone].map((x) => x.r)]);
  try {
    for (const room of listRooms()) {
      const other = otherLink(s.list, room);
      if (other === null || waits.has(room.roomId)) continue;
      const { board, link } = other;
      if (roleRank(link.role) < roleRank(room.role) || refusedLinks.has(link.secret)) continue;
      const role = await askLink(api, room.roomId, link.secret);
      if (role === undefined) continue;
      if (role === null && link.role !== "owner" && roleRank(link.role) > roleRank(room.role)) {
        const works = await askLink(api, room.roomId, secretOf(room));
        if (works === undefined) continue; // the next sync asks for both again
        await inStorage(() => {
          if (works !== room.role || getRoom(room.roomId)?.link !== room.link) return;
          // The same change as when this device had the link of the list and fell back to its own.
          const { link: better, role: lost } = takeLink(room, board, link);
          changeCode((x) => void Object.assign(x, noteInto(x, { ...room, link: better, role: lost }, room, false)));
          noted = true;
        });
      }
      if (role !== link.role) {
        refusedLinks.add(link.secret);
        continue;
      }
      const take = (r: DeviceRoom): DeviceRoom => (r.roomId === room.roomId && r.link === room.link ? takeLink(r, board, link) : r);
      await inStorage(() => changeRooms((rooms) => rooms.map(take)));
    }
  } catch {
    // no connection, or the change cannot be saved: the next sync asks
  }
  return noted;
}

const secretOf = (room: DeviceRoom): string => b64u(parseLink(room.link).secret);

// isBetter asks whether a link that a list has is better than the one of a room: it works for just what the list
// says, and it may do at least as much, or the link of the room is refused. It throws like askLink.
export async function isBetter(api: ApiClient, room: DeviceRoom, { role, secret }: LinkInUse): Promise<boolean> {
  if ((await askLink(api, room.roomId, secret)) !== role) return false;
  return roleRank(role) >= roleRank(room.role) || (await askLink(api, room.roomId, secretOf(room))) === null;
}

// hasApp reports whether the list on the server has an AI app that stays on this device, because another
// device put it there since the last sync. It only reads: a list that cannot be written says nothing about that.
export function hasApp(api: ApiClient, c: string): Promise<boolean> {
  return withCode(async () => {
    const s = readCode();
    const found = s === null ? null : await findList(api, s);
    return found?.list.ai.some((a) => a.c === c) === true;
  });
}

// linkFromList looks in the person's list for another link of a board whose own one was just refused, and
// gives it to the room of this device; when that has got another one meanwhile that is not refused too, that
// is the answer. null: none works, or this device had another link already that did not fail. An owner link
// cannot be reset, so nothing takes its place. When this browser uses another list meanwhile, or the board
// stays on this device also after a sync, nothing changes. It never throws.
export async function linkFromList(failed: Link, api = new ApiClient()): Promise<Link | null> {
  const { roomId } = failed;
  try {
    const dead = new Set([b64u(failed.secret)]);
    const isFailed = (link: string): boolean => dead.has(b64u(parseLink(link).secret));
    const room = getRoom(roomId);
    const id = readCode()?.id;
    const inUse = (): CodeStore | null => {
      const s = readCode();
      return useOf(s) === "on" && s?.id === id && !s?.only.includes(roomId) ? s : null;
    };
    if (useOf(readCode()) !== "on" || room === null || room.role === "owner" || !isFailed(room.link)) return null;
    for (const good of goodLinks) if (good.startsWith(`${b64u(failed.secret)} `)) goodLinks.delete(good); // not any more
    await syncList(api).catch(() => undefined); // the copy of this browser may have one too
    const now = getRoom(roomId);
    if (now === null) return null; // removed on another device
    if (!isFailed(now.link)) {
      const given = parseLink(now.link);
      const secret = b64u(given.secret);
      if ((await askLink(api, roomId, secret).catch(() => undefined)) !== null) return given;
      dead.add(secret); // the list did not know that it was replaced too
    }
    const board = inUse()?.list.boards.find((b) => b.r === roomId);
    if (board?.k !== b64u(failed.key)) return null;
    for (const role of ROLES) {
      const secret = board.l[role]?.[1] ?? "";
      if (secret === "" || dead.has(secret)) continue;
      if ((await askLink(api, roomId, secret)) !== role) continue;
      return await inStorage(() => {
        // The person can have opened the board by a better link meanwhile.
        const latest = getRoom(roomId);
        if (latest === null) return null;
        if (!isFailed(latest.link)) return parseLink(latest.link);
        if (inUse() === null) return null;
        const link = { ...failed, secret: fromB64u(secret) };
        // The change is noted, and with it that the link of the higher role was refused.
        updateRoomNow(roomId, { link: formatLink(link), role });
        return link;
      });
    }
  } catch {
    // the page says what it says without a list
  }
  return null;
}

// removeFailed takes a board off this device after its link was refused and the person said so. false: this
// device has got another link of it since, and keeps it. When the list has another link than the refused one,
// only the record of this device goes, and the refused link is noted: the next sync brings the board back with
// the other one, also a board that was only here, and no other device loses it. One that this page knows as
// refused too does not count. An owner link in the list is never emptied, so nothing would come after a
// refused one.
export function removeFailed(failed: Link): Promise<boolean> {
  return inStorage(() => {
    const { roomId } = failed;
    const room = getRoom(roomId);
    if (room === null) return true;
    if (secretOf(room) !== b64u(failed.secret)) return false;
    if (!hasOtherLink(failed)) removeRoomNow(roomId);
    else if (changeRooms((rooms) => rooms.filter((r) => r.roomId !== roomId))) {
      void quietly(() => changeCode((s) => {
        s.only = s.only.filter((id) => id !== roomId);
        // Only the end of the refused link: nobody knows whether the other one works.
        Object.assign(s, noteInto(s, room, { ...room, role: "view" }, false));
      }));
      noteChange();
    }
    return true;
  });
}

// hasOtherLink reports whether the list has another link of a board than the refused one, which no page knows as
// refused: then removeFailed takes the board off no other device.
export function hasOtherLink(failed: Link): boolean {
  const secret = b64u(failed.secret);
  let links: string[] = [];
  void quietly(() => {
    const l = readCode()?.list.boards.find((b) => b.r === failed.roomId)?.l ?? {};
    if (l.owner?.[1] !== secret) links = ROLES.map((role) => l[role]?.[1] ?? "");
  });
  return links.some((link) => link !== "" && link !== secret && !deadLinks.has(link));
}
