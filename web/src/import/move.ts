// The move of a board to a fresh room: a new key and new links, a copy of the board, and only then is the old
// room burned. The old room's delete is sent in one place (#burn), after the new room holds the whole board
// and this browser has its owner link. The new room's delete is sent in one place (#drop), while the old room is
// there and only for a room that holds nothing but this copy. No error and no progress names a key, a link or a
// text of the board.
import type { ApiClient } from "../api/client";
import { ApiError, isUnclear } from "../api/client";
import { createErrorText, errorCode, messageFor } from "../api/messages";
import { importKey } from "../crypto/aead";
import { newId } from "../crypto/secrets";
import { getRoom, removeRoom, updateRoom } from "../device/rooms";
import { boardToJson } from "../export/json";
import { blobSize, encryptPayload } from "../model/codec";
import { FORMAT_VERSION } from "../model/format";
import { parseJson } from "../model/json";
import { getOwn } from "../model/records";
import { applyToDraft, DEFAULT_LIMITS, draftOf } from "../model/reducer";
import { serializeState } from "../model/snapshot";
import type { BoardState, Payload } from "../model/types";
import { MAX_ROOM_NAME, T_ROOM_CREATED, T_ROOM_RENAMED } from "../model/types";
import { cut } from "../model/validate";
import { RoomCreator } from "../room/create";
import type { CreatedRoom } from "../room/create";
import { MAX_EVENT_BLOB, SETUP_EVENTS } from "../room/session";
import type { RoomSession } from "../room/session";
import { countWords } from "../ui/text";
import { dryRun, planImport } from "./plan";

export type MoveStep = "plan" | "create" | "timer" | "copy" | "save" | "burn" | "done";

// MoveError says in plain words at which step the move stopped. The old room is as it was. changed: the copy is
// not the board as it is now, or not whole; run then copies it once more. lost: the old room is gone, and only this
// page has the whole board; run then finishes the copy, or makes another one of what the page has.
export class MoveError extends Error {
  readonly step: MoveStep;
  readonly changed: boolean;
  readonly lost: boolean;

  constructor(message: string, step: MoveStep, changed = false, lost = false) {
    super(message);
    this.step = step;
    this.changed = changed;
    this.lost = lost;
  }
}

export type MoveProgress = { step: MoveStep; sent: number; total: number };

// MoveApi is what the move asks of a room, with its owner secret.
export type MoveApi = Pick<ApiClient, "getRoom" | "getEvents" | "postEventsBatch" | "deleteRoom">;

export type MoveDeps = {
  api: (secret: Uint8Array) => MoveApi;
  create: (creator: RoomCreator) => Promise<CreatedRoom>; // createRoom of views/create-password.ts
  onProgress: (p: MoveProgress) => void;
};

const MAX_BATCH = 500; // events of one request (PROTOCOL.md §6.1)
const MAX_BATCH_BYTES = 3.5 * 1024 * 1024; // the server takes 4 MiB
const EVENT_BYTES = 100; // what the server keeps for an event beside its blob, and more than its JSON has
const RETRIES = 3;
const UNFINISHED = " (copy not finished)"; // on the name of the new room until it holds the whole board

// Moving is what a move has so far. Every step that is done stays done.
type Moving = {
  seq: number; // the last event of the old board that is in the copy
  events: { id: string; payload: Payload; size: number }[];
  creator: RoomCreator;
  created?: CreatedRoom;
  board?: BoardState; // the new board, as the stored events make it
  sent: number;
  copied?: boolean;
  changed?: boolean; // see MoveError
  burning?: boolean; // the old room can be burned: from then on nothing deletes the new room
  done?: boolean;
};

// isGone says whether the answer to a delete means that the room is burned.
const isGone = (err: unknown): boolean => ["room_not_found", "files_remain"].includes(errorCode(err));

// endOf is the last seq of the room on the server, 0 when the room is gone.
const endOf = (api: MoveApi, roomId: string, after: number): Promise<number> =>
  api.getEvents(roomId, after, 1).then(({ lastSeq }) => lastSeq, (err: unknown) => {
    if (isGone(err)) return 0;
    throw err;
  });

export class RoomMove {
  readonly #old: RoomSession;
  readonly #deps: MoveDeps;
  #moving: Moving | null = null;
  #running: Promise<CreatedRoom> | null = null;
  #cancelling: Promise<void> | null = null;
  #step: MoveStep = "plan";
  #untold = ""; // what a text that is only on the page of the old board now has to do with, until a try has said it
  #endWait: () => void = () => undefined;
  #oldGone = false; // the old room is burned, by this move or by somebody else
  // burnedElsewhere: the move is done, but somebody else had burned the old room, maybe with a move on another
  // page. The team can then have a second new room.
  burnedElsewhere = false;
  // filesRemain: the server could not delete the files of the old room yet, so it can come back. It stays in the
  // rooms of this device then: its owner link is the only way to burn it again.
  filesRemain = false;
  // timeLost: the time of the old room changed at the very end, and the new room did not take it.
  timeLost = false;

  constructor(oldSession: RoomSession, deps: MoveDeps) {
    this.#old = oldSession;
    this.#deps = deps;
    oldSession.subscribe((e) => {
      if (e.kind === "rejected") this.#untold = `A change of yours was not saved, so the old room was not burned. ${e.message}`;
      if (e.kind === "replaced") this.#untold = "Your change replaced a text that you had not seen, so the old room was not burned. To keep that text, cancel and copy it: it is above the columns.";
    });
  }

  // created is the new room, as soon as it exists: its links, for a move that ends before the burn.
  get created(): CreatedRoom | undefined {
    return this.#moving?.created;
  }

  // run takes the steps that are left and resolves with the new room, whose session holds the board and is
  // not started yet. After a MoveError it can be called again. It waits for a cancel that is still on its way.
  run(): Promise<CreatedRoom> {
    return (this.#running ??= this.#run().finally(() => {
      this.#running = null;
    }));
  }

  // cancel ends a run that is on its way, which then rejects, deletes the new room, if there is one, and takes it
  // off this device. It never touches the old room. It rejects when the old room can be burned already: the new
  // one, which can be the only one, was kept then.
  cancel(): Promise<void> {
    this.#cancelling ??= (async () => {
      await this.#running?.catch(() => undefined);
      await this.#drop();
    })().finally(() => {
      this.#cancelling = null;
    });
    this.#endWait();
    return this.#cancelling;
  }

  async #run(): Promise<CreatedRoom> {
    await this.#cancelling?.catch(() => undefined);
    if (this.#moving?.done) return this.#moving.created!;
    // While there is no new room, the board is read again: the last try can be hours ago.
    if (this.#moving?.changed || !this.#moving?.creator.room) await this.#drop(true);
    const m = (this.#moving ??= await this.#take("plan", () => this.#plan()));
    const created = (m.created ??= await this.#take("create", () => this.#deps.create(m.creator)));
    const api = this.#deps.api(created.ownerLink.secret);
    if (!m.copied) {
      await this.#take("timer", () => this.#keepTime(created));
      await this.#take("copy", () => this.#copy(m, created, api));
    }
    m.copied = true;
    // These two every time: the record can have left this browser since the last try.
    await this.#take("save", () => this.#save(m, created));
    await this.#take("burn", () => this.#burn(m, created, api));
    m.done = true;
    this.#tell("done");
    return created;
  }

  // take runs one step. Every failure becomes a MoveError with its plain words.
  async #take<T>(step: MoveStep, work: () => Promise<T>): Promise<T> {
    this.#tell(step);
    try {
      this.#check();
      return await work();
    } catch (err) {
      if (err instanceof MoveError) throw err;
      if (!isGone(err)) throw this.#error(createErrorText(err));
      if (this.#moving) throw this.#incomplete(this.#moving);
      this.#noteGone(true);
      throw this.#lost();
    }
  }

  // check ends the run when the person has cancelled it.
  #check(): void {
    if (this.#cancelling) throw this.#error("The move was cancelled.");
  }

  #tell(step: MoveStep): void {
    this.#step = step;
    const { sent = 0, events = [] } = this.#moving ?? {};
    this.#deps.onProgress({ step, sent, total: events.length });
  }

  // isReady: the new room holds the whole board.
  get #isReady(): boolean {
    return !!this.#moving?.copied && !this.#moving.changed;
  }

  // Once the old room is gone, every failure before the copy is whole is one that can lose the board.
  #error(message: string, changed?: boolean): MoveError {
    return new MoveError(message, this.#step, changed, this.#oldGone && !this.#isReady);
  }

  // incomplete is the error for a new room that is not what was copied into it. The next try makes another one.
  #incomplete(m: Moving): MoveError {
    m.changed = true;
    return this.#oldGone ? this.#lost() : this.#error("The new room lacks a part of this board. The old room was not burned.", true);
  }

  #lost(): MoveError {
    return this.#error("The old room is gone, and the new one does not have the whole board. Finish the copy, or you lose it. An older copy can stay in Rooms on this device.");
  }

  // noteGone remembers that the old room is gone. A change that only this page has now makes the copy useless.
  #noteGone(elsewhere: boolean): void {
    this.#oldGone = true;
    this.burnedElsewhere = elsewhere;
    const m = this.#moving;
    if (m && (this.#old.lastSeq > m.seq || this.#old.pendingCount > 0)) m.changed = true;
  }

  // keepTime gives the new room the time of the old one. No event tells of a change of it. When the old room does
  // not answer, the last time that this page heard of counts.
  async #keepTime({ session }: CreatedRoom): Promise<void> {
    await this.#old.refreshInfo();
    const { inactivityDays } = this.#old.info;
    if (session.info.inactivityDays !== inactivityDays) await session.keepFor(inactivityDays);
  }

  // tellText stops the move for a text that would go with the page of the old board: of a change of this page that
  // was refused, or of somebody else, which a change of this page replaced.
  #tellText(): void {
    const why = this.#untold;
    this.#untold = "";
    if (!why) return;
    if (this.#moving) this.#moving.changed = true;
    throw this.#error(why, true);
  }

  // keepTrying sends a batch again while the connection or the server fails. Its events have the same ids, so
  // the server stores each one once.
  async #keepTrying<T>(send: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      this.#check();
      try {
        return await send();
      } catch (err) {
        if (tries === RETRIES || !(err instanceof ApiError && [0, 429, 500, 502, 503, 504].includes(err.status))) throw err;
        const seconds = err.retryAfter || 2;
        await new Promise<void>((resolve) => {
          this.#endWait = resolve;
          setTimeout(resolve, seconds * 1000);
        });
      }
    }
  }

  // plan reads the old board as the server has it, or as this page has it when it is gone, and finds out whether a
  // new room takes all of it. Nothing is created before that is certain.
  async #plan(): Promise<Moving> {
    const old = this.#old;
    let { info } = old;
    if (!this.#oldGone) {
      old.retryPending();
      if (await old.flush()) await old.retrySync();
      this.#tellText();
      // The room as it is now: the operator can have changed the limits since the page was opened. It comes before the
      // sync error, which stays when the room went while the connection was away.
      info = await this.#deps.api(old.link.secret).getRoom(old.roomId);
      if (old.pendingCount > 0 || old.syncError !== null) throw this.#error(old.rateLimitMessage ?? messageFor(old.syncError ?? "network"));
    }
    if ((info.formatVersion ?? 1) > FORMAT_VERSION) throw this.#error(messageFor("outdated_client"));
    if (old.historyGapFrom !== null) throw this.#error(messageFor("unreadable_data"));

    const seq = old.lastSeq;
    const { state } = parseJson(boardToJson(this.#oldGone ? old.state : old.confirmedState, 0)) as { state: BoardState }; // a copy, as an export has it
    const memberId = newId(8);
    const me = old.memberId ?? "";
    const displayName = getOwn(state.members, me)?.name ?? "";
    const plan = planImport(state, () => newId(8), { [me]: memberId });
    const { roomName, columns } = plan;
    // The last event of the copy: whoever opens a copy that never got finished sees it by the name.
    plan.events.push({ type: T_ROOM_RENAMED, data: { name: roomName } });
    const unfinished = cut(roomName, MAX_ROOM_NAME - UNFINISHED.length) + UNFINISHED;

    const limits = { maxRoomSize: Infinity, ...DEFAULT_LIMITS, ...info.limits };
    const check = (n: number, max: number, what: string): void => {
      if (n > max) throw this.#error(`This board has ${n} ${what}; this server allows ${max} in a new room.`);
    };
    check(plan.cardCount, limits.maxCardsPerRoom, "cards");
    check(plan.columnCount, limits.maxColumnsPerBoard, "columns");
    const events = [{ type: T_ROOM_CREATED, data: { name: unfinished, columns } }, ...plan.events].map(({ type, data }) => {
      const payload = { v: 1, type, by: memberId, at: Date.now(), data };
      return { id: newId(16), payload, size: blobSize(payload) };
    });
    const refused = dryRun(plan, displayName, memberId) + events.filter((e) => e.size > MAX_EVENT_BLOB).length;
    if (refused > 0) throw this.#error(`${countWords(refused, "item")} of this board cannot be copied. Nothing was changed.`);
    if (events.reduce((sum, e) => sum + e.size + EVENT_BYTES, 0) > limits.maxRoomSize) {
      throw this.#error("This board is too large for a new room on this server.");
    }

    return {
      seq,
      events: events.slice(1), // the creator sends the first one
      creator: new RoomCreator({ roomName: unfinished, displayName, origin: old.link.host, columns, memberId }),
      sent: 0,
    };
  }

  // copy sends the events in order. Then it reads the new room back from the server, with the new key, and
  // compares it with the board that these events make.
  async #copy(m: Moving, { roomId, ownerLink, session }: CreatedRoom, api: MoveApi): Promise<void> {
    if (!m.board) {
      await session.load();
      m.board = draftOf(session.confirmedState);
    }
    const { board, events } = m;
    const key = await importKey(ownerLink.key);
    while (m.sent < events.length) {
      let bytes = 0;
      const batch = events.slice(m.sent, m.sent + MAX_BATCH).filter((e) => (bytes += e.size + EVENT_BYTES) <= MAX_BATCH_BYTES);
      const blobs = await Promise.all(batch.map(async ({ id, payload }) => ({ id, blob: await encryptPayload(key, roomId, payload) })));
      const stored = await this.#keepTrying(() => api.postEventsBatch(roomId, blobs));
      batch.forEach(({ id, payload }, i) => applyToDraft(board, { ...stored[i]!, id, actor: session.actor, blob: "" }, payload));
      m.sent += batch.length;
      this.#tell("copy");
    }
    await session.load();
    if (serializeState(session.confirmedState) !== serializeState(board)) throw this.#incomplete(m);
  }

  // save makes sure that this browser has the owner link of the new room, which the creator has stored already, and
  // gives it the name of the board.
  async #save(m: Moving, { roomId, links, session }: CreatedRoom): Promise<void> {
    const isKept = (): boolean => getRoom(roomId)?.link === links.owner;
    if (!isKept()) await m.creator.run(); // it only stores the record again
    if (!isKept()) throw this.#error(`This browser could not save the new room.${this.#oldGone ? "" : " The old room was not burned."} Copy the new owner link below and keep it safe, then burn the old room yourself.`);
    await updateRoom(roomId, { name: session.state.name });
  }

  // burn deletes the old room, unless the server has a change of it that is not in the copy, or the copy is gone.
  async #burn(m: Moving, created: CreatedRoom, newApi: MoveApi): Promise<void> {
    const old = this.#old;
    const api = this.#deps.api(old.link.secret);
    const { lastSeq: copied } = m.board!;
    const hasAll = async (): Promise<boolean> => (await endOf(newApi, created.roomId, copied)) >= copied;
    const changed = async (): Promise<MoveError> => {
      m.changed = true;
      await old.retrySync(); // this page can have the last copy of the change soon, and its stream can be late
      const second = m.burning ? " If you copy again, this first copy stays in Rooms on this device." : "";
      return this.#error(`This board was changed during the move, so the old room was not burned. The new room lacks the newest changes.${second}`, true);
    };
    await this.#keepTime(created);
    if (!this.#oldGone) {
      const wasSent = m.burning; // an earlier delete without an answer can still arrive
      let refusal = "";
      try {
        // The old room first: when an earlier delete burned it, the board must not be called safe there.
        const { lastSeq } = await api.getEvents(old.roomId, m.seq, 1);
        if (!(await hasAll())) throw this.#incomplete(m);
        if (lastSeq !== m.seq || old.pendingCount > 0) throw await changed();
        this.#tellText();
        this.#check();
        m.burning = true;
        await api.deleteRoom(old.roomId, m.seq);
      } catch (err) {
        if (err instanceof MoveError) throw err;
        refusal = errorCode(err);
        if (!isGone(err)) {
          // An answer of the server itself says that it did not burn the room.
          if (!isUnclear(err)) m.burning = wasSent;
          if (refusal === "conflict") throw await changed();
          throw this.#error(`The new room is ready, but the old room could not be burned: ${createErrorText(err)}`);
        }
      }
      this.filesRemain = refusal === "files_remain";
      this.#noteGone(!wasSent && refusal === "room_not_found");
    }
    // The time can have changed until the old room went. The move is done all the same.
    this.timeLost = await this.#keepTime(created).then(() => false, () => true);
    // The last request of the move: the new room can have been burned in another tab since the last look.
    if (m.changed || !(await hasAll())) throw this.#incomplete(m);
    if (!this.filesRemain) await removeRoom(old.roomId);
    old.stop();
  }

  // drop forgets the move and deletes its new room, but only while the old one is there and while nobody else worked
  // in the new one. again: the board is copied once more, so a new room that must be kept is no reason to stop.
  async #drop(again = false): Promise<void> {
    const m = this.#moving;
    const room = m?.creator.room;
    if (!(again && (this.#oldGone || m?.burning))) {
      try {
        const { link, roomId } = this.#old;
        // A room without an answer counts as there. That is safe only while nothing is deleted below.
        const end = (secret: Uint8Array, id: string): Promise<number> =>
          endOf(this.#deps.api(secret), id, 0).catch((err: unknown) => {
            if (this.#oldGone || m?.burning) return 1;
            throw err;
          });
        if (room && !m.done) {
          if (!this.#oldGone && !(await end(link.secret, roomId))) this.#noteGone(!m.burning);
          if (this.#oldGone && !(await end(room.secret, room.roomId))) m.changed = true;
        }
        if (this.#oldGone && !this.#isReady) throw this.#lost();
        if (this.#oldGone || m?.burning) throw this.#error("The old room may be burned already, so the new room was kept.", m?.changed);
        if (room) {
          // The answer to the last batch can be lost, so the room can hold more of this copy than the move knows. An
          // event of somebody else is never in the place of one of these.
          const known = SETUP_EVENTS + m.sent;
          const api = this.#deps.api(room.secret);
          const { events } = await api.getEvents(room.roomId, known);
          const own = events.filter(({ id, seq }) => id === m.events[seq - SETUP_EVENTS - 1]?.id).length;
          m.changed = true; // the delete can arrive although it fails here: nothing trusts this copy any more
          await api.deleteRoom(room.roomId, known + own);
        }
      } catch (err) {
        if (err instanceof MoveError) throw err;
        if (errorCode(err) === "conflict") {
          this.#moving = null;
          throw this.#error("The new room was changed, so it was not deleted: somebody may work in it. It stays in Rooms on this device.", true);
        }
        if (!isGone(err)) throw this.#error("The partly copied room could not be deleted. Try again, or burn it later from Rooms on this device.", m?.changed);
      }
      if (room) await removeRoom(room.roomId);
      m?.created?.session.stop();
    }
    this.#moving = null;
  }
}
