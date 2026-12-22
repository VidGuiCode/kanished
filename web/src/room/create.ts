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

export type CreateInput = { roomName: string; displayName: string; origin: string };

export type CreateDeps = { api?: ApiClient; flushTimeoutMs?: number };

// Default columns of a new board: To do, Doing, Done (done column marked done).
const DEFAULT_COLUMNS = [
  { title: "To do", done: false },
  { title: "Doing", done: false },
  { title: "Done", done: true },
];

export class RoomCreator {
  private readonly input: CreateInput;
  private readonly deps: CreateDeps;
  // Step 1 results, generated once.
  private key: Uint8Array | null = null;
  private secrets: { view: Uint8Array; edit: Uint8Array; owner: Uint8Array } | null = null;
  private columnIds: string[] | null = null;
  private memberId: string | null = null;
  private eventIds: { roomCreated: string; memberJoined: string } | null = null;
  // Later step results.
  private api: ApiClient | null = null;
  private roomId: string | null = null;
  private session: RoomSession | null = null;
  constructor(input: CreateInput, deps: CreateDeps = {}) {
    this.input = input;
    this.deps = deps;
  }

  // run executes the pending steps in order and resolves with the created room. Safe to call
  // again after a failure. createPassword is the server's room creation password (FR-LIMIT-05):
  // it is used for the one createRoom request and never kept on the instance.
  async run(createPassword?: string): Promise<CreatedRoom> {
    // The links name this address. When it cannot stand in a link, say so before the server
    // makes a room nobody could open.
    if (parseOrigin(this.input.origin) === null) throw new SessionError("bad_origin");
    if (this.key === null) {
      this.key = newKey();
      const owner = newSecret();
      // Link version 1: the join (edit) and view secrets are derived from the owner secret, so
      // the owner link alone can rebuild every link later (PROTOCOL.md §2).
      this.secrets = {
        owner,
        edit: await deriveLinkSecret(owner, "edit", LINK_VERSION),
        view: await deriveLinkSecret(owner, "view", LINK_VERSION),
      };
      this.columnIds = [newId(8), newId(8), newId(8)];
      this.memberId = newId(8);
      this.eventIds = { roomCreated: newId(16), memberJoined: newId(16) };
    }
    const key = this.key;
    const secrets = this.secrets as NonNullable<typeof this.secrets>;
    const columnIds = this.columnIds as string[];
    const memberId = this.memberId as string;
    const eventIds = this.eventIds as NonNullable<typeof this.eventIds>;

    if (this.api === null) this.api = this.deps.api ?? new ApiClient({});
    const api = this.api;

    if (this.roomId === null) {
      this.roomId = await api.createRoom(
        {
          view: await hashSecret(secrets.view),
          edit: await hashSecret(secrets.edit),
          owner: await hashSecret(secrets.owner),
        },
        LINK_VERSION,
        createPassword,
      );
    }
    const roomId = this.roomId;

    const links = {
      owner: formatLink({ host: this.input.origin, roomId, key, secret: secrets.owner }),
      edit: formatLink({ host: this.input.origin, roomId, key, secret: secrets.edit }),
      view: formatLink({ host: this.input.origin, roomId, key, secret: secrets.view }),
    };
    const ownerLink = parseLink(links.owner);

    if (this.session === null) {
      this.session = await RoomSession.open(ownerLink, { api: api.withSecret(secrets.owner) });
      this.session.setMemberId(memberId); // in memory; the device record is saved below
    }
    const session = this.session;

    // A drained queue can also mean a permanent refusal. The creator is the only
    // writer here. Wait for the room before joining, and check each result after
    // rollback. On retry, pending or stored steps are already in the displayed state.
    const timeout = this.deps.flushTimeoutMs ?? 15_000;
    const store = async (type: string, data: Record<string, unknown>, id: string, applied: () => boolean) => {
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
          if (!result.ok) throw new SessionError("invalid_event", type + " did not apply");
        } else if (session.unsentCount > 0) {
          session.retryPending();
        }
        if (!(await session.flush(timeout)) || session.unsentCount > 0) {
          throw new SessionError("invalid_event", "the first events were not stored in time");
        }
        if (!applied()) throw refusal ?? new SessionError("invalid_event");
      } finally {
        stop();
      }
    };
    await store("room.created", {
      name: this.input.roomName,
      columns: DEFAULT_COLUMNS.map((c, i) => ({ columnId: columnIds[i], title: c.title, done: c.done })),
    }, eventIds.roomCreated, () => session.state.columns.length > 0);
    await store("member.joined", {
      memberId, name: this.input.displayName, kind: "human",
    }, eventIds.memberJoined, () => session.state.members[memberId] !== undefined);

    // Remember the room on this device with the owner link (FR-ROOM-04). Storage blocked →
    // saved=false, creation still succeeds; the caller keeps the full link in the address bar.
    const now = Date.now();
    const saved = saveRoom({
      roomId,
      host: this.input.origin,
      link: links.owner,
      role: "owner",
      name: this.input.roomName,
      memberId,
      memberName: this.input.displayName,
      joined: true,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: now,
      lastOpenedAt: now,
    });

    return { roomId, links, ownerLink, session, saved };
  }
}
