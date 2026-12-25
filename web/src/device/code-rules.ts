// The rules by which a browser keeps its rooms in step with the person's list (PROTOCOL.md §9.5): what a
// change on this device means for the list, and what a changed list means for this device. Pure functions
// without storage and network; merge.ts merges two lists. In doubt a board stays: a board too many can be
// removed again, one that is lost cannot be opened any more.
import { b64u, fromB64u } from "../crypto/b64u";
import { formatLink, parseLink } from "../crypto/link";
import { MAX_AI } from "../crypto/my-boards";
import type { BoardLinks, GoneBoard, MyAi, MyBoard, MyBoards } from "../crypto/my-boards";
import { newId } from "../crypto/secrets";
import { MAX_MEMBER_NAME, MAX_ROOM_NAME } from "../model/types";
import { cut } from "../model/validate";
import type { CodeStore } from "./code";
import { latest, mergeMyBoards } from "./merge";
import type { DeviceRole, DeviceRoom } from "./rooms";

export const EMPTY: Readonly<MyBoards> = Object.freeze({
  v: 1,
  boards: Object.freeze([]) as unknown as MyBoard[],
  gone: Object.freeze([]) as unknown as GoneBoard[],
  ai: Object.freeze([]) as unknown as MyAi[],
});
export const ROLES: readonly DeviceRole[] = ["owner", "edit", "view"]; // the highest first

// Works says whether a link opened its board when the server was asked; undefined: nobody knows.
export type Works = (roomId: string, secret: string) => boolean | undefined;

export type LinkInUse = { role: DeviceRole; at: number; secret: string };

// linkInUse returns the link that a browser opens a board of the list with: the one of the highest role
// that is not empty. null: the board counts as removed.
export function linkInUse(board?: MyBoard): LinkInUse | null {
  for (const role of ROLES) {
    const link = board?.l[role];
    if (link !== undefined && link[1] !== "") return { role, at: link[0], secret: link[1] };
  }
  return null;
}

function boardOf(list: MyBoards, r: string): MyBoard | undefined {
  return list.boards.find((b) => b.r === r);
}

function goneOf(list: MyBoards, r: string): GoneBoard | undefined {
  return list.gone.find((g) => g.r === r);
}

// isRemoved reports whether a list says that a board was removed, and has no link for it.
function isRemoved(list: MyBoards, r: string): boolean {
  return goneOf(list, r) !== undefined && linkInUse(boardOf(list, r)) === null;
}

// knownAt returns the largest time that a list has for a room, or 0.
export function knownAt(list: MyBoards, r: string): number {
  const board = boardOf(list, r);
  return Math.max(0, goneOf(list, r)?.at ?? 0, board === undefined ? 0 : latest(board));
}

// stamp returns the time of a new value: later than everything the list has for the room.
export function stamp(list: MyBoards, r: string, now: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(now, 1 + knownAt(list, r)));
}

// linkValues returns the room key and the secret of a room of this device as the list has them.
function linkValues(room: DeviceRoom): { k: string; secret: string } {
  const { key, secret } = parseLink(room.link);
  return { k: b64u(key), secret: b64u(secret) };
}

// pendingOf returns a room as a change that this browser never saw in a list (CodeStore.todo): its link,
// its name, and the member when the person joined.
export function pendingOf(room: DeviceRoom): MyBoard {
  const { k, secret } = linkValues(room);
  const memberName = cut(room.memberName, MAX_MEMBER_NAME);
  const name = cut(room.name, MAX_ROOM_NAME);
  return {
    r: room.roomId,
    k,
    l: { [room.role]: [0, secret] },
    ...(room.joined && memberName !== "" ? { m: [0, room.memberId, memberName] } : {}),
    ...(name !== "" ? { n: [0, name] } : {}), // "": this device does not know the name yet
  };
}

// noteInto returns the store with a change of one room of this device noted, or the store itself when
// there is nothing to note. before is null for a new room, after for a removed one. byLink: the person
// opened the room by a link.
export function noteInto(s: CodeStore, before: DeviceRoom | null, after: DeviceRoom | null, byLink: boolean): CodeStore {
  const room = after ?? before;
  if (room === null) return s;
  const { roomId } = room;
  let { only } = s;
  if (only.includes(roomId)) {
    if (before !== null) return s; // also a removal: it writes no "gone", and the board does not come back
    only = only.filter((id) => id !== roomId);
  }
  const boards = s.todo.boards.filter((b) => b.r !== roomId);
  const gone = s.todo.gone.filter((g) => g.r !== roomId);
  if (after === null) {
    return { ...s, only, todo: { ...s.todo, boards, gone: [...gone, { r: roomId, at: knownAt(s.list, roomId) }] } };
  }
  const listed = boardOf(s.list, roomId);
  const noted = boardOf(s.todo, roomId);
  const now = pendingOf(after);
  const then = before === null ? null : pendingOf(before);
  const isLink = byLink || before === null || before.link !== after.link;
  // A link brings the name and the member too, for a list that has none: when another device removed the
  // board, they went with it. In a list that has them they change nothing (time 0).
  const next: MyBoard = { ...(isLink ? now : {}), ...noted, r: roomId, k: now.k, l: { ...noted?.l } };
  if (then !== null && before !== null && ROLES.indexOf(after.role) > ROLES.indexOf(before.role) && before.role !== "owner") {
    // The link of the higher role was refused.
    const old = then.l[before.role]?.[1];
    if (next.l[before.role]?.[1] === old) delete next.l[before.role];
    const inList = listed?.l[before.role];
    if (inList !== undefined && inList[1] === old) next.l[before.role] = [inList[0], ""];
  }
  if (isLink) {
    const own = now.l[after.role]?.[1] ?? "";
    const inList = listed?.l[after.role];
    // The person opened the room, but perhaps by a lower link: when the list has another one than this
    // room, nobody knows here which one works, so nothing is known about the time either.
    const known = before?.link !== after.link || inList?.[1] === own;
    next.l[after.role] = [known ? (inList?.[0] ?? 0) : 0, own];
  }
  if (now.m !== undefined && (now.m[1] !== then?.m?.[1] || now.m[2] !== then.m[2])) {
    next.m = [listed?.m?.[0] ?? 0, now.m[1], now.m[2]];
  }
  if (now.n !== undefined && now.n[1] !== then?.n?.[1]) next.n = [listed?.n?.[0] ?? 0, now.n[1]];
  if (latest(next) < 0) return s;
  return { ...s, only, todo: { ...s.todo, boards: [...boards, next], gone } };
}

// missing returns rooms of this device that the list should have and does not, because a change was never
// noted: they are in no entry and were not removed, or this device has a link of a higher role.
export function missing(list: MyBoards, rooms: readonly DeviceRoom[], s: CodeStore): MyBoard[] {
  const known = new Set([...s.only, ...s.todo.boards.map((b) => b.r), ...s.todo.gone.map((g) => g.r)]);
  return rooms
    .filter((room) => {
      if (room.host !== location.origin || known.has(room.roomId)) return false;
      const board = boardOf(list, room.roomId);
      const inUse = linkInUse(board);
      if (inUse === null && goneOf(list, room.roomId) !== undefined) return false;
      if (board === undefined) return true;
      if (board.k !== linkValues(room).k || board.l[room.role] !== undefined) return false;
      return inUse === null || ROLES.indexOf(room.role) < ROLES.indexOf(inUse.role);
    })
    .map(pendingOf);
}

// inDoubt reports whether the list has another link of a role that is newer than what this device knew
// when its own link was noted: only the server can say which one works.
function inDoubt(now: BoardLinks[DeviceRole], [at, secret]: [number, string]): boolean {
  return secret !== "" && now !== undefined && now[1] !== secret && now[0] > at;
}

// doubts returns the links that applyTodo has to know of whether they work.
export function doubts(list: MyBoards, todo: MyBoards): { roomId: string; secret: string }[] {
  return todo.boards.flatMap((change) => {
    const board = boardOf(list, change.r);
    if (board?.k !== change.k) return [];
    return ROLES.flatMap((role) => {
      const link = change.l[role];
      return link !== undefined && inDoubt(board.l[role], link) ? [{ roomId: change.r, secret: link[1] }] : [];
    });
  });
}

// applyTodo makes the changes of todo (CodeStore) in a list. A change gives way to a newer one that this
// device did not know. left are the rooms whose change has to wait, because nobody knows whether their
// link works.
export function applyTodo(list: MyBoards, todo: MyBoards, works: Works, now: number): { list: MyBoards; left: string[] } {
  const boards = new Map(list.boards.map((b) => [b.r, b]));
  const gone = new Map(list.gone.map((g) => [g.r, g]));
  const left: string[] = [];
  for (const { r, at } of todo.gone) {
    const links = Object.values(boards.get(r)?.l ?? {}).filter(([, secret]) => secret !== "");
    if (links.length === 0 || links.some((link) => link[0] > at)) continue;
    gone.set(r, { ...gone.get(r), r, at: stamp(list, r, now) });
  }
  for (const change of todo.boards) {
    const { r, k } = change;
    const board = boards.get(r) ?? { r, k, l: {} };
    if (board.k !== k) continue; // a room key never changes: this entry is not the board of this device
    const at = stamp(list, r, now);
    const l = { ...board.l };
    let waits = false;
    for (const role of ROLES) {
      const link = change.l[role];
      const current = l[role];
      if (link === undefined) continue;
      if (link[1] === "") {
        if (current !== undefined && current[1] !== "" && current[0] <= link[0]) l[role] = [at, ""];
        continue;
      }
      const wins = inDoubt(current, link) ? works(r, link[1]) : true;
      if (wins === undefined) waits = true;
      // The same link gets a new time too: the person opened the board, and a removal on another device
      // that did not know that gives way.
      if (wins === true) l[role] = [at, link[1]];
    }
    if (waits) {
      left.push(r);
      continue;
    }
    const next: MyBoard = { ...board, l };
    if (linkInUse(next) === null) continue; // a new name never brings back a board that was removed
    const { m, n } = change;
    if (m !== undefined && (board.m === undefined || (board.m[1] === m[1] && board.m[2] !== m[2] && board.m[0] <= m[0]))) {
      next.m = [at, m[1], m[2]];
    }
    if (n !== undefined && (board.n === undefined || (board.n[1] !== n[1] && board.n[0] <= n[0]))) next.n = [at, n[1]];
    boards.set(r, next);
  }
  const changed = { ...list, boards: [...boards.values()], gone: [...gone.values()] };
  return { list: mergeMyBoards(changed, changed), left };
}

// joinAi merges the AI apps of from into those of into (PROTOCOL.md §9.4 rule 5). A connected app that is
// new to into joins only while there are fewer than 20, the oldest first; full says that one did not. A
// disconnected one that is new is left out.
export function joinAi(into: readonly MyAi[], from: readonly MyAi[]): { ai: MyAi[]; full: boolean } {
  const merge = (a: readonly MyAi[], b: readonly MyAi[]): MyAi[] =>
    mergeMyBoards({ ...EMPTY, ai: [...a] }, { ...EMPTY, ai: [...b] }).ai;
  const known = new Set(into.map((a) => a.c));
  const ai = merge(into, from.filter((a) => known.has(a.c)));
  const news = from.filter((a) => !known.has(a.c) && a.off !== true).sort((a, b) => a.at - b.at || (a.c < b.c ? -1 : 1));
  const free = Math.max(0, MAX_AI - ai.filter((a) => a.off !== true).length);
  return { ai: merge(ai, news.slice(0, free)), full: news.length > free };
}

// joinCopy merges the copy of this browser (CodeStore.list) with the list of the server. A disconnected app
// leaves a list only when that has 20 entries, and a connected one never does (fitMyBoards). So an app that
// such a list does not have was disconnected: it is in ended, and not in the result. alive are those that the
// server knows all the same, because its list is an older one: they are in neither, and join it like a new
// app. With fewer entries the server was set back, and its list gets the apps again, as far as there is place.
export function joinCopy(copy: MyBoards, server: MyBoards, alive: ReadonlySet<string> = new Set()): { list: MyBoards; ended: MyAi[] } {
  const known = new Set(server.ai.map((a) => a.c));
  const news = copy.ai.filter((a) => !known.has(a.c));
  const isFull = server.ai.length >= MAX_AI;
  const fits = new Set(isFull ? [] : joinAi(server.ai, news).ai.map((a) => a.c));
  const ai = copy.ai.filter((a) => known.has(a.c) || (!isFull && (a.off === true || fits.has(a.c))));
  const ended = isFull ? news.filter((a) => !alive.has(a.c)).map((a) => ({ ...a, off: true as const })) : [];
  return { list: mergeMyBoards({ ...copy, ai }, server), ended };
}

// settleRooms makes the rooms of this device follow the list after a sync. sent are the changes that are
// in the list now, except those of the rooms in left. apps are the connected AI apps of this browser,
// null when they cannot be read. works answers for ownDoubts. s.list is the copy from before the sync. A room
// of another server, one that stays on this device and one with a change that is not sent yet are not touched.
// A room stays on this device only until the list opens it as well: then another device added it, and it is a
// board of the list like any other. A change without a link brings no board back, so it gives way to a removal.
export function settleRooms(
  s: CodeStore,
  rooms: readonly DeviceRoom[],
  list: MyBoards,
  sent: MyBoards,
  left: readonly string[],
  apps: readonly string[] | null,
  works: Works = () => undefined,
): { store: CodeStore; rooms: DeviceRoom[] } {
  // A change that was made again while the list was on its way is another one, and stays.
  const waits = <T extends { r: string }>(entry: T, done: readonly T[]): boolean =>
    left.includes(entry.r) || !done.some((d) => JSON.stringify(d) === JSON.stringify(entry));
  const done = (r: string): MyBoard | undefined => (left.includes(r) ? undefined : landed(boardOf(sent, r), list, 1));
  const todo: MyBoards = {
    ...s.todo,
    boards: s.todo.boards
      .filter((b) => waits(b, sent.boards) && !(linkInUse(b) === null && isRemoved(list, b.r)))
      .map((b) => afterSent(b, done(b.r))),
    gone: s.todo.gone.filter((g) => waits(g, sent.gone)).map((g) => goneAfterSent(g, done(g.r), list)),
  };
  const isListed = (r: string): boolean =>
    rooms.some((room) => room.roomId === r && room.host === location.origin && isShared(list, room, works));
  // One whose removal still waits was copied from another list since: this list opens it only until then.
  const only = s.only.filter((r) => goneOf(todo, r) !== undefined || !isListed(r));
  const untouched = new Set([...only, ...[...todo.boards, ...todo.gone].map((x) => x.r)]);

  const kept = rooms.flatMap((room): DeviceRoom[] => {
    const { roomId } = room;
    if (room.host !== location.origin || untouched.has(roomId)) return [only.includes(roomId) ? room : withWorking(room, list, works)];
    const board = boardOf(list, roomId);
    if (linkInUse(board) !== null) return [board?.k === linkValues(room).k ? follow(withWorking(room, list, works), board) : room];
    if (goneOf(list, roomId) === undefined) return [room];
    // It was removed on another device. When the list never had a link as good as this one, the board
    // could not be opened any more: then it stays on this device.
    if (isShared(s.list, room, works)) return [];
    only.push(roomId);
    return [room];
  });

  const here = new Set(rooms.map((room) => room.roomId));
  const added = list.boards.filter((b) => !here.has(b.r) && !untouched.has(b.r)).flatMap(roomOf);

  // An id that the list has as well stays: what the person removed here does not come back.
  const inList = [...list.boards.filter((b) => linkInUse(b) !== null).map((b) => b.r), ...list.ai.filter((a) => a.off !== true).map((a) => a.c)];
  const needed = new Set([...kept.map((room) => room.roomId), ...(apps ?? []), ...inList]);
  return {
    store: { ...s, list, todo, only: apps === null ? only : only.filter((id) => needed.has(id)) },
    rooms: [...kept, ...added],
  };
}

// landed returns the values of a sent change that a list has, as they are there. from is 0 when their times
// have to be the same, else 1: a change in todo has no time of its own.
function landed(sent: MyBoard | undefined, list: MyBoards, from: 0 | 1): MyBoard | undefined {
  const inList = sent === undefined ? undefined : boardOf(list, sent.r);
  if (sent === undefined || inList === undefined) return undefined;
  const same = <T extends readonly unknown[]>(a?: T, b?: T): T | undefined =>
    JSON.stringify(a?.slice(from)) === JSON.stringify(b?.slice(from)) ? b : undefined;
  const { r, k } = sent;
  const l: BoardLinks = {};
  for (const role of ROLES) {
    const link = same(sent.l[role], inList.l[role]);
    if (link !== undefined) l[role] = link;
  }
  const [m, n] = [same(sent.m, inList.m), same(sent.n, inList.n)];
  return { r, k, l, ...(m && { m }), ...(n && { n }) };
}

// sendingOf returns what of sent is in a list that goes to the server now (CodeStore.sending).
export function sendingOf(sent: MyBoards, left: readonly string[], list: MyBoards): MyBoards {
  const boards = sent.boards.filter((b) => !left.includes(b.r)).flatMap((b) => landed(b, list, 1) ?? []);
  return { ...EMPTY, boards: boards.filter((b) => latest(b) >= 0) };
}

// afterLost is for a write whose answer got lost: where the list of the server has just what was sent, this
// browser knows its time from now on, and so do the changes that were made since, as when the answer arrives.
export function afterLost({ list: copy, todo }: CodeStore, sending: MyBoards, list: MyBoards): Pick<CodeStore, "list" | "todo"> {
  const arrived = sending.boards.flatMap((b) => landed(b, list, 0) ?? []).filter((b) => latest(b) >= 0);
  const done = (r: string): MyBoard | undefined => arrived.find((b) => b.r === r);
  return {
    list: mergeMyBoards(copy, { ...EMPTY, boards: arrived }),
    todo: { ...todo, boards: todo.boards.map((b) => afterSent(b, done(b.r))), gone: todo.gone.map((g) => goneAfterSent(g, done(g.r), list)) },
  };
}

// afterSent returns a change that was made again while an earlier one was on its way; done is what the list
// has of that one. The person made the change after it, so its time is known now. Without this the newer
// change would give way to the older one of the same device.
function afterSent(change: MyBoard, done: MyBoard | undefined): MyBoard {
  if (done === undefined) return change;
  const next = { ...change, l: { ...change.l } };
  for (const role of ROLES) {
    const [now, link] = [done.l[role], change.l[role]];
    if (now && link) next.l[role] = [Math.max(link[0], now[0]), link[1]];
  }
  if (change.m && done.m) next.m = [Math.max(change.m[0], done.m[0]), change.m[1], change.m[2]];
  if (change.n && done.n) next.n = [Math.max(change.n[0], done.n[0]), change.n[1]];
  return next;
}

// goneAfterSent is afterSent for a removal: it knows the links that this device sent, but still gives way
// to a link of another device that it did not know.
function goneAfterSent(gone: GoneBoard, done: MyBoard | undefined, list: MyBoards): GoneBoard {
  const links = boardOf(list, gone.r)?.l ?? {};
  const unknown = ROLES.some((role) => {
    const link = links[role];
    return link !== undefined && link[1] !== "" && link[0] > gone.at && link !== done?.l[role];
  });
  return done === undefined || unknown ? gone : { ...gone, at: Math.max(gone.at, knownAt(list, gone.r)) };
}

// withWorking gives a room whose own link is refused the link of the list, when that may do no more. Else the
// dead link would go into the list as the one of a higher role (missing).
function withWorking(room: DeviceRoom, list: MyBoards, works: Works): DeviceRoom {
  const link = linkInUse(boardOf(list, room.roomId));
  if (link === null || compareForCode(list, room) !== "ask" || works(room.roomId, linkValues(room).secret) !== false) return room;
  return { ...room, role: link.role, link: formatLink({ ...parseLink(room.link), secret: fromB64u(link.secret) }) };
}

// follow gives a room the name of the list, and the member too when nobody joined on this device yet.
function follow(room: DeviceRoom, { m, n }: MyBoard): DeviceRoom {
  const name = n === undefined || n[1] === "" ? room.name : n[1];
  if (room.joined || m === undefined) return { ...room, name };
  // Nobody joins with a view link; the member is kept for a better link.
  return room.role === "view"
    ? { ...room, name, memberId: m[1] }
    : { ...room, name, memberId: m[1], memberName: m[2], joined: true };
}

// otherLink returns the board and its link in use that a list has for a room of this device, when that is another
// link than the room has. An owner link cannot be reset, so no other one is better.
export function otherLink(list: MyBoards, room: DeviceRoom): { board: MyBoard; link: LinkInUse } | null {
  const board = boardOf(list, room.roomId);
  const link = linkInUse(board);
  const { k, secret } = linkValues(room);
  if (board?.k !== k || link === null || link.secret === secret || room.role === "owner" || room.host !== location.origin) return null;
  return { board, link };
}

// takeLink gives a room a link of the list. The person can have joined on another device by just that link, so the
// name and the member come with it: nobody is asked for a name twice (P3-REVIEW).
export function takeLink(room: DeviceRoom, board: MyBoard, { role, secret }: LinkInUse): DeviceRoom {
  return follow({ ...room, role, link: formatLink({ ...parseLink(room.link), secret: fromB64u(secret) }) }, board);
}

// roomOf makes a board of the list a room of this device. One without a link opens nothing.
function roomOf(board: MyBoard): DeviceRoom[] {
  const link = linkInUse(board);
  if (link === null) return [];
  const host = location.origin;
  const room: DeviceRoom = {
    roomId: board.r,
    host,
    link: formatLink({ host, roomId: board.r, key: fromB64u(board.k), secret: fromB64u(link.secret) }),
    role: link.role,
    name: "",
    memberId: newId(8),
    memberName: "",
    joined: false,
    ownerKeySaved: false,
    ownerKeyReminderOff: true,
    addedAt: link.at,
    lastOpenedAt: 0,
  };
  return [follow(room, board)];
}

// compareForCode says how a room of this device and a list belong together. "shared": the list opens the
// board at least as well. "only": this device has a board that the list does not have, or its owner link.
// "ask": the list has another link that may do no more than the one of this device, and the server knows
// whether that one still works. An owner link always does.
export function compareForCode(list: MyBoards, room: DeviceRoom): "shared" | "only" | "ask" {
  const board = boardOf(list, room.roomId);
  const inUse = linkInUse(board);
  const { k, secret } = linkValues(room);
  if (board === undefined || inUse === null || board.k !== k) return "only";
  const same = board.l[room.role];
  if (same?.[1] === secret || ROLES.indexOf(inUse.role) < ROLES.indexOf(room.role)) return "shared";
  return same === undefined && room.role === "owner" ? "only" : "ask";
}

// isShared reports whether a list opens a room at least as well as this device does, also because the link
// of this device does not work any more.
export function isShared(list: MyBoards, room: DeviceRoom, works: Works): boolean {
  const how = compareForCode(list, room);
  return how === "shared" || (how === "ask" && works(room.roomId, linkValues(room).secret) === false);
}

// ownDoubts returns the links of this device that a sync has to know of whether they work: of a room that
// stays here, of one that was removed on another device, and of one that missing would send as the link of a
// higher role, when the list opens or opened it with another link that may do no more (inList). The last can
// be a dead one, when the rooms could not be saved while the code was entered.
export function ownDoubts(s: CodeStore, rooms: readonly DeviceRoom[], list: MyBoards): { roomId: string; secret: string; inList: string }[] {
  return rooms.flatMap((room) => {
    const { roomId, role } = room;
    const isNew = [list, s.todo].every((l) => boardOf(l, roomId)?.l[role] === undefined);
    const from = s.only.includes(roomId) ? list : isRemoved(list, roomId) ? s.list : isNew ? list : null;
    if (from === null || room.host !== location.origin || compareForCode(from, room) !== "ask") return [];
    return [{ roomId, secret: linkValues(room).secret, inList: linkInUse(boardOf(from, roomId))?.secret ?? "" }];
  });
}
