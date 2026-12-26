// RoomCreator makes room creation resumable: every step is done once and remembered on the
// instance, and the ids (key, secrets, columns, member, events) are generated in step 1, so a
// retry after a failure resumes at the failed step and never creates a second room or duplicate
// events (the server is idempotent by event id anyway). P2-03: the join and view secrets are
// derived from the owner secret (link version 1, PROTOCOL.md §2), the room is remembered on this
// device and the caller goes straight to the board — no key card.
import { ApiClient, ApiError } from "../api/client";
import { formatLink, parseLink, parseOrigin } from "../crypto/link";
import type { Link } from "../crypto/link";
import { deriveLinkSecret, newId, newKey, newSecret, hashSecret } from "../crypto/secrets";
import { SessionError } from "./session";
import { RoomSession } from "./session";
import { saveRoom } from "../device/rooms";
import { newColumnId } from "../model/paper";
import { T_MEMBER_JOINED, T_ROOM_CREATED } from "../model/types";

// LINK_VERSION is the link version of rooms created here: 1 = the edit/view secrets are derived
// from the owner secret and can be rebuilt from it (PROTOCOL.md §2 "Derived link secrets").
export const LINK_VERSION = 1;

// CreatedRoom is the result of a finished creation: the room id, the three links, the parsed
// owner link, the open session and whether the room was remembered on this device.
export interface CreatedRoom {
  roomId: string;
  links: { owner: string; edit: string; view: string };
  ownerLink: Link;
  session: RoomSession;
  saved: boolean; // the device record was stored (false when storage is blocked)
}

// columns and memberId are given when a board moves into the new room: its events name them.
export type CreateInput = { roomName: string; displayName: string; origin: string; columns?: FirstColumn[]; memberId?: string };

type FirstColumn = { columnId: string; title: string; done: boolean };

export type CreateDeps = { api?: ApiClient; flushTimeoutMs?: number };

// Default columns of a new board: To do, Doing, Done (done column marked done).
const DEFAULT_COLUMNS = [
  { title: "To do", done: false },
  { title: "Doing", done: false },
  { title: "Done", done: true },
];

// Made is what a creation has so far. What the first step makes is made only once.
type Made = {
  key: Uint8Array;
  secrets: { view: Uint8Array; edit: Uint8Array; owner: Uint8Array };
  columns: FirstColumn[];
  memberId: string;
  eventIds: string[]; // of the first two events
  roomId?: string;
  session?: RoomSession;
};

// newMade makes the ids and secrets. Link version 1: the join (edit) and view secrets are derived from
// the owner secret, so the owner link alone can rebuild every link later (PROTOCOL.md §2).
async function newMade({ columns, memberId }: CreateInput): Promise<Made> {
  const owner = newSecret();
  const [edit, view] = [await deriveLinkSecret(owner, "edit", LINK_VERSION), await deriveLinkSecret(owner, "view", LINK_VERSION)];
  return {
    key: newKey(),
    secrets: { owner, edit, view },
    columns: columns ?? DEFAULT_COLUMNS.map((c, i) => ({ columnId: newColumnId((paper) => paper === i), ...c })),
    memberId: memberId ?? newId(8),
    eventIds: [newId(16), newId(16)],
  };
}

export class RoomCreator {
  readonly #input: CreateInput;
  readonly #deps: CreateDeps;
  readonly #api: ApiClient;
  #made: Made | null = null;

  constructor(input: CreateInput, deps: CreateDeps = {}) {
    this.#input = input;
    this.#deps = deps;
    this.#api = deps.api ?? new ApiClient();
  }

  // room is the room on the server, as soon as there is one, with the secret that can delete it.
  get room(): { roomId: string; secret: Uint8Array } | null {
    const { roomId, secrets } = this.#made ?? {};
    return roomId && secrets ? { roomId, secret: secrets.owner } : null;
  }

  // run executes the pending steps in order and resolves with the created room. Safe to call
  // again after a failure. createPassword is the server's room creation password (FR-LIMIT-05):
  // it is used for the one createRoom request and never kept on the instance.
  async run(createPassword?: string): Promise<CreatedRoom> {
    // The links name this address. When it cannot stand in a link, say so before the server
    // makes a room nobody could open.
    if (parseOrigin(this.#input.origin) === null) throw new SessionError("bad_origin");
    const made = (this.#made ??= await newMade(this.#input));
    const { key, secrets, columns, memberId, eventIds } = made;
    const roomId = (made.roomId ??= await this.#api.createRoom(
      {
        view: await hashSecret(secrets.view),
        edit: await hashSecret(secrets.edit),
        owner: await hashSecret(secrets.owner),
      },
      LINK_VERSION,
      createPassword,
    ));

    const linkOf = (secret: Uint8Array): string => formatLink({ host: this.#input.origin, roomId, key, secret });
    const links = { owner: linkOf(secrets.owner), edit: linkOf(secrets.edit), view: linkOf(secrets.view) };
    const ownerLink = parseLink(links.owner);

    const session = (made.session ??= await RoomSession.open(ownerLink, { api: this.#api.withSecret(secrets.owner) }));
    session.setMemberId(memberId); // in memory; the device record is saved below

    // A drained queue can also mean a permanent refusal. The creator is the only
    // writer here. Wait for the room before joining, and check each result after
    // rollback. On retry, pending or stored steps are already in the displayed state.
    const timeout = this.#deps.flushTimeoutMs ?? 15_000;
    const store = async (type: string, data: Record<string, unknown>, id: string | undefined, applied: () => boolean) => {
      let refusal: ApiError | null = null;
      const stop = session.subscribe((event) => {
        if (event.kind === "rejected" && (event.code === "storage_full" || event.code === "room_full")) {
          // Preserve the server's room size when even a setup event does not fit.
          refusal = new ApiError(507, event.code, event.message);
        }
      });
      try {
        if (!applied()) {
          const result = await session.send(type, data, id);
          if (!result.ok) throw new SessionError("invalid_event");
        } else if (session.unsentCount > 0) {
          session.retryPending();
        }
        if (!(await session.flush(timeout)) || session.unsentCount > 0) {
          // Nothing refused them: they did not get through, or the server asks to wait.
          throw session.rateLimitMessage === null ? new ApiError(0, "network") : new ApiError(429, "rate_limited", session.rateLimitMessage);
        }
        if (!applied()) throw refusal ?? new SessionError("invalid_event");
      } finally {
        stop();
      }
    };
    await store(T_ROOM_CREATED, {
      name: this.#input.roomName,
      columns,
    }, eventIds[0], () => session.state.columns.length > 0);
    await store(T_MEMBER_JOINED, {
      memberId, name: this.#input.displayName, kind: "human",
    }, eventIds[1], () => session.state.members[memberId] !== undefined);

    // Remember the room on this device with the owner link (FR-ROOM-04). Storage blocked →
    // saved=false, creation still succeeds; the caller keeps the full link in the address bar.
    const now = Date.now();
    const saved = await saveRoom({
      roomId,
      host: this.#input.origin,
      link: links.owner,
      role: "owner",
      name: this.#input.roomName,
      memberId,
      memberName: this.#input.displayName,
      joined: true,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: now,
      lastOpenedAt: now,
    });

    return { roomId, links, ownerLink, session, saved };
  }
}
