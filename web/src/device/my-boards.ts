// The person's list of boards and the personal code that opens it (PROTOCOL.md §9.3, §9.5 and §9.6,
// FR-CODE). The views call these functions and nothing below them:
//  - A first code: createCode makes the list on the server, only then shownCode has the code to show.
//    markCodeSaved when the person copied, downloaded or confirmed it.
//  - A new code in place of it: prepareNewCode, show it, and when the person saved it useNewCode. Until that
//    worked, the old code is the one that opens the list. Nothing is kept here of a code that was not sent.
//  - A code from another browser: lookUpCode, then useCode or copyBoards, and after useCode
//    joinDeviceBoards when the person says that the boards of this device join the list too.
//  - stopCode and deleteList. The boards stay in this browser.
// markCodeSaved, stopCode and deleteList take the id that codeState gave to the page, joinDeviceBoards the whole
// state. Another tab can have entered another code since; then they change nothing (code_changed), because the
// person never meant that list.
// startMyBoards keeps the list in step while the page is open.
//
// No function throws. No code, key, link or name gets into an error.
import { ApiClient, ApiError } from "../api/client";
import { messageFor } from "../api/messages";
import { b64u } from "../crypto/b64u";
import { formatCode, newCode, parseCode } from "../crypto/code";
import { parseLink } from "../crypto/link";
import { formatMyBoards } from "../crypto/my-boards";
import type { MyAi, MyBoard, MyBoards } from "../crypto/my-boards";
import { newId } from "../crypto/secrets";
import { finishForList, openToApps } from "./ai";
import { changeAiStore, dropNewSecrets } from "./ai-store";
import { CHANGED, changeCode, CODE_KEY, forgetCode, readCode, staysHere, useOf } from "./code";
import type { CodeStore, CodeUse } from "./code";
import { applyTodo, compareForCode, EMPTY, isShared, joinAi, linkInUse, missing, otherLink, pendingOf, settleRooms, takeLink } from "./code-rules";
import { activeApps, aliveApps, askLinks, countUnsent, isBetter, isGone, keysOf, readList, remindOfOwnerKeys, settle, syncList, withCode } from "./code-sync";
import type { FoundOnServer } from "./code-sync";
import { DeviceError } from "./errors";
import { changeRooms, getRoom, listRooms, roleRank, ROOMS_KEY, updateRoomNow } from "./rooms";
import type { DeviceRoom } from "./rooms";
import { codeOf, failure, inStorage, oneAtATime, quietly, refused } from "./run";

// CodeResult is the outcome of an operation. A failure has a text for the person. retryAfter: the server
// wants that many seconds of quiet. waiting: how many changes are not in the list (code_unsent). roomId:
// the board it is about (ai_board_here). unsure: it may have worked all the same (deleteList).
export type CodeResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string; retryAfter?: number; waiting?: number; roomId?: string; unsure?: true };

// Names are the boards and the AI apps of a list by name; "" when a name is not known.
export interface Names {
  boards: string[];
  apps: string[];
}

// OnlyHere is what stays on this device: the boards, so that a page with many of them needs no more than
// one codeState, and the AI apps.
export interface OnlyHere {
  boards: { id: string; name: string }[];
  apps: { id: string; name: string }[];
}

// CodeState says how this browser uses a code.
export interface CodeState {
  id: string; // names the list this page shows, also after it got a new code; "" without one
  // "pending": the server has not confirmed the first code yet, and it is not shown; the page goes on
  // trying. "ended": the server does not have the list any more; the boards are still here.
  state: CodeUse;
  saved: boolean; // the person has the code; else remind them
  changing: boolean; // a new code was sent but not confirmed: the old one still works, the new one may not
  refused: string | null; // why the last new code does not work
  boards: number; // boards in the list
  // Changes that are not in the list yet; a new code that is not confirmed is one. After "ended" there is no
  // list: nothing waits, no boards are in it, and no code is saved.
  waiting: number;
  onlyHere: OnlyHere; // what stays on this device
  // What the last sync of this page ran into, or a deletion after it that got no answer, as long as the same code
  // is in use: another tab that changed it reached the server since. "off": why the first code came to nothing,
  // when a sync found it out. A sync that waited while createCode was refused has only the general reason,
  // code_not_saved.
  problem: { code: string; message: string } | null;
}

// FoundList is a list that a code opened. Nothing is kept of it until the person chooses.
export interface FoundList {
  code: string;
  list: MyBoards; // as the page shows it; useCode reads it again
  names: Names;
}

// NewCode is a code that is to take the place of old, the one in use, for the list with this id.
export interface NewCode {
  id: string;
  old: string;
  code: string;
}

let problem: CodeState["problem"] = null;
let problemWith = ""; // what was in use then (inUse)
let givenUp: CodeState["problem"] = null; // why a first code was given up by a sync that nobody waited for
const watchers = new Set<() => void>();

// ---- Reading -----------------------------------------------------------------------------------

export function codeState(): CodeState {
  const nothing = { id: "", saved: false, changing: false, refused: null, boards: 0, waiting: 0, onlyHere: { boards: [], apps: [] } };
  try {
    const s = readCode();
    const state = useOf(s);
    if (s === null || state === "off") return { ...nothing, state, problem: givenUp };
    const isEnded = state === "ended";
    return {
      id: s.id,
      state,
      saved: s.saved && !isEnded,
      changing: s.code !== undefined && s.next !== undefined,
      refused: s.refused === undefined ? null : messageFor(s.refused),
      boards: isEnded ? 0 : s.list.boards.filter((b) => linkInUse(b) !== null).length,
      waiting: isEnded ? 0 : countUnsent(s),
      onlyHere: onlyHereOf(s),
      problem: problemNow(),
    };
  } catch (err) {
    return { ...nothing, state: "off", problem: problemOf(err) };
  }
}

function onlyHereOf(s: CodeStore): OnlyHere {
  let apps: OnlyHere["apps"] = [];
  try {
    apps = activeApps().filter((a) => s.only.includes(a.c)).map((a) => ({ id: a.c, name: a.n }));
  } catch {
    // their page says that they cannot be read
  }
  return { boards: listRooms().filter((r) => s.only.includes(r.roomId)).map((r) => ({ id: r.roomId, name: r.name })), apps };
}

// inUse names the list and the code that this browser uses.
function inUse(): string {
  try {
    const s = readCode();
    return `${s?.id} ${s?.code}`;
  } catch {
    return "";
  }
}

const problemNow = (): CodeState["problem"] => (problemWith === inUse() ? problem : null);

// noteProblem keeps why the list is not in step, with the code that it is about.
function noteProblem(err: unknown): void {
  problem = problemOf(err);
  problemWith = inUse();
}

function problemOf(err: unknown): { code: string; message: string } {
  const { code, message } = failure(err);
  return { code, message };
}

// shownCode returns the code that opens the list now, as it is shown to the person, or null. After "ended" it is
// the code that the person had not saved: nobody else has it, and the server can have the list again later.
export function shownCode(): string | null {
  try {
    const s = readCode();
    return s?.code ?? s?.unsaved ?? null;
  } catch {
    return null;
  }
}

// sentCode returns the new code that the server has not confirmed yet (changing), or null.
export function sentCode(): string | null {
  try {
    const s = readCode();
    return (s?.code !== undefined && s.next) || null;
  } catch {
    return null;
  }
}

// boardKept reports whether the code opens a board of this device as well as this device does. "soon": such
// a link of it waits, and nothing speaks against the next sync. "no": also as long as the person has not
// saved the code.
export function boardKept(roomId: string): "yes" | "soon" | "no" {
  try {
    const s = readCode();
    const room = getRoom(roomId);
    if (s?.code === undefined || !s.saved || room === null || room.host !== location.origin || s.only.includes(roomId)) return "no";
    if (compareForCode(s.list, room) === "shared") return "yes";
    const noted = linkInUse(s.todo.boards.find((b) => b.r === roomId));
    const waits = (noted !== null && roleRank(noted.role) >= roleRank(room.role)) || missing(s.list, [room], s).length > 0;
    return waits && problemNow() === null ? "soon" : "no";
  } catch {
    return "no";
  }
}

// isOnlyHere reports whether a board stays on this device while a code is in use. For a page with many
// boards codeState().onlyHere has them all at once.
export function isOnlyHere(roomId: string): boolean {
  try {
    return staysHere(roomId);
  } catch {
    return false;
  }
}

// watchMyBoards calls changed when something of codeState or the rooms of this device may have changed,
// in this tab or in another one. It returns the function that ends it.
export function watchMyBoards(changed: () => void): () => void {
  const listen = (ev: Event): void => {
    if (!(ev instanceof StorageEvent) || ev.key === null || ev.key === CODE_KEY || ev.key === ROOMS_KEY) changed();
  };
  watchers.add(changed);
  window.addEventListener("storage", listen);
  window.addEventListener(CHANGED, listen);
  return () => {
    watchers.delete(changed);
    window.removeEventListener("storage", listen);
    window.removeEventListener(CHANGED, listen);
  };
}

// ---- A code for this browser's boards ----------------------------------------------------------

// syncMyBoards brings this browser and the list in step now. A new code that has to wait is no failure:
// codeState has changing and the reason.
export function syncMyBoards(api = new ApiClient()): Promise<CodeResult> {
  return run(async () => {
    const use = useOf(readCode());
    if (use !== "pending") await sync(api);
    else {
      await syncFirst(api).catch((err: unknown) => {
        if (useOf(readCode()) === "off") givenUp = problemOf(err);
        throw err;
      });
    }
    return {};
  });
}

// createCode makes a code and the list of the boards of this browser. The code is stored before the
// request: when the answer gets lost or the tab closes, calling it again or the next visit goes on with
// the same code. With a code in use it does nothing. After "ended" the new list has just what is on this
// device, and nothing of the old one. What stayed on this device still does: when no other board is left,
// this is code_only_here, and joinDeviceBoards helps.
export function createCode(api = new ApiClient()): Promise<CodeResult> {
  return run(async () => {
    const fresh = await formatCode(newCode());
    givenUp = null;
    await withCode(() => inStorage(() => {
      const use = useOf(readCode());
      if (use !== "off" && use !== "ended") return;
      changeCode((s) => void Object.assign(s, { id: newId(8), next: fresh, saved: false, list: EMPTY, todo: EMPTY }));
    }));
    if (useOf(readCode()) !== "on") await syncFirst(api);
    return {};
  });
}

// syncFirst syncs for a first code that the server has not confirmed. When it is gone after that, another tab
// got the server's refusal, and only that one knows more.
async function syncFirst(api: ApiClient): Promise<void> {
  await sync(api);
  if (useOf(readCode()) === "off") throw new DeviceError("code_not_saved");
}

// markCodeSaved says that the person copied, downloaded or confirmed the code of the list with this id.
export function markCodeSaved(id: string): Promise<CodeResult> {
  return run(() => inStorage(() => {
    if (mustUse(id).code !== undefined) changeCode((s) => (s.saved = true));
    return {};
  }));
}

// prepareNewCode makes a code that can take the place of the one in use. Nothing is stored or sent.
export function prepareNewCode(): Promise<CodeResult<NewCode>> {
  return run(async () => {
    const fresh = await formatCode(newCode());
    const { id, code: old = "", next } = mustBeOn();
    if (next !== undefined) throw new DeviceError("code_pending");
    return { id, old, code: fresh };
  });
}

// useNewCode puts the list under a new code, which the person has saved. It fails while the server has not
// confirmed it (CodeState.changing); calling it again goes on, and so does every sync. When a sync has put it
// into use meanwhile, that is all. A code that the server refused can be sent again. It takes the place of old
// and of no other code. code_pending: another new code is not confirmed yet. code_changed: this browser uses
// another list or a third code by now.
export function useNewCode({ id, old, code }: NewCode, api = new ApiClient()): Promise<CodeResult> {
  return run(async () => {
    const works = (): boolean => mustUse(id).code === code;
    await withCode(() => inStorage(() => {
      mustBeOn();
      if (works()) return;
      const { code: present, next } = mustUse(id);
      if (present !== old) throw new DeviceError("code_changed");
      if (next !== undefined && next !== code) throw new DeviceError("code_pending");
      changeCode((s) => {
        s.next = code;
        delete s.refused;
      });
    }));
    if (works()) return {};
    const why = await sync(api).catch((err: unknown) => err);
    // The list can be under the new code although something after it failed.
    if (works()) return {};
    throw why ?? new DeviceError("code_pending");
  });
}

// mustBeOn returns the store of a code in use, and throws why there is none.
function mustBeOn(): CodeStore {
  const s = readCode();
  const use = useOf(s);
  if (s === null || use === "off") throw new DeviceError("code_off");
  if (use !== "on") throw new DeviceError(use === "ended" ? "code_ended" : "code_pending");
  return s;
}

// mustUse returns the store when its list is still the one with this id, the one that the person saw. It
// holds only as long as nothing waits after it, or inside withCode. A change after it belongs into one inStorage
// with it.
function mustUse(id: string): CodeStore {
  const s = readCode();
  if (s === null || useOf(s) === "off") throw new DeviceError("code_off");
  if (s.id !== id) throw new DeviceError("code_changed");
  return s;
}

// ---- A code from another browser ---------------------------------------------------------------

// lookUpCode opens the list of a code that the person typed or scanned, and changes nothing here. same: it
// is the code of this browser, which was synced.
export function lookUpCode(typed: string, api = new ApiClient()): Promise<CodeResult<{ same: true } | { same: false; found: FoundList }>> {
  return run(async () => {
    const code = await formatCode(await parseCode(typed));
    const s = readCode();
    if (code === s?.code || code === s?.next) {
      await sync(api);
      return { same: true as const };
    }
    const { list } = await openCode(api, code);
    const boards = list.boards.filter((b) => linkInUse(b) !== null).map((b) => b.n?.[1] ?? "");
    const apps = list.ai.filter((a) => a.off !== true).map((a) => a.n);
    return { same: false as const, found: { code, list, names: { boards, apps } } };
  });
}

// openCode reads the list of a code that this browser does not use.
function openCode(api: ApiClient, code: string): Promise<FoundOnServer> {
  return readList(api, code).catch((err: unknown) => {
    throw isGone(err) ? new DeviceError("code_unknown") : err;
  });
}

// useCode makes a found list the one of this browser. What this device has and the list does not stays on
// this device (codeState().onlyHere) until joinDeviceBoards. Another code is not used here any more; when
// changes are not in its list yet, this is code_unsent unless evenUnsent. ai_board_here: an AI app of the
// list opens a board that would stay here, so it would not be only here. The person closes it for the app
// first; when this browser has the app too, it can be done here. The list is read again for all this, because
// it can have changed while the page showed it; without an answer nothing changes. The code in use again is
// only a sync: another tab can have entered it since, and the boards that joined its list must not leave it.
// code_changed: another tab entered a third code, whose changes were not sent, or its first code came into use,
// which the person can have saved there.
export function useCode(found: FoundList, { evenUnsent }: { evenUnsent: boolean }, api = new ApiClient()): Promise<CodeResult<Left>> {
  return run(async () => {
    let left: Left = {};
    const { code } = found;
    const s = readCode();
    if (s?.code !== code) await beforeLeaving(evenUnsent, api);
    // An AI operation that runs can open a board for an app of this list: it ends first.
    await oneAtATime("kanished.ai", "ai_busy", () => withCode(async () => {
      const now = readCode();
      if (now?.code === code) return;
      if (now !== null && (now.id !== s?.id || (s.code === undefined && now.code !== undefined))) throw new DeviceError("code_changed");
      const { list } = await openCode(api, code);
      const works = await askLinks(api, ownRooms().filter((r) => compareForCode(list, r) === "ask").map(ownLink));
      const inList = (roomId: string): MyBoard | undefined => list.boards.find((b) => b.r === roomId);
      const staying = (): string[] => ownRooms().filter((r) => !isShared(list, r, works)).map((r) => r.roomId);
      const unlisted = (): string[] => staying().filter((r) => linkInUse(inList(r)) === null);
      const open = await openToApps(api, list.ai, unlisted());
      // One step: a board that was added meanwhile stays on this device too.
      await inStorage(() => {
        const notOnlyHere = unlisted().find((r) => open.rooms.has(r));
        if (notOnlyHere !== undefined) {
          // An app that this browser has too can have got a new secret since. Only with that one can the
          // person close the board for it here.
          void quietly(() => {
            const mine = new Set(activeApps().map((a) => a.c));
            const newer = open.read.filter((a) => mine.has(a.c));
            if (newer.length > 0) changeAiStore((s) => void (s.ai = joinAi(s.ai, newer).ai));
          });
          throw new DeviceError("ai_board_here", { roomId: notOnlyHere });
        }
        const listed = new Set(list.ai.map((a) => a.c));
        const only = [...staying(), ...activeApps().map((a) => a.c).filter((c) => !listed.has(c))];
        // A board that is here now was not removed: its link in the list gets a new time, so that a removal
        // which another device made before and has not sent yet gives way.
        const kept = ownRooms().filter((r) => isShared(list, r, works)).flatMap((room): MyBoard[] => {
          const link = linkInUse(inList(room.roomId));
          return link === null ? [] : [{ ...pendingOf(room), l: { [link.role]: [link.at, link.secret] } }];
        });
        mustBeSent(evenUnsent); // another tab can have changed something meanwhile
        left = leftOf(readCode());
        beforeForgetting();
        changeCode((x) => {
          for (const key of ["next", "nextAt", "ended", "refused", "sending", "unsaved"] as const) delete x[key];
          Object.assign(x, { id: newId(8), code, saved: true, list, todo: { ...EMPTY, boards: kept }, only });
        });
        void quietly(() => settle(code, list, EMPTY, [], [], works)); // else the sync does it, or says why it cannot
      });
    }));
    await sync(api).catch(() => undefined); // the code is in use; codeState().problem has the reason
    return left;
  });
}

function ownRooms(): DeviceRoom[] {
  return listRooms().filter((r) => r.host === location.origin);
}

function ownLink(room: DeviceRoom): { roomId: string; secret: string } {
  return { roomId: room.roomId, secret: b64u(parseLink(room.link).secret) };
}

// copyBoards takes the boards of a found list that are not on this device, and nothing else: no code, no
// AI apps. With a code in use they stay on this device. A board that is here with a link that may do less or was
// replaced gets the link of the list, like by a sync. Without a code in use nothing but this browser keeps the
// owner links, so the reminder to save them is on. count: how many boards were added or got a better link.
export function copyBoards({ list }: FoundList, api = new ApiClient()): Promise<CodeResult<{ count: number }>> {
  return run(() =>
    withCode(async () => {
      const none: CodeStore = { v: 1, id: "", saved: false, list: EMPTY, todo: EMPTY, only: [] };
      const better: DeviceRoom[] = [];
      for (const room of listRooms()) {
        const other = otherLink(list, room);
        if (other !== null && (await isBetter(api, room, other.link))) better.push(room);
      }
      return inStorage(() => {
        const s = readCode();
        const remind = (r: DeviceRoom): DeviceRoom => (r.role === "owner" && useOf(s) !== "on" ? { ...r, ownerKeyReminderOff: false } : r);
        let count = 0;
        for (const { roomId, link } of better) {
          const room = getRoom(roomId);
          const other = room?.link === link && otherLink(list, room);
          if (!other) continue; // another tab was faster
          if (!updateRoomNow(roomId, remind(takeLink(room, other.board, other.link)))) throw new DeviceError("code_storage");
          count++;
        }
        const here = new Set(listRooms().map((r) => r.roomId));
        const added = settleRooms(none, [], list, EMPTY, [], []).rooms.filter((r) => !here.has(r.roomId)).map(remind);
        if (s !== null) changeCode((x) => (x.only = [...new Set([...x.only, ...added.map((r) => r.roomId)])]));
        if (!changeRooms((rooms) => [...rooms, ...added])) {
          if (s !== null) void quietly(() => changeCode((x) => (x.only = s.only)));
          throw new DeviceError("code_storage");
        }
        return { count: count + added.length };
      });
    }),
  );
}

// joinDeviceBoards puts the boards and AI apps that stay on this device into the list, after the person said so.
// shown is the state that was on screen then: only what it names joins the list with its id. What stays here
// since, because another tab copied it or another device removed it, was in no question and still stays. When the
// list cannot be read now or has no place for all of them, nothing changes. What fails after that is no failure: they wait like any other change, and codeState().problem has
// the reason. An app that was disconnected stays here, also when its end had no place in the list. After
// "ended" there is no list to sync with: they go into the next one that createCode makes.
export function joinDeviceBoards({ id, onlyHere }: Pick<CodeState, "id" | "onlyHere">, api = new ApiClient()): Promise<CodeResult> {
  return run(async () => {
    const named = new Set([...onlyHere.boards, ...onlyHere.apps].map((x) => x.id));
    const isEnded = (): boolean => useOf(mustUse(id)) === "ended";
    if (!isEnded()) await sync(api);
    await withCode(async () => {
      const { list: copy } = mustUse(id);
      const staying = (): MyAi[] => activeApps().filter((a) => named.has(a.c) && staysHere(a.c));
      const alive = await aliveApps(api, isEnded() ? EMPTY : copy, staying());
      await inStorage(() => {
        const s = mustUse(id);
        const apps = staying().filter((a) => alive.has(a.c));
        const rooms = ownRooms().filter((r) => named.has(r.roomId) && s.only.includes(r.roomId));
        const joining = new Set([...rooms.map((r) => r.roomId), ...apps.map((a) => a.c)]);
        const others = <T extends { r: string }>(changes: T[]): T[] => changes.filter((x) => !joining.has(x.r));
        const todo = { ...s.todo, boards: [...others(s.todo.boards), ...rooms.map(pendingOf)], gone: others(s.todo.gone) };
        if (!isEnded()) {
          const { list } = applyTodo(s.list, todo, () => true, Date.now());
          const { ai, full } = joinAi(list.ai, apps);
          if (full) throw new DeviceError("ai_full");
          formatMyBoards({ ...list, ai }); // throws list_full
        }
        changeCode((x) => void Object.assign(x, { todo, only: s.only.filter((r) => !joining.has(r)) }));
      });
    });
    if (useOf(readCode()) === "on") await sync(api).catch(() => undefined);
    return {};
  });
}

// ---- Leaving -----------------------------------------------------------------------------------

// Left has the code that opened the list at the moment when this browser forgot it, for a person who had two of
// them. It is missing when a new code still waited, so that nobody knows, and when the list had ended.
export interface Left {
  used?: string;
}

const leftOf = (s: CodeStore | null): Left => (s?.code === undefined || s.next !== undefined ? {} : { used: s.code });

// stopCode stops using the code in this browser. The boards stay here, and so does the list on the server.
// When changes are not in the list yet, this is code_unsent unless evenUnsent. id is the list the page showed.
export function stopCode(id: string, { evenUnsent }: { evenUnsent: boolean }, api = new ApiClient()): Promise<CodeResult<Left>> {
  return run(async () => {
    let left: Left = {};
    mustUse(id);
    await beforeLeaving(evenUnsent, api);
    await withCode(() => inStorage(() => {
      left = leftOf(mustUse(id));
      mustBeSent(evenUnsent);
      beforeForgetting();
      forgetCode();
    }));
    problem = givenUp = null;
    return left;
  });
}

// beforeLeaving sends what waits for the list of the code in use. A first code that was never confirmed
// was never shown either, so nobody misses it.
async function beforeLeaving(evenUnsent: boolean, api: ApiClient): Promise<void> {
  if (useOf(readCode()) !== "on") return;
  await sync(api).catch(() => undefined);
  mustBeSent(evenUnsent);
}

// mustBeSent throws code_unsent when something is not in the list of the code in use, unless evenUnsent.
function mustBeSent(evenUnsent: boolean): void {
  const s = readCode();
  if (!evenUnsent && s !== null && useOf(s) === "on" && countUnsent(s) > 0) throw new DeviceError("code_unsent");
}

// beforeForgetting ends what goes with the list of the code in use, before this browser forgets the code: what
// a new code that still waits would do to the AI apps, and the quiet about owner keys that the list kept. Only
// inside inStorage.
function beforeForgetting(): void {
  const s = readCode();
  if (s?.code === undefined) return;
  if (s.next !== undefined) void quietly(dropNewSecrets);
  remindOfOwnerKeys(s);
}

// deleteList deletes the list with this id on the server for every device, and stops using the code here. It syncs
// first: a board that only the list has comes into this browser before the list goes. When that fails, nothing is
// deleted, except when the list has ended already. gone: the server had no list for the code, and nobody knows
// why: another device can have deleted it or given it a new code, and when the answer to the first of two requests
// got lost, that one can have deleted it.
export function deleteList(id: string, api = new ApiClient()): Promise<CodeResult<{ gone?: true }>> {
  return run(async () => {
    let isDeleted = false;
    if (useOf(mustUse(id)) === "on") {
      await sync(api).catch((err: unknown) => {
        if (codeOf(err) !== "code_ended") throw err;
      });
    }
    await withCode(async () => {
      const s = mustUse(id);
      if (useOf(s) === "pending") throw new DeviceError("code_pending"); // its request can still arrive
      for (const code of [s.code, s.next]) if (code !== undefined && !isDeleted) isDeleted = await deleteOnServer(api, code);
      await inStorage(() => {
        beforeForgetting();
        forgetCode();
      });
      problem = givenUp = null;
    });
    return isDeleted ? {} : { gone: true as const };
  });
}

// deleteOnServer deletes the list of a code. false: the server has none for it.
async function deleteOnServer(api: ApiClient, code: string): Promise<boolean> {
  const { client } = await keysOf(api, code);
  const attempt = (): Promise<boolean> =>
    client.deleteMyBoards().then(
      () => true,
      (err: unknown) => {
        if (isGone(err)) return false;
        throw err;
      },
    );
  return attempt().catch((err: unknown) => {
    if (refused(err)) throw err;
    return attempt().catch((again: unknown) => {
      noteProblem(again); // nobody knows whether one of the two was done, until a sync has worked
      throw new DeviceError(codeOf(again), { unsure: true });
    });
  });
}

// ---- Running -----------------------------------------------------------------------------------

// sync returns why a new code has to wait (Synced.waits), or undefined.
async function sync(api: ApiClient): Promise<unknown> {
  try {
    let { aiFull, waits } = await syncList(api);
    if (await finishForList(api)) ({ aiFull, waits } = await syncList(api));
    const why = waits ?? (aiFull ? new DeviceError("ai_full") : undefined);
    if (why === undefined) problem = null;
    else noteProblem(why);
    givenUp = null;
    return waits;
  } catch (err) {
    noteProblem(err);
    throw err;
  }
}

function result(err: unknown): CodeResult & { ok: false } {
  const { code, message, roomId, unsure } = failure(err);
  const retryAfter = err instanceof ApiError ? err.retryAfter : undefined;
  return {
    ok: false,
    code,
    message,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(roomId !== undefined ? { roomId } : {}),
    ...(unsure === true ? { unsure } : {}),
    ...(code === "code_unsent" ? { waiting: codeState().waiting } : {}),
  };
}

async function run<T extends object>(operation: () => Promise<T>): Promise<CodeResult<T>> {
  try {
    return { ok: true, ...(await operation()) };
  } catch (err) {
    return result(err);
  } finally {
    tell();
  }
}

function tell(): void {
  for (const changed of [...watchers]) changed();
}

const AFTER_CHANGE_MS = 1000;
const AFTER_SUCCESS_MS = 5 * 60_000;
const AFTER_FAILURE_MS = 60_000;
const MIN_PAUSE_MS = 10_000; // between two syncs when the page only comes back into view

// startMyBoards syncs when the page opens, a second after a change, when the page comes back into view or
// the connection comes back, and now and then while the page is in view. It never keeps the page waiting,
// and without a code it sends nothing. It returns the function that ends it.
export function startMyBoards(api = new ApiClient()): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let changed = false; // since the running sync began
  let ended = false;
  let last = -Infinity; // when a sync ended
  // The server wants no request for the list with this id before; by a clock that nobody can set.
  let quiet = { id: "", until: 0 };

  const pause = (): number => (codeState().id === quiet.id ? quiet.until - performance.now() : 0);
  const plan = (ms: number, evenHidden = false): void => {
    clearTimeout(timer);
    // A long pause in parts: the person can enter another code meanwhile.
    timer = setTimeout(() => void work(evenHidden), Math.min(Math.max(ms, pause()), AFTER_SUCCESS_MS));
  };
  const work = async (evenHidden: boolean): Promise<void> => {
    if (running || (document.hidden && !evenHidden)) return; // coming into view plans again
    if (pause() > 0) return plan(0, evenHidden);
    running = true;
    changed = false;
    const { state, id } = codeState();
    const done = state === "on" || state === "pending" ? await syncMyBoards(api) : { ok: true as const };
    running = false;
    last = Date.now();
    if (ended) return;
    if (!done.ok && done.retryAfter !== undefined) quiet = { id, until: performance.now() + done.retryAfter * 1000 };
    if (changed) plan(AFTER_CHANGE_MS, true);
    else plan(done.ok ? AFTER_SUCCESS_MS : AFTER_FAILURE_MS);
  };
  const onChange = (): void => {
    changed = true;
    if (!running) plan(AFTER_CHANGE_MS, true);
  };
  const onOnline = (): void => {
    changed = true; // a sync that is running may have failed without the connection
    if (!running) plan(0, true);
  };
  const onVisible = (): void => {
    // A change that waits for its sync comes sooner. abs: the clock can be set back.
    if (!document.hidden && !changed) plan(Math.max(0, MIN_PAUSE_MS - Math.abs(Date.now() - last)));
  };

  window.addEventListener(CHANGED, onChange);
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisible);
  plan(0);
  return () => {
    ended = true;
    clearTimeout(timer);
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
