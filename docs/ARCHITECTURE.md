# Architecture

How Kanished is built. Product and security design is in [DESIGN.md](DESIGN.md); the wire format
in [PROTOCOL.md](PROTOCOL.md); decisions in [DECISIONS.md](DECISIONS.md); code patterns in
[CONVENTIONS.md](CONVENTIONS.md). Section names here are referenced by task files — keep them
stable (add, do not renumber).

---

## 1. Overview

```
 Browser (web app, holds room key)          AI agent
   │  encrypt/decrypt locally                 │
   │                                          ├── local token → kanished mcp (bridge, stdio)
   │  HTTPS (ciphertext only)                 │       decrypts locally, talks HTTPS to the server
   ▼                                          └── AI connection (one token, several boards) → HTTPS /mcp
 Reverse proxy (TLS) ──► kanished serve (one Go binary, :8080)
                            ├── static web app (go:embed)
                            ├── HTTP API: rooms, events, snapshots, tokens   (ciphertext in/out)
                            ├── SSE: live events per room
                            ├── /mcp: decrypts in memory for AI connections only
                            └── store: one SQLite file per room in /data, sealed lists of boards in instance.db
```

## 2. Modules and packages

| Package | Contains | May depend on |
|---|---|---|
| `.` (the root) | `LICENSE` and `THIRD-PARTY-NOTICES`, embedded for `kanished licenses` | nothing |
| `cmd/kanished` | `main`: subcommands `serve`, `mcp`, `healthcheck`, `version`, `licenses` | everything below |
| `cmd/kanished-load` (P5-01) | `main` of the load test; a tool for development, not in the image and not in a release | `loadtest` |
| `internal/config` | env var parsing, defaults, validation | stdlib |
| `internal/logging` | slog JSON logger, `Redact` | stdlib |
| `internal/metrics` (Phase 5) | counters and the Prometheus text format; names and labels are fixed lists | stdlib |
| `internal/httpx` | JSON responses and errors, middleware helpers | `logging` |
| `internal/server` | HTTP routing, middleware, static files, security headers | all `internal/*` except `bridge` |
| `web` (Go package in `web/`) | `embed.FS` of the built web app | stdlib |
| `internal/crypto` (Phase 1) | AES-256-GCM, key and token encoding, secrets of AI connections and personal codes (P3-16) | stdlib |
| `internal/ailist` (P3-16) | the list of boards of an AI connection: strict reader, writer for tests | `crypto` |
| `internal/events` (Phase 1) | event types, envelope, (de)serialisation, board state from events | `crypto` |
| `internal/store` (Phase 1) | room files (SQLite), event log, snapshots, token hashes; `instance.db` (Phase 3) | `config`, `events`, `crypto` (types and id checks only — the store never decrypts) |
| `internal/room` | the inactivity timer and the sweeper, the one way to delete a room, the live streams of a room (`Hub`) | `store` |
| `internal/limits` (P3-12, P4-05) | quotas and rate limits | `config` |
| `internal/mcp` (Phase 3) | MCP tool definitions shared by bridge and `/mcp` | `events`, `crypto`, `store` (types only: `RoomMeta`) |
| `internal/bridge` (Phase 3) | local stdio MCP server talking HTTPS to an instance | `mcp`, `crypto`, `events`, `store` (types only: `RoomMeta`) |
| `internal/loadtest` (P5-01) | the load test (TESTING.md §6.1): makes rooms on a running server as browsers do and measures `/mcp`, the bridge and the streams from outside | `crypto`, `ailist`, `events`, `bridge`, `mcp`, `logging`; `server` and `store` only in its tests |
| `internal/e2e` (P3-09) | only tests: the built program over all three MCP transports, from outside | in tests `crypto`, `ailist`, `events`, never `server`, `store`, `mcp` or `bridge` |

## 3. Layer rules

- `internal/store` never sees plaintext or room keys; it stores bytes it cannot read.
- Only `internal/mcp` on the `/mcp` path (with `internal/ailist` for the list of boards, driven by
  `internal/server/mcp.go` and `mcp_room.go`) and `internal/bridge` decrypt in Go. The HTTP API handlers never decrypt.
  `internal/server/oauth_*.go` opens only tokens and, to check them, the list key of an AI connection.
- `web/` TypeScript and `internal/crypto` + `internal/events` implement the same format; shared
  test vectors keep them equal.
- No package imports `cmd/`. No cyclic imports. No global mutable state except the logger.

## 4. Data flow and core models

Formats are defined in [PROTOCOL.md](PROTOCOL.md). The **code map** below fixes the names every
task uses. A task may add functions; it does not rename these without a DECISIONS.md entry.

### 4.1 Go code map

Room creation uses an in-memory `limits.DailyCounter` per network. The server releases a
reservation if creation fails. Each open room caches its live SQLite pages plus WAL bytes.
`Store.AppendEvents` checks the room budget for all new events together, under the writer lock and after
looking up duplicate event IDs, and once more before the commit with the pages the room then really uses.
A write larger than the page cache starts with an empty WAL and empties it again when it fails, so a
refused batch or snapshot does not keep the rest of a full disk. The WAL is emptied into the room file before a write is refused because of it, so a small
`KANISHED_MAX_ROOM_SIZE` counts content and not the WAL. Reads and snapshots remain available at the limit.

```go
// internal/crypto — PROTOCOL.md §1–3, §9.1–9.3
type Key [32]byte
func NewKey() (Key, error)
func NewSecret() ([]byte, error)                       // 32 bytes
func HashSecret(secret []byte) string                  // hex(SHA-256)
func B64U(b []byte) string
func DecodeB64U(s string) ([]byte, error)
func AAD(roomID, purpose string) []byte                // "kanished/1/<roomId>/<purpose>"
func Seal(k Key, roomID, purpose string, plaintext []byte) (blob string, err error)
func Open(k Key, roomID, purpose, blob string) ([]byte, error)
type Link struct{ Host, RoomID string; Key Key; Secret []byte }
func ParseLink(s string) (Link, error); func (l Link) String() string
type Token struct{ Kind, URL, RoomID, TokenID string; Secret []byte; Key Key } // Kind: "local" | "web"
func ParseToken(s string) (Token, error); func (t Token) String() string
var ErrBadBlob, ErrUnsupportedVersion, ErrDecrypt, ErrBadLink, ErrBadToken, ErrBadCode error
func ValidTokenID(s string) bool
// AI connection and personal code (P3-16). Every secret type has LogValue.
type AIToken [32]byte                                  // T; "kan_ai_…", 50 characters
func NewAIToken() (AIToken, error); func ParseAIToken(s string) (AIToken, error)
func (t AIToken) String() string; func (t AIToken) Hash() string; func (t AIToken) WrapKey() (Key, error)
type ManageSecret [32]byte                             // X, browsers only; Auth() ([]byte, error), OwnerKey() (Key, error)
type Code [16]byte                                     // P, browsers only; ParseCode, String, Auth, ListKey
func ValidConnectionID(s string) bool; func RecordID(auth []byte) string
// oauth.go — the tokens of an AI app that signed in, PROTOCOL.md §12 (P3-08b). The key is the sign-in key of the connection.
type OAuthToken struct{ ConnectionID string; … }       // a token as it came, still sealed: ParseAccessToken ("kan_oa_…"), ParseRefreshToken ("kan_or_…")
type AccessToken struct{ WrapKey Key; Step, Expires int64 }         // Expires in ms
type RefreshToken struct{ WrapKey Key; Step int64; Client [32]byte } // Client: SHA-256 of the client id
func (a AccessToken) Seal(signInKey Key, connectionID string) (string, error); func OpenAccessToken(signInKey Key, t OAuthToken) (AccessToken, error)
func (r RefreshToken) Seal(signInKey Key, connectionID string) (string, error); func OpenRefreshToken(signInKey Key, t OAuthToken) (RefreshToken, error)
func NewSignInStep() (int64, error)                    // the random first step, below 2^40
func SealListKey(k Key, connectionID, purpose string, listKey Key) (string, error) // purposes ai-key, ai-owner-key
func OpenListKey(k Key, connectionID, purpose, blob string) (Key, error)
func SealRecord(k Key, id, purpose string, text []byte) (string, error)            // purposes ai-list, my-boards; pads to 4096
func OpenRecord(k Key, id, purpose, blob string) ([]byte, error)                   // checks length and padding

// internal/ailist — the list of an AI connection, PROTOCOL.md §9.2 (P3-16)
type Board struct{ RoomID, TokenID string; Secret []byte; Key crypto.Key; Name string }
type List struct{ Boards []Board }
func Open(listKey crypto.Key, connectionID, blob string) (List, error) // errors are those of internal/crypto
func Parse(text []byte) (List, error); func (l List) Wipe()
func Format(l List) ([]byte, error); func Seal(listKey crypto.Key, connectionID string, l List) (string, error) // tests

// internal/events — PROTOCOL.md §4–5
type Envelope struct{ Seq int64; ID, Actor string; TS int64; Blob string }   // JSON: seq,id,actor,ts,blob
type Payload struct{ V int; Type, By string; At int64; Data json.RawMessage } // JSON: v,type,by,at,data
type Limits struct{ MaxCardsPerRoom, MaxColumnsPerBoard int }
type State struct{ … }                     // exactly PROTOCOL.md §5
func NewState(l Limits) *State
func (s *State) Apply(env Envelope, p Payload) bool   // false = ignored (s.Ignored++)
func (s *State) CanonicalJSON() ([]byte, error)       // sorted keys, for vectors and snapshots
func (s *State) JSONSize(limit int) (size int, fits bool, err error) // bytes CanonicalJSON would have, without making them; stops above limit (P3-07)
func LoadState(b []byte, l Limits) (*State, error)    // a snapshot, checked like the browser's parseSnapshotState: JSON.parse rules, exact shape, §6.3 content (P3-11)
func (s *State) Blocked(cardID string) bool
func (s *State) Overdue(cardID, today string) bool
func Encrypt(k crypto.Key, roomID string, p Payload) (blob string, err error)
func Decrypt(k crypto.Key, roomID string, env Envelope) (Payload, error)
func Validate(p Payload) error                        // shape + text limits, no state needed
func LabelKey(name string) string                     // ASCII-trimmed, A–Z folded to a–z (P2-09)
func IsCalendarDate(s string) bool                    // YYYY-MM-DD, real day, year 0001–9999 (P2-10)
func IsLinkURL(s string) bool                         // http(s) only, PROTOCOL.md §4.3 "Link URL rule" (P2-11)
const FormatVersion = 1                               // the event format this code implements, PROTOCOL.md §4.6
func FormatTypes() []string                           // every event type of that format, sorted (P2-FIX-09a)
func (s *State) WouldCreateCycle(cardID, blockedBy string) bool // PROTOCOL.md §4.5 rule 14, iterative DFS (P2-12)
func AllTypes() []string                              // every event type of PROTOCOL.md §4.3, sorted, a new slice per call; FormatTypes returns it (P3-03)
func (s *State) IsDoneColumn(columnID string) bool    // the column exists and has done == true (P3-03)
func (s *State) ColumnIndex(columnID string) int      // index in s.Columns, or -1 (P3-03)
// payloads.go (P3-03): one data struct per event type, named in CamelCase without the dot (RoomCreated,
// CardUpdated, DependencyRemoved, …), JSON tags exactly as §4.3; optional fields are pointers with
// omitzero, a nullable required `after` is a pointer that encodes nil as null. Decode with exact keys.
type Opt[T any] struct{ Set, Null bool; Value T }    // absent / null / value; IsZero = !Set, so omitzero drops absent

// internal/store — one SQLite file per room, PROTOCOL.md §6, §8
// Schema v3 (P2-FIX-09a) keeps up to 3 snapshots in table `snapshots(up_to_seq, blob, ts, format_version)`;
// the v2 → v3 migration moves the single `snapshot` row into it with format version 1.
type Role string // "view" | "edit" | "owner"
type Credential struct{ ID string; Role Role; TokenID string; Rights string; Burn bool; Kind string; LinkVersion int } // ID = actor; Kind "" = link, "local"/"web" = token; Burn always false (OQ-10)
// by is the Credential that Authenticate returned: the methods that take one check its hash again inside their
// own transaction (checkCredential) and return ErrUnauthorized when the link was reset or the token revoked since,
// ErrForbidden when the stored role no longer allows the write (SetTokenRights).
type RoomMeta struct{ ID string; CreatedAt, LastActivityAt int64; InactivityDays int; LastSeq int64; SizeBytes int64; WebConnectorActive bool; WebConnectorSince int64; LinkVersions LinkVersions }
// Schema v4 (P3-01) adds room.web_connector_since and credentials.created_by_role / created_by_link_version.
// API tokens are rows of `credentials` (id "token:<tokenId>", role view or edit, token_id, kind, rights, name_blob,
// last_used_at, revoked, creator columns); there is no tokens table.
type TokenMeta struct{ ID, Kind, Rights, NameBlob string; CreatedAt, LastUsedAt int64; CreatedByRole string; CreatedByLinkVersion int }
type NewToken struct{ SecretHash, Kind, Rights, NameBlob string; CreatedByRole string; CreatedByLinkVersion int }
type SnapshotRow struct{ UpToSeq int64; Blob string; FormatVersion int } // one stored snapshot (P2-FIX-09a)
type Store struct{ … }
func Open(dataDir string, log *slog.Logger) (*Store, error) // also removes unfinished rooms (*.db.new*, §6)
func (st *Store) SetLimits(maxRoomSize int64)
func (st *Store) SetClock(now func() time.Time) // decides when a web token ends, 90 days after its last use; server.New passes its clock
func (st *Store) DoubtClock(on bool) // while on, a new token ends no web token for its age (D-033, D-039); the server sets it, for the first hour and after a step of the clock
func (st *Store) CreateRoom(ctx context.Context, roomID string, hashes map[Role]string, linkVersion int, now int64) error
func (st *Store) Room(ctx context.Context, roomID string) (RoomMeta, error)
func (st *Store) Authenticate(ctx context.Context, roomID, secretHash string) (Credential, error)
func (st *Store) ReplaceLink(ctx context.Context, roomID string, by Credential, role Role, secretHash string, version int) error // view/edit only; version must be stored+1, else ErrConflict, also for a repeat of the last reset (P2-18)
type NewEvent struct{ ID, Blob string }
type AppendResult struct{ Seq, TS int64; Existed bool }
func (st *Store) AppendEvents(ctx context.Context, roomID string, by Credential, evs []NewEvent, now int64) ([]AppendResult, error) // in order, all or none; the only way events get in (P4-09a)
func (st *Store) AppendEvent(ctx context.Context, roomID, eventID string, by Credential, blob string, now int64) (seq, ts int64, existed bool, err error) // AppendEvents for one event
func (st *Store) Events(ctx context.Context, roomID string, after int64, limit int) ([]events.Envelope, int64, error)
func (st *Store) EventsPage(ctx context.Context, roomID string, after int64, limit int, maxBytes int64) ([]events.Envelope, int64, error) // Events bounded by bytes too, at least one event (D-030)
func (st *Store) SnapshotInfo(ctx context.Context, roomID string, before int64) (SnapshotInfo, error) // position, format version and blob length, without the blob
func (st *Store) SnapshotPiece(ctx context.Context, roomID string, upToSeq, off, size int64) ([]byte, error) // part of a blob; the server sends snapshots in pieces (D-030)
func (st *Store) Snapshot(ctx context.Context, roomID string, before int64) (SnapshotRow, error) // before <= 0: newest (P2-FIX-09a)
func (st *Store) PutSnapshot(ctx context.Context, roomID string, by Credential, upToSeq int64, blob string, formatVersion int, now int64) (stored bool, err error) // stored false: that position has a snapshot already
func (st *Store) Touch(ctx context.Context, roomID string, now int64) error
func (st *Store) CreateToken(ctx context.Context, roomID string, by Credential, t NewToken, maxTokens int, now int64) (tokenID string, err error) // ErrTokenLimit, ErrConflict (P3-01), ErrRoomFull
func (st *Store) Tokens(ctx context.Context, roomID string) ([]TokenMeta, error)    // active tokens, never a hash
func (st *Store) RevokeToken(ctx context.Context, roomID string, by Credential, tokenID string, now int64) error // ErrTokenNotFound; name_blob is cleared, the 200 last revoked rows stay
func (st *Store) SetTokenRights(ctx context.Context, roomID string, by Credential, tokenID, rights string, now int64) error // web tokens only, else ErrTokenKind; owner link only
func (st *Store) TouchToken(ctx context.Context, roomID, tokenID string, now int64) error  // last_used_at, at most once a minute
func (st *Store) DeleteRoom(ctx context.Context, roomID string) error // unreachable at once; the last operation in progress removes the files (P4-10); ErrFilesRemain: gone for everybody, but a file could not be deleted yet, and the store tries again every minute (janitor) and in Close; called only by room.Lifecycle.Burn
func (st *Store) DeleteRoomIf(ctx context.Context, roomID string, over func(RoomMeta) bool) (deleted bool, err error) // the look at the timer and the deletion as one step; a room in use stays (P4-01)
func (st *Store) DeleteRoomAt(ctx context.Context, roomID string, lastSeq int64) error // only at that event, else ErrConflict; waits for the operations in progress while new ones wait (P4-04)
func (st *Store) ListRooms(ctx context.Context) ([]RoomMeta, error) // RoomTimer of every room; leaves out files it cannot read, opens no room for requests, changes no file (P4-01)
func (st *Store) RoomTimer(ctx context.Context, roomID string) (RoomMeta, error) // only ID, CreatedAt, LastActivityAt, InactivityDays and LastSeq
func (st *Store) SetInactivity(ctx context.Context, roomID string, by Credential, days int, now int64) error // 7, 30, 90 or 180, else ErrBadInactivity; owner link only
func (st *Store) EventByID(ctx context.Context, roomID string, by Credential, eventID string, now int64) (seq, ts int64, found bool, err error) // idempotent retry when storage is full (P3-15)
func (st *Store) TotalSize(ctx context.Context) (int64, error) // bytes of rooms/*.db, *.db-wal, *.db-shm and instance.db*; an open room counts with what its WAL will add to its file; opens no database (P3-15)
func (st *Store) UsedSize() (int64, error) // the same without a look at every room: each change of a room measures its files at once (filesizes.go, P5-FIX-03)
func (st *Store) EmptyWALs(ctx context.Context, most int64) // moves the WAL of open rooms into their files until UsedSize is at most most; nothing when all are not enough (P5-FIX-03)
func (st *Store) CountRooms(ctx context.Context) (int, error)  // number of rooms/<roomId>.db files (P3-15)
func (st *Store) Close() error
var ErrRoomNotFound, ErrUnauthorized, ErrForbidden, ErrConflict, ErrRoomFull, ErrStorageFull, ErrTokenNotFound, ErrTokenKind, ErrTokenLimit, ErrBadInactivity, ErrFilesRemain error
// ErrStorageFull: CreateRoom, AppendEvents, PutSnapshot, ReplaceLink and the changes of tokens map SQLITE_FULL, "database or disk is full"
// and ENOSPC to it (mapDiskFull); the transaction is rolled back and the room stays readable (P3-15). A room that
// is not open is then opened with exclusive locking, which needs no -shm file (dsnFullDisk).
// The server checks KANISHED_MAX_ROOMS and KANISHED_MAX_TOTAL_STORAGE before a creation (under one
// mutex) and the total size before a new event, API token or record: storageCache.Reserve (storagecache.go) takes UsedSize,
// and TotalSize every 10 s. Near the limit it lets requests write one after the other, so they pass it by one at most, and
// at the limit it calls EmptyWALs once before it refuses (P5-FIX-03).
// instance.go — /data/instance.db, the sealed records of PROTOCOL.md §6.4–6.6 (P3-17). now is the server clock in ms.
type RecordKind string // AIConnections, MyBoards
type Record struct{ ConnectionID, TokenHash, Wrapped, Mine, List string; Version int64; LastUsedDay string } // MyBoards: List and Version only
type Instance struct{ … }
func OpenInstance(ctx context.Context, dataDir string, maxRecords int, now int64, log *slog.Logger) (*Instance, error) // deletes nothing; ErrInstanceDamaged, ErrInstanceNewer
func (in *Instance) CreateRecord(ctx context.Context, kind RecordKind, authHash string, rec Record, now int64) error // version 1; ErrRecordRetired, ErrRecordExists, ErrRecordInUse, ErrRecordLimit
func (in *Instance) CheckRecord(ctx context.Context, kind RecordKind, authHash string, now int64) (id string, err error) // authentication; id is the key of its budget; ErrRecordNotFound, ErrRecordRetired; ErrRecordExpired is an ErrRecordNotFound of a record that is only too old
func (in *Instance) Record(ctx context.Context, kind RecordKind, authHash string, now int64) (Record, error)
func (in *Instance) OpenList(ctx context.Context, authHash string, size, now int64) (version, length int64, first []byte, err error) // a person's list in pieces
func (in *Instance) ListPiece(ctx context.Context, authHash string, version, off, size int64) ([]byte, error) // replaced since: ErrConflict
func (in *Instance) ReplaceList(ctx context.Context, kind RecordKind, authHash string, ifVersion int64, list string, now int64) (version int64, err error) // another version: ErrConflict
func (in *Instance) ReplaceToken(ctx context.Context, authHash string, ifVersion int64, tokenHash, wrapped, mine, list string, now int64) (version int64, err error)
func (in *Instance) ReplaceSecret(ctx context.Context, authHash string, ifVersion int64, newAuthHash, mine string, now int64) (version int64, err error)
func (in *Instance) ReplaceCode(ctx context.Context, authHash string, ifVersion int64, newAuthHash, list string, now int64) (version int64, err error) // retires the old code
func (in *Instance) DeleteRecord(ctx context.Context, kind RecordKind, authHash string, ifVersion, now int64) error // a person's code is retired; ifVersion 0 = any version
func (in *Instance) UseAIConnection(ctx context.Context, tokenHash string, now int64) (Record, error) // for /mcp: by call token, sets LastUsedDay
func (in *Instance) AIConnection(ctx context.Context, tokenHash string, now int64) (Record, error) // the same without a use, for the consent (P3-08b)
// signin.go — the sign-in of an AI connection (P3-08b). The zero SignIn: nobody is signed in. ErrInstanceOld: the file could not be upgraded.
type SignIn struct{ Key crypto.Key; Step int64 }
type SignInState struct{ SignIn; Wrapped string; Expired bool }
func (in *Instance) SignedInConnection(ctx context.Context, connectionID string, now int64) (Record, SignIn, error) // by connection id, no use noted
func (in *Instance) SignInReady() error // why the file cannot hold a sign-in (ErrClosed, ErrInstanceOld), or nil; asked before a code is made or used up
func (in *Instance) NoteSignInUse(ctx context.Context, rec Record, at SignIn, step, now int64) (ok bool) // sets LastUsedDay and a newer step; a failure is only logged, and ok is false
func (in *Instance) ChangeSignIn(ctx context.Context, connectionID string, now int64, decide func(SignInState) (SignIn, error)) error // one transaction; the same state again writes nothing
func (in *Instance) DeleteExpired(ctx context.Context, now int64) (deleted int64, err error) // the server runs it one hour after the start, then once a day (clock.go)
func (in *Instance) Close() error
var ErrRecordNotFound, ErrRecordExpired, ErrRecordRetired, ErrRecordExists, ErrRecordInUse, ErrRecordLimit, ErrInstanceDamaged, ErrInstanceNewer, ErrInstanceOld error

// internal/limits — per-key token bucket and the client address rule (P3-12)
type Limiter struct{ … }                                   // capacity N, refilled N per Per; bounded keys, fail closed when full
const DefaultMaxKeys = 100_000
func NewLimiter(r config.RateLimit, maxKeys int, now func() time.Time) *Limiter
func (l *Limiter) Allow(key string) (ok bool, retryAfter time.Duration) // retryAfter whole seconds, ≥ 1 s
func (l *Limiter) Prune() int                              // drops idle (full) buckets; the server runs it every minute
func ClientIP(r *http.Request, trusted []netip.Prefix) netip.Addr // X-Forwarded-For only from a trusted peer: rightmost untrusted entry
func IsTrusted(a netip.Addr, trusted []netip.Prefix) bool
func IPKey(a netip.Addr) string                           // IPv4 full address, IPv6 /64, zero address "invalid"
// internal/server/ratelimit.go (P3-12): rateLimitIP middleware decided by route only (chargedByRoute: POST
// /api/v1/rooms, /ai-connection and /my-boards strict, and the two endpoints of the consent page too; /.well-known/* and the rest of /oauth/* a wide one of their own, but the page
// and /oauth/token, which charges by what the request brings, P3-08), chargeFailedAuth (called by authenticate on every failure), writeRateLimited (429 + Retry-After)
// allowCredential charges authenticated callers by token, link and address, or presence before the role check.
// internal/limits.Budget (D-030): a total and a share per key, with or without waiting; used for the memory of
// uploads (server/memory.go), snapshots being sent (server/api_events.go) and open streams (server/stream.go).
// Missing says which of the two bounds is used up: uploads of other clients end only for the total.
// internal/server/listener.go (D-030): the connection cap. A handler's waits for its client are noted on the
// limitedConn (requestBody, statusWriter), so that a full server can close the connection it waited for longest;
// at most 150 may stall in the middle of a request.
// internal/room — Hub (P2-01): per-room SSE subscribers and fan-out (PROTOCOL.md §7). Data arrives as
// ready JSON.
type Message struct{ Event string; Seq int64; Data []byte } // Event: "event" | "presence" | "room" | "burned" | Stored
const Stored = "stored"                                      // for the streams only: read the events up to Seq from the log; one place and no bytes for a batch (P4-09a)
const DefaultBuffer = 256                                    // per-subscriber channel size; overflow drops the client
type Hub struct{ … }
type Subscription struct{ … }
func NewHub(buffer int) *Hub                                  // buffer < 1 → 1
func (h *Hub) Subscribe(roomID, actor string) *Subscription
func (s *Subscription) C() <-chan Message                     // closed when the hub drops the subscription
func (s *Subscription) Actor() string
func (h *Hub) Unsubscribe(s *Subscription)                    // idempotent; the channel is closed exactly once
func (s *Subscription) Ended() bool                           // dropped by the hub; catch-up checks it before every write
func (s *Subscription) Done(m Message)                        // the reader finished with m; its bytes leave the hub's queue (D-030)
func (h *Hub) DisconnectActor(roomID, actor string) int       // closes every subscription of that actor in that room (P2-18 link reset)
func (h *Hub) Publish(roomID string, m Message)               // never blocks; a full buffer drops the subscriber
type RoomEvent struct{ ExpiresAt int64; InactivityDays int; WebConnectorActive bool; WebConnectorSince int64 } // "room" message data (P3-01)
func (h *Hub) PublishRoom(roomID string, info RoomEvent)      // event: room, after a web token is created or revoked, after a link reset and after a change of the timer
func (h *Hub) Burned(roomID string)                           // ends every stream of the room with event: burned (BurnedMessage)
func (h *Hub) WithRoomLock(roomID string, fn func() error) error // per-room lock: append + publish in seq order; free again after a panic
func (h *Hub) Subscribers(roomID string) int
func (h *Hub) CloseAll()                                      // shutdown: closes every subscription
// internal/room — timer and burn (P4-01, PROTOCOL.md §8). timer.go has the rules, lifecycle.go and sweeper.go use them.
const SetupEventCount = 2                                     // events the web app stores for a new room; a room with no more is unused
func IsUnused(m store.RoomMeta) bool
func InactivityDays(m store.RoomMeta) int                     // 30 when none is stored
func ExpiresAt(m store.RoomMeta, unusedTTL time.Duration) int64
type BurnNotifier interface{ Burned(roomID string) }          // *Hub
func NewLifecycle(st *store.Store, notify BurnNotifier, unusedTTL time.Duration, log *slog.Logger, now func() time.Time) *Lifecycle
func (l *Lifecycle) Touch(ctx context.Context, roomID string) error // room activity
func (l *Lifecycle) Meta(ctx context.Context, roomID string) (store.RoomMeta, error)
func (l *Lifecycle) ExpiresAt(m store.RoomMeta) int64
type BurnReason string                                        // ReasonBurn: Burn or BurnAt deleted the room, ReasonExpired: BurnIf did
func (l *Lifecycle) OnBurned(f func(BurnReason))              // f is called once for every deleted room; the server counts them for the metrics
func (l *Lifecycle) Burn(ctx context.Context, roomID string) error  // the only delete path, with BurnIf: Store.DeleteRoom, then Burned, also when it passes on ErrFilesRemain
func (l *Lifecycle) BurnIf(ctx context.Context, roomID string, over func(store.RoomMeta) bool) (burned bool, err error) // Store.DeleteRoomIf; the sweeper
func (l *Lifecycle) BurnAt(ctx context.Context, roomID string, lastSeq int64) error // Store.DeleteRoomAt; DELETE with ifLastSeq
const DefaultSweepInterval = 10 * time.Minute
func NewSweeper(lc *Lifecycle, st *store.Store, interval time.Duration, trusted func() bool, log *slog.Logger, now func() time.Time) *Sweeper
func (s *Sweeper) SweepOnce(ctx context.Context) (checked, burned int, err error) // burns nothing while trusted says no
func (s *Sweeper) Run(ctx context.Context)                    // Server.Run starts it and waits for its end
// internal/server/clock.go (P4-01, D-039): clockTrusted compares the clock with the time that passed; startClock, watchClock and
// doubtClock tell the stores. The sweeper and expireRecords ask it before they delete, and a request before it
// makes a token or a record or says that a record is gone.
// internal/server — handlers in api_rooms.go, api_events.go, stream.go + presence.go (P2), api_links.go (P2-18), api_tokens.go (P3), api_records.go (P3-17), mcp.go + mcp_room.go (P3-07), oauth.go + oauth_client.go (P3-08a), oauth_authorize.go + oauth_codes.go + oauth_token.go (P3-08b)
// oauth.go: handleOAuth answers everything under /oauth/ and /.well-known/, also what does not exist there; writeOAuthError
// has the error format of OAuth (D-017). oauth_client.go: oauthClient.id and parseClientID write and read a client id, which
// contains the registration; checkReturnAddress holds the rules of PROTOCOL.md §12, for a registration and for every id that is read.
// oauth_authorize.go: readAuthRequest checks an authorization request for the two endpoints of the consent page, authRequest.answer
// makes the address that the app gets. oauth_codes.go: codeStore holds at most one code per AI connection and wipes it after 60 s.
// oauth_token.go: exchangeCode and refreshPair decide inside Instance.ChangeSignIn; stepTimes remembers in memory when the step in the file and the next one were first used and when the last one was given out.
// mcp.go: openBearer finds the connection and W for both kinds of token, before the body and again after it.
// Server.SetInstance(in *store.Instance) (P3-17): cmd/kanished opens instance.db and hands it over; without one the routes
// of the sealed records answer 503. Run deletes expired records one hour after the start and then once a day, never while the clock is in doubt, and ends that before it returns.
// api_records.go: recordRoute holds what differs between the two kinds; authenticateRecord checks the bearer before the
// body, createRecord checks proof, daily limits and storage, sendList sends a person's list in pieces. authenticate (api.go) refuses tokens of kind web.
// Server.storeSnapshot(ctx, roomID, cred, upToSeq, blob) (api_events.go, P3-11): stores a checked snapshot and records
// activity; PUT …/snapshot and the /mcp snapshot sink share it, store.ErrConflict = newer snapshot or ahead of the log.
// Server.appendEvents(ctx, roomID, cred, evs) (api_events.go, P4-09a): storage limit, append, publish, activity; POST …/events/batch
// calls it, and POST …/events and /mcp through appendEvent (P3-07) for one event. Server.publicOrigin(r) (origin.go, P3-07): the server's own address, D-016; config.PublicURL is the setting.
// internal/mcp — the MCP tools once for both transports (P3-04). SDK imported as mcpsdk (D-015).
type Identity struct{ RoomID, TokenID, Rights string }      // the calling API token; Rights "read" | "edit"; no burn flag (OQ-10)
func (id Identity) MemberID() string                        // "tok_<tokenId>"
func (id Identity) CanEdit() bool
type RoomClient interface {                                 // no Burn: agents cannot burn a room (OQ-10)
    Load(ctx context.Context) (*events.State, error)       // snapshot + events, decrypted; the caller must not modify it
    Append(ctx context.Context, p events.Payload) (int64, error) // encrypts, posts, returns seq; retry-safe (same event id)
    Applied(seq int64) (applied, known bool)                // did the reducer apply the event just appended? no request
    Info(ctx context.Context) (store.RoomMeta, error)
    Limits() events.Limits                                  // card and column limits of the room
    Revoked() map[string]bool                               // member ids of the revoked agents as of the last Load; empty when not known
}
var ErrTokenInvalid, ErrRoomNotFound, ErrWrongKey, ErrOutdated, ErrServerMoved, ErrUnconfirmed, ErrNotApplied error // *ToolError values
type APIError struct{ Status int; Code, Message string; RetryAfter int }    // a JSON error of the HTTP API (PROTOCOL.md §10)
type ToolError struct{ Msg string }                         // text shown to the agent as-is (one sentence)
type EventSource interface {                                // ciphertext of one room: HTTP API (bridge) or store (/mcp)
    Snapshot(ctx context.Context, before int64) (StoredSnapshot, error) // newest, or newest below before (> 0); ErrNoSnapshot when none
    Events(ctx context.Context, after int64, limit int) ([]events.Envelope, int64, error)
    FormatVersion(ctx context.Context) (int, error)         // the server's format version now (PROTOCOL.md §4.6)
}
type StoredSnapshot struct{ UpToSeq int64; Blob string; FormatVersion int }
type Loader struct{ … }                                     // snapshot + events → state, keeps a cursor; ErrWrongKey when nothing opens;
                                                            // loads again when the log does not continue its state, error when history is missing
func NewLoader(src EventSource, key crypto.Key, roomID string, l events.Limits, log *slog.Logger) *Loader
func (l *Loader) Refresh(ctx context.Context) (*events.State, error)
func (l *Loader) Wipe()                                     // end of a /mcp call: drops the key and the board; every later Refresh fails
const SnapshotEvery = 500                                   // PROTOCOL.md §6.3 threshold (P3-11)
type SnapshotSink interface{ PutSnapshot(ctx context.Context, upToSeq int64, blob string) error } // bridge: HTTP PUT; /mcp: Server.storeSnapshot
var ErrSnapshotConflict error                               // a sink's 409: a newer snapshot exists
var ErrSnapshotLate error                                   // a sink's upload took too long: the Loader waits some events before the next try
var ErrSnapshotTooLarge error                               // a sink's 413: the body is over the server's or a proxy's limit
type SnapshotMemory interface{ ReserveSnapshot(size int) (release func(), ok bool) } // optional for a sink: asked before a snapshot is made (/mcp, P3-07)
func (l *Loader) SnapshotIfDue(ctx context.Context, sink SnapshotSink) (bool, error) // edit tokens, after Append; never over missing history (PROTOCOL.md §4.6, §6.3)
type Tools struct{ … }                                      // tool methods on one board; one call at a time per server
func NewTools(rc RoomClient, id Identity, now func() time.Time, log *slog.Logger) *Tools
type Options struct{ Version string; Now func() time.Time; Logger *slog.Logger; OnlyTool string }
func NewServer(rc RoomClient, id Identity, opts Options) *mcpsdk.Server // one board: the bridge
func NewWaitingServer(rc RoomClient, cause error, identity func(ctx context.Context) (Identity, error), opts Options) *mcpsdk.Server
                                                            // the bridge when its board could not be opened at the start: every tool tries identity again
func NewBoardsServer(src BoardSource, opts Options) *mcpsdk.Server      // several boards (P3-18): list_boards lists them, every other tool takes `board`
type BoardEntry struct{ ID, Name, Rights string; Closed, Failed bool }  // one board of a connection's list, without secret and key; Failed: could not be checked
type Board struct{ Room RoomClient; Identity Identity; Listed, Asked string; Close func() } // opened for one call, closed after it (also after a panic)
type BoardSource interface {                                // PROTOCOL.md §11.1
    Boards(ctx context.Context) ([]BoardEntry, error)      // for list_boards, opens none
    OpenBoard(ctx context.Context, board string) (*Board, error) // a *ToolError when the text names none or several
}
type BoardList struct{ Entries []BoardEntry; Status func(…) ([]BoardEntry, error); Open func(ctx context.Context, e BoardEntry) (RoomClient, Identity, func(), error) }
                                                            // the BoardSource with the choosing rules; /mcp gives it the entries and the functions;
                                                            // Open keeps the limits of boards open at once: a server knows only its own calls
var ErrBoardClosed error                                    // BoardList.Open: revoked, ended or gone
// Tools and schemas are built once per process (toolDefs in server.go) and shared by all servers, so /mcp can make one server per
// request without keeping memory. They hold nothing of a room. A request that calls a tool gets a server with only this tool
// (Options.OnlyTool, P5-01), because the SDK checks every tool of a server again.
func ListBoardsText(st *events.State, roomID string) string; func BoardMarkdown(…) string; func CardMarkdown(…) string
func RevokedAgents(st *events.State, active []string) map[string]bool // agents.go: agent members without an active token; who a name means
// internal/mcp/page.go (P3-07) — page: a text that ends at a limit and says what is missing; answers of a server for several boards
// have at most 256 KiB, those of the bridge have no limit. checkCount (tools.go) limits what one call for a web AI app names.
// internal/mcp/mcptest — FakeRoom (in-memory RoomClient over the real reducer) and BoardFixture, for P3-04 … P3-07 tests
// internal/server/mcp_room.go (P3-07) — webRoom: RoomClient and EventSource over the Store for one call. Key and content live only
// for that call; the rule stands at the type. openBoard waits for a place (Server.boards: 2 per server, 1 per connection id, for
// memoryWait; Server.turns lets one call of a connection at a time ask for one; Server.waiting: at most 32 calls wait, 16 per
// connection id, 11 of the places only for the first call of one, D-030), runs the check of the board's token, notes activity
// and use, and returns the room and done, which wipes the key and gives the place back. A room ends after Server.callTime. stopCalls ends
// the calls when the server stops (Server.stopping: those that wait, Server.stopped: the rest). toolError turns store errors into
// sentences for a web AI app.
// internal/server/mcp.go (P3-07) — /mcp: authenticateMCP finds the connection of the token and charges the budgets, readMessage takes
// the body from the memory for uploads of /mcp (Server.mcpBodies) and refuses a batch, openCall opens the list. mcpCall is one request: check asks the room
// about a token (every call), status answers list_boards, open opens a board. runMCP makes one mcp.NewBoardsServer per
// request and hands it to the SDK's stateless handler through the request context; the SDK writes into an answer (answers.go). close
// wipes the list and gives the place back when the answer has its memory (Server.answers); then handleMCP sends it. Budgets: rateLimits.mcp
// (failures), .token ("ai:<connection id>" per request, "tok:<token id>" per opened board), .lists (list_boards).
// Server.SetVersion(version) — what /mcp tells AI apps; cmd/kanished sets it.
// internal/bridge — the local bridge (P3-06): one room over the HTTP API, decrypted on this machine
type Options struct{ HTTPClient *http.Client; Log *slog.Logger; MaxRetries int; BaseDelay time.Duration; Sleep func(ctx context.Context, d time.Duration) error; Version string }
func New(tok crypto.Token, opts Options) (*Room, error)        // local token, https (http only for localhost); no network call
type Room struct{ … }                                          // implements mcp.RoomClient and mcp.EventSource; no Burn (OQ-10)
func (r *Room) Identity(ctx context.Context) (mcp.Identity, error) // rights from GET /rooms/{id}
// On 429, read tools retry once for waits up to 10 seconds (missing or invalid Retry-After defaults to 5 seconds).
// Writes report the wait immediately. API.do repeats the same request after network errors, 500/502/503/504 responses, an answer that was
// cut off, and once after a timeout; it never follows a redirect. errors → ErrTokenInvalid, ErrRoomNotFound, ErrServerMoved, *mcp.APIError;
// Append → ErrUnconfirmed when it stays open whether the event was stored
// cmd/kanished/mcp.go — runMCP(args, stdin, stdout, stderr, getenv) int: --token or KANISHED_TOKEN, SDK IOTransport on stdin/stdout, logs on stderr
```

### 4.2 TypeScript code map (`web/src/`)

| Path | Exports |
|---|---|
| `order.ts` | no code, only the order of the modules in `app.js`, for a smaller download; `order.mjs` writes it (P4-FIX-01b) |
| `listen.ts` | `listen(target, types, listener, options?)` — listens to one or more events and returns the way to stop (P3-FIX-08) |
| `crypto/b64u.ts` | `b64u(bytes)`, `fromB64u(s)`, `decode32(s, code)` — a key or a secret of 32 bytes, or the error `code` (P3-FIX-08), `isSecret32(x)` — the same as a question |
| `crypto/aead.ts` | `importKey(raw)`, `seal(key, roomId, purpose, plaintext: Uint8Array): Promise<string>`, `open(key, roomId, purpose, blob): Promise<Uint8Array>`, `aad(roomId, purpose)` |
| `crypto/secrets.ts` | `newKey()`, `newSecret()`, `hashSecret(secret): Promise<string>`, `deriveLinkSecret(owner, role, version): Promise<Uint8Array>` (PROTOCOL.md §2), `hkdf32(secret, salt, info)` |
| `crypto/link.ts` | `type Link`, `parseLink(url)`, `formatLink(link)` |
| `crypto/token.ts` | `type ApiToken`, `parseToken(s)`, `formatToken(t)` |
| `crypto/ai.ts` | secrets of an AI connection (PROTOCOL.md §9.2, P3-16): `newAiToken()`, `parseAiToken(s)`, `formatAiToken(token)`, `aiWrapKey(token)`, `aiAuth(manage)`, `aiOwnerKey(manage)`, `sealListKey` / `openListKey(key, connectionId, purpose, …)`, `validConnectionId(s)` |
| `crypto/code.ts` | personal code (PROTOCOL.md §9.3, P3-16): `newCode()`, `parseCode(s)`, `formatCode(secret)`, `codeAuth(secret)`, `codeListKey(secret)`; a wrong code is `bad_code` |
| `crypto/record.ts` | sealed records (PROTOCOL.md §3.1, P3-16): `recordId(auth)`, `padRecord`, `sealRecord`, `openRecord`, `ListFullError` (a list is over a limit, nothing was written) and the checks both lists share |
| `crypto/ai-list.ts` | list of an AI connection: `AiList`, `AiBoard`, `parseAiList(bytes)`, `formatAiList(list)`, `sealAiList` / `openAiList(listKey, connectionId, …)`. Entries keep the short field names of the protocol, keys as base64url text, and every unknown field |
| `crypto/my-boards.ts` | a person's list, in the same form: `MyBoards`, `MyBoard`, `GoneBoard`, `MyAi`, `parseMyBoards(bytes)`, `fitMyBoards(list)` (applies the limits: leaves out the oldest removed entries, refuses a list that is still too long), `formatMyBoards(list)`, `sealMyBoards` / `openMyBoards(key, recordId, …)` |
| `model/types.ts` | `Envelope`, `Payload`, `BoardState`, `Card`, `Column`, … (PROTOCOL.md §5) |
| `model/records.ts` | `emptyRecord()`, `getOwn(record, id)` — a record is read by its own keys only; `columnOf(state, columnId)` — the one lookup of a column (P3-FIX-08) |
| `model/shape.ts` | the small checks of everything that is read as JSON (events, snapshots, the lists, what the browser keeps): `isBool`, `int(min, max?)`, `oneOf(...)`, `orNull`, `maybe`, `list`, `record`, and `shape(fields)`, `pick(value, fields)` and `exactly(fields)` for an object (P3-FIX-08); `entries(key, isGood, max?)` — a list in which no id stands twice, `noneTwice(ids)` |
| `model/reducer.ts` | `initialState(limits)`, `apply(state, env, payload): { state, applied }` (pure, no mutation of the input); `draftOf(state)` and `applyToDraft(draft, env, payload): applied` for a replay of many events on one private copy |
| `model/derived.ts` | `isBlocked(state, cardId)`, `isOverdue(state, cardId, today)`, `visibleCards(state, filter, sort, today?)` — the filter bar's per-column visible card ids in display order (P2-14), `checklistProgress(card)` (done/total for the badge and the section), `memberLabel(state, memberId)` ("Any agent"/member name/"Agent"/"Unknown member"), `columnCount(state, columnId)`, `isColumnFull(state, columnId)`, `archivedCards(state)` — newest archive first (P2-13); `PRIORITY_ORDER` — urgent to none, for the sort, the filter and the card (P3-FIX-08) |
| `model/order.ts` | `afterForIndex(ids, movingId, targetIndex)` — the `after` value of a move (PROTOCOL.md §4.5 rule 5); shared by the checklist buttons (P2-06) and drag and drop |
| `model/moves.ts` | `keyboardMoveTarget(state, from, cardId, dir)` — the position one arrow step takes a picked-up card to (`null` at the edges), `positionToAfter(state, cardId, pos)` — its `after` value, `positionOf(state, cardId)` — where a card is now (P2-16); `cardsWithout(...)` and `samePlace(a, b)`, shared with drag and drop (P3-FIX-08) |
| `model/paper.ts` | `paperOf(columnId)` — the colour of a column from its own id alone, so that it stays whatever happens to it and to the others; `newColumnId(wanted)` — an id for a new column with a colour that its neighbours do not have (P3-FIX-11) |
| `model/labels.ts` | `labelKey(name)` (ASCII-only case folding, PROTOCOL.md §4.3), `sortedLabels(state)` — the one label order everywhere, `isLabelNameTaken(state, name, labelId?)` — the rule of the reducer and of the panel (P3-FIX-08) |
| `model/dates.ts` | `isCalendarDate(v)` (PROTOCOL.md §1 date rule, same as Go), `localToday(d?)`, `formatDueDate(date, today)` — "Today"/"Tomorrow"/"Yesterday"/"3 Dec"/"3 Dec 2027" (P2-10) |
| `model/links.ts` | `isLinkUrl(v)` (PROTOCOL.md §4.3 "Link URL rule", same as Go), `linkHost(url)` — the host part, for display only (P2-11) |
| `model/dependencies.ts` | `wouldCreateCycle(state, cardId, blockedBy)` (PROTOCOL.md §4.5 rule 14, same as Go), `blockers(state, cardId)` — blockedBy order with an active flag, `blocking(state, cardId)` — board order (P2-12) |
| `model/filter.ts` | `CardFilter`, `DueFilter`, `BlockedFilter`, `CardSort`, `emptyFilter()`, `isFilterActive(f)`, `activeFilterCount(f)`, `weekRange(today)` — Monday and Sunday of the ISO week, `loadFilterState(roomId)` / `saveFilterState(roomId, s)` — per-tab filter and sort in sessionStorage `kanished.filter.<roomId>`, never the URL (P2-14) |
| `model/activity.ts` | `describeEntry(state, e, scope, detail?)` — the verb phrase of one history/audit entry ("card" scope says "this card", "room" scope the quoted title), `actorText(actor)` — "via … link/API token", `cardHistory(state, cardId, details?)`, `roomActivity(state, offset, limit, details?)` — `ActivityLine`s newest first, `quotedCardTitle(title)` (P2-15); `entryDetail(before, after, payload)` — what an applied event says beyond its stored entry (assignee, changed card fields, old and new name, column setting; the checklist item, link or label a line names, P2-FIX-36; the AI agent that a person added, P3-FIX-09), shown when a `DetailLookup` is passed (P2-FIX-25); `ActivityLine.cardAt` — where the card's title stands in a room line; a `RevokedLookup` marks revoked agents (P2-FIX-36) |
| `model/format.ts` | `FORMAT_VERSION` — the event format this app implements (PROTOCOL.md §4.6, checked against `format.json`) |
| `model/json.ts` | `decodeUtf8(bytes)`, `parseJson(text)`: decrypted JSON read as Go reads it (PROTOCOL.md §4.2); every reader of an event or a snapshot uses them. `wellFormed(value)`: the same repair for an own change before it is shown and sent. `isObject(x)`: neither a list nor null, the one check of every reader; `tryJson(text)`: `JSON.parse`, or `undefined`; `encodeUtf8(text)`; `toLatin1` / `fromLatin1` (a character per byte, for base64); `compareTexts(a, b)` for `sort` |
| `model/codec.ts` | `encryptPayload(key, roomId, payload)`, `decryptEnvelope(key, roomId, env)`, `blobSize(payload)` (the length of the blob before anything is encrypted), `validatePayload(p)`, `PayloadError`, `isFutureEvent(err)` — a payload that decrypted but may come from a newer format version (P2-FIX-09b) |
| `api/client.ts` | `class ApiClient` (one method per PROTOCOL.md §6 endpoint; `getSnapshot(roomId, before?)`, `putSnapshot` with `formatVersion`, `replaceLink(roomId, role, secretHash, version)` — the reset, P2-18; `deleteRoom(roomId, ifLastSeq?)`, the burn; `onGone`, a function that is told when the server answers that it does not have the room; `createAiConnection`, `getAiConnection`, `replaceAiList`, `replaceAiToken`, `replaceAiSecret`, `deleteAiConnection` with the connection's own secret, `setTokenRights`, P3-19; `createMyBoards`, `getMyBoards`, `replaceMyBoards`, `replaceMyCode`, `deleteMyBoards` with the secret of a personal code, P3-20; `readSignIn(query)` and `answerSignIn(query, token)` for the page of an AI app's sign-in, without a secret and outside `/api/v1`, P3-08c), `ApiError {status, code, message}` |
| `api/messages.ts` | `messageFor(code): string` — plain-words text per error code; `errorText(err)` — the same for a caught error, with the wait of a rate limit; `createErrorText(err)` — for a room that could not be created or filled, with the server's own sentence about its limits |
| `markdown/render.ts` | `renderMarkdown(src): DocumentFragment`, `renderInline(src): DocumentFragment` |
| `markdown/runs.ts` | `runLength`, `findRun`, `inWord`, `isPunct`, `isWs` — how inline Markdown reads runs of marks, for the renderer. The activity lines take the plain text of a checklist item from what the renderer makes of it (`model/activity.ts`) |
| `export/json.ts` | `boardToJson(state, exportedAt)`: `{kanished, exportedAt, state}` with the board as it is; `EXPORT_VERSION` (P4-03) |
| `export/markdown.ts` | `boardToMarkdown(state, {exportedAt, includeArchived, revoked?})`: the board as a file for people. Text of a person cannot hide what stands after it: names stay on one line, HTML is shown as text, and a text with a code block that is open, or that readers of Markdown can see differently, becomes a quotation. `oneLine(text)`, `fmtTime(ms)` (UTC) (P4-03) |
| `export/download.ts` | `exportFileName(roomName, at, ext)`, `downloadText(fileName, mime, text)`, which throws `download_failed` (P4-03) |
| `import/plan.ts` | `planImport(state, newId, joined?) → ImportPlan`: the events that build the board again in a fresh room, with new ids; `joined` are the members who are there already; an agent gets a new `tok_` id; the id of a column keeps its first character, and with it the colour; `dryRun(plan, importerName, by?)`: how many of them the new room would ignore. Pure, nothing is sent (P4-09b) |
| `import/move.ts` | `RoomMove(oldSession, {api, create, onProgress})`: `run()` plans, creates the new room, keeps the timer, copies in batches, reads the copy back and compares it, makes sure that this browser has the new owner link, and burns the old room last; every step is done once, and after a `MoveError` (`step`, `changed`) `run()` goes on where it stopped. The old room is not burned when the server has a change that is not in the copy, when a change of this page was refused or replaced a text that the person had not seen, or when the new room is gone or not whole: `changed` is true then, this page has read the newest changes, and `run()` deletes the copy and starts over. `cancel()` ends a run on its way and deletes the new room, but only while the old one is there and no delete of it is without an answer. Both delete a new room only with the seq up to which every event is one of the copy (`ifLastSeq`): when somebody worked in it, it stays, and the error says so once. The last request of a move is a look at the new room, and `cancel()` looks at both rooms before it says that the new one was kept. When the old one is gone and the new one is gone too, or lacks something that this page has, nothing is deleted: `lost` is true, and `run()` finishes the copy or makes another one from what this page holds. The time of the old room is taken over before the copy, before the burn and after it (`timeLost`: the last one did not work; a time that changes right before the burn and that no message told this page of is not known). `run()` and `cancel()` never work at the same time. Until it holds the whole board, the new room's name ends with "(copy not finished)". `created`: the new room and its links; `burnedElsewhere`: another page had burned the old room; `filesRemain`: its files are not deleted yet, and its record stays on this device (P4-09c) |
| `room/create.ts` | `RoomCreator(input).run(createPassword?) → CreatedRoom`: creates a room in steps that are done once, so a retry never makes a second room; `columns` and `memberId` in the input are for a board that moves in; `room`: the id and the owner secret as soon as the server has the room |
| `views/create-password.ts` | `createRoom(creator, onAsk?)`: runs the creator and asks for the room creation password as often as the server wants it; the start page and the move use it |
| `room/timer.ts` | `daysLeft`, `timerLabel`, `shouldWarn`, `warningText` (each `(expiresAt, now)`), `daysChoiceLabel(days)`, `ALLOWED_DAYS`, `DAY_MS`, `HOUR_MS` — the words of the room's timer (P4-02) |
| `room/session.ts` | `RoomSession`: link, key, confirmed `BoardState` + pending re-applied (`state`, `confirmedState`), `lastSeq`, `status`, `pendingCount`, `unsentCount`, `syncError`, `actor`, `send(type, data, eventId?) → SendResult`, `load()`, `receive(env)`, `retrySync()`, `retryPending()`, `start()`, `stop()`, `flush()`, `subscribe((e: SessionEvent) => void)`, `outdated`, `snapshotTooLarge` (the board cannot be compacted, §6.3), `fatalCode` (after a permanent failure `send` refuses), `api` (the client of the room: every view uses it for its requests about the open room, so a `404 room_not_found` to any of them ends the session and shows the page of a room that is gone, P4-04), `whenGone` (while a page burns the room itself: it hears of the burn in place of the board, because the stream can be faster than the answer) and `end(code)` (that page says how it ended: `burned-by-you`, `files-remain` or `room_not_found`), `canEdit(session)` (view role is read-only in the UI). Every event apply runs in one serial chain (`enqueue`), so `lastSeq` never goes back. The changes of others that arrive together are told with one `state` event, when no received event waits any more (`tellState`) or right before `fatal`, because every `state` draws the whole board; what becomes of an own change is told at once (P3-FIX-13). A failed catch-up sets `syncError` and retries by itself (P2-FIX-03a). The session remembers the event at `lastSeq` (`markOf`): it asks for it each time the stream opens (`onOpen`), with every page of a load or catch-up and right before a snapshot upload, and loads the board again when another one stands there, because an older backup was restored (PROTOCOL.md §7). One snapshot loader (`loadSnapshot`) serves the first load and every reload: the newest snapshot, else the one behind it when it cannot be read. An event of an unknown type or `v` starts one `checkFormat` (`GET room info`); when the server's format version is newer, the session becomes `outdated` (event `{kind: "outdated"}`, board note with Reload) and writes no snapshot (P2-FIX-09b). `entryDetail(seq)` returns the `EntryDetail` the session recorded when it applied that event (confirmed or pending), in memory only; events loaded from a snapshot have none (P2-FIX-25). `checkTokens()` asks the server for the active API tokens and `isRevoked(memberId)` says which agent members have none any more (memory only, edit and owner links, P2-FIX-36) The room's timer (P4-02): `expiresAt` and `isUnused` as far as this page knows, `serverNow()` (the time on the server, whatever the clock of the device says), `keepFor(days)`, and `refreshInfo()`, which is room activity and only for a person who comes back |
| `room/change.ts` | `Change` (an own change as `{type, data, seen?}`), `isDone(state, change)`: whether the board already is as an ignored change wanted it, `isRelated(a, b)`: whether two changes name the same thing, so that their order matters, and `replacedTexts` / `seenTexts`: the stored texts a change replaces that its author knew, so that a refused text never replaces one they have not seen; `unseenTexts`: the texts a stored change replaced that its author did not know, which the session gives them in a `replaced` event. The order of the log decides, never a clock (P3-FIX-09) |
| `sync/backoff.ts` | `cryptoRandom()`, `backoffDelay(attempt, random?)` — 1 s → 30 s with jitter (PROTOCOL.md §7) |
| `sync/stream.ts` | `createSseParser(onMessage)`, `EventStream` (reconnect, watchdog, online/offline; `onOpen` tells every connect, `onStatus` only a change of the status), `StreamStatus` |
| `sync/queue.ts` | `PendingQueue`: serial send, idempotent retry, `confirm(id)`, `sendAgain()` (the log was replaced by an older backup), `renew(id, newId)` (send a stored change once more, behind an earlier one), `batch(change)` (several changes of the queue, then one send), `drained()`, `QueueOutcome` |
| `sync/presence.ts` | `encodePresence(key, roomId, p)` / `decodePresence(key, roomId, blob)` (purpose `presence`, null on any error), `OnlineList` (60 s expiry by receipt time, self never expires, self → names → viewers), `PresenceSender` (one post at start, every 20 s while visible, failed post ignored) (P2-17); `answer(people)` posts once for somebody who just came, never more often than the room's share of the limit allows (P3-FIX-11) |
| `device/rooms.ts` | rooms on this device: `listRooms()`, `getRoom()`, `saveRoom()`, `updateRoom()`, `removeRoom()` (these three go into `inStorage` by themselves and answer with a promise; `saveRoomNow`, `updateRoomNow` and `removeRoomNow` are for use inside it), `storageAvailable()`, `roomTitle(name)`, `roleRank()`, `newMemberId()`, `adoptLegacyMemberId()`, `changeRooms(change)` (what the person's list changes here; it notes nothing for the list, unlike the others, P3-20) (localStorage `kanished.rooms.v1`, every access wrapped in try/catch; the stored link holds the room key) |
| `device/merge.ts` | `mergeMyBoards(a, b)`: the merge of two lists of a person (PROTOCOL.md §9.4), pure, without a clock; the same content always gives the same JSON text (P3-16); `buildBoard(r, k, value, unknown?)` makes an entry from a value for each link, the member and the name, for the merge and for `code-rules.ts` |
| `device/ai.ts` | the person's AI apps (PROTOCOL.md §9.6, P3-19): `listAiApps()` (with the return address of an app that signed in, P3-08c), `readAiApp(id)`, `connectAiApp({name, address?, boards})`, `setAiBoard(id, roomId, access)`, `setAiRights`, `removeAiBoard`, `newAiAppToken(id)`, `disconnectAiApp(id, api?, remove?)` (`remove` when this browser cannot manage the app any more and the person takes it off the page), `aiTokenShown(id)` (call it when a new token is on screen), `finishAiSteps(api?, end?)` (call it when the page opens and when the connection is back; `end` when the person asked to end the access that `left` named), `hasAiSteps()`, `forgetAiLeft(left)`, `leftOpen()` (the boards that `left` names, read again), `finishForList(api)` (after a sync: new secrets and unfinished disconnects, P3-20), `openToApps(api, ai, here)` (the boards that the apps of a list open, before a code is entered, P3-20), `mayAllow(room)`, `mayEnd(roomId)` (whether this browser has a link that can end a token of the board), `appsOn(roomId)` (the names of the connected apps that have a board, as far as this browser knows), `watchAiApps(changed)`. Nothing throws: every result is `ok` or a failure with a text, `unsure` says that the answer to a change got lost, and `left` names the boards that could not be closed. A secret that does not work here is looked for in the person's list before the page says that this browser cannot manage the app (P3-20) |
| `device/ai-store.ts` | what `device/ai.ts` keeps in localStorage `kanished.ai.v1`: the connections, the boards last seen and the steps that are not finished. `planNewSecrets(connections)` notes before a new personal code that each gets a new secret; `stepsForList(only)` are the steps other browsers wait to see; `takeSecret(id, secret, mine)` ends one when the server has the new secret, `dropNewSecrets()` forgets those of a new code that is given up or refused, and `keepNewSecrets()` marks those of a code that is in use now, so that they stay. At most 20 connected apps; the oldest disconnected ones make room, but not one that the person's list still has as connected (P3-19, P3-20) |
| `device/errors.ts` | `DeviceError`: a failure of an operation on what this browser keeps, as a code of `api/messages.ts`; `orThrow(code, work)` and `orElse(other, read)` for work with the storage that can fail; it imports nothing (P3-20) |
| `device/run.ts` | how the operations of `ai.ts` and `my-boards.ts` run: `oneAtATime(name, busy, work)` (one lock per name across tabs; who needs both takes `kanished.ai` first), `inStorage(work)` (the short innermost lock for every change of the rooms, the code and the AI apps, D-037; the change begins when this tab sees the last one of the other tabs, D-044), `retry` and `Again` (a write once more after a conflict or a lost answer), `refused(err)` (surely not done), `failure(err)`, `codeOf(err)`, `quietly(work)` (P3-20) |
| `device/code.ts` | what this browser keeps of the personal code in localStorage `kanished.code.v1` (PROTOCOL.md §9.5): `readCode()`, `changeCode(change)`, `forgetCode()`, `useOf(store)` (`off`, `pending`, `on`, `ended`), `staysHere(id)`, `noteChange()`, the random `id` of the list in the store, and `noteRoom(before, after, byLink)`, which `rooms.ts` calls before it writes a room (P3-20) |
| `device/code-rules.ts` | pure rules between the rooms of a device and the list: `noteInto`, `applyTodo`, `missing`, `doubts` and `ownDoubts` (the links to ask the server about), `settleRooms`, `sendingOf` and `afterLost` (what this browser sent, when the answer got lost), `joinCopy` (this browser's copy with the server's list), `joinAi`, `compareForCode`, `isShared`, `linkInUse`, `otherLink` and `takeLink` (another link that a list has for a room, and giving it to the room); in doubt a board stays (P3-20) |
| `device/code-sync.ts` | `syncList(api)`: read, merge, add this device's changes, write, let the rooms follow; it also makes the first list and puts it under a new code, and it offers the list the view link of this device when the join link in the list is refused. `linkFromList(failed)`: another link for a board whose own one was refused. `removeFailed(failed)`: "Remove from this device" on the page of such a link; when the list has another link, only the record of this device goes; `hasOtherLink(failed)` says before which of the two it will be (P3-21). `isBetter(api, room, link)`: asks the server whether another link is better than the one of the room. `hasApp(api, id)`: whether the list has an AI app that this device keeps for itself. `aliveApps(api, list, apps)`: the AI apps without those that ended although a full list does not say so (P3-20). `remindOfOwnerKeys(store)`: the reminder to save the owner key comes back once for the boards of a list that this browser stops using (P3-21) |
| `device/my-boards.ts` | the operations of the personal code for the views, and nothing below them: `codeState()` (its `onlyHere` has all boards that stay here, for a page with many; its `id` names the list that the page shows, its `problem` why the last sync failed, that a deletion got no answer, or why a first code came to nothing), `shownCode()` (after the list has ended: the code that the person had not saved), `sentCode()` (a new code that is not confirmed), `boardKept(roomId)`, `isOnlyHere(roomId)`, `watchMyBoards(changed)`, `createCode()`, `markCodeSaved(id)`, `prepareNewCode()` and `useNewCode(made)` (`made` names the list and the code that it replaces; nothing is kept of one that was not sent), `lookUpCode(typed)`, `useCode(found, {evenUnsent})`, `copyBoards(found)` (with the number of boards that were added or got a better link), `joinDeviceBoards(shown)` (the state that was on screen: only what it named joins), `syncMyBoards()`, `stopCode(id, {evenUnsent})`, `deleteList(id)`, which syncs first and says with `gone` that the server had no list for the code (`useCode` and `stopCode` return as `used` the code that opened the list at the moment when this browser forgot it, nothing when a new one still waited or the list had ended; with another `id` than the one in use these three and `markCodeSaved` change nothing: `code_changed`), and `startMyBoards()`, which `main.ts` calls once. No function throws (P3-20) |
| `ui/dom.ts` | `h(tag, attrs, ...children)` helper (`attrs` as plain text is the class; textContent only; a button gets `type="button"` unless another type is given), `textButton(text, look, click, key?, label?)`, `clear(el)`, `nextId(name)` — an id for a label or a description, never the same twice |
| `ui/media.ts` | `PHONE_QUERY` — `(max-width: 640px)`, the breakpoint app.css uses; `isPhoneLayout()` — false when the browser has no `matchMedia`; `onLayoutChange(cb)` — calls back when the layout flips, returns the unsubscribe (P2-19b); `mediaMatches(query)` — any other question, false without an answer; `hasTouchKeyboard()` — a field does not take the focus by itself where that opens a keyboard over the page (P2-FIX-50) |
| `ui/avatar.ts` | `initials(name)`, `renderAvatar(label, memberId)` — initials badge, "AI" for the `ai` member, no images |
| `ui/copy.ts` | `copyText(text, copied, byHand)` — copies, and says when the browser does not allow it; `text` can be a promise (P3-FIX-09); `copyHint(what?)` — how to copy a selected link or code by hand, for a touch screen or a keyboard; `showCopied(button, label)` — "Copied" for two seconds (P2-FIX-54) |
| `ui/qr-toggle.ts` | `qrToggle(className, text, label, {note?, shown?}) → {button, box}` (`text` can be a function that asks for it each time, `label` names the picture for a screen reader) — "Show QR code" and the place of the code, for Share, the owner key and the personal code (P3-21) |
| `ui/form.ts` | `submitForm(look, submit, ...children)`, `textField(id, label, attrs)` (label, field and error line), `say(el, text)` — the forms of the start page, the join page and the dialogs (P3-FIX-08) |
| `ui/text.ts` | `checkText(...)` — trim, length and required, in plain words; `countWords(n, noun)` ("1 card", "2 cards"), `capital(word)` |
| `ui/board-dom.ts` | `cardIdOf(el)`, `columnIdOf(el)`, `columnsOf(board)` — what a tile and a column in the page stand for, for drag and drop and the motion (P3-FIX-08) |
| `ui/keys.ts` | `onEnter(field, submit, when?)`, `onEscape(el, leave, when?)` — the two keys of a form (P3-21). `withoutShift` and `withCtrl` say which Enter submits a text box of several lines |
| `ui/label-chip.ts` | `renderLabelChip(label)` — coloured pill, `data-color` picks the theme tokens; the name is always shown |
| `ui/focus-keep.ts` | `captureFocus(container)`, `restoreFocus(container, snap)`, `captureScroll(el)` (the scroll position of a container that is rebuilt, P2-FIX-35), `rebuilding(fn)`, `isRebuilding()`, `byFocusKey(key, root?)` (the control with this `data-focus-key`), `refocus(el, key)`, `focusOr(el, fallback)` (the focus for a control the layout may hide, P2-FIX-53) — edit-safe full re-renders: focus, caret, selection direction and scroll come back after a rebuild, and a blur a rebuild causes is ignored (P2-FIX-04a, D-027) |
| `ui/render-hold.ts` | `renderHold(container, render, {press?}) → RenderHold` (`skip()`, `hold(reason)`, `release(reason)`, `destroy()`) — puts a view's rebuild off while an input method converts text in it, a date is being typed (`holdPanel` / `releasePanel` in `views/card/panel-host.ts`) or, with `press`, a pressed button waits for its click, and runs it once right after. The board's columns are held the same way: a pressed card stays until the drag begins, which then holds the board itself, or the press ends (P3-FIX-13). A press whose release the page never hears of (the open list of a select, another window) ends with the next sign that it is over |
| `ui/ime.ts` | `installImeGuard(window)`, `isImeKey(ev)` — keeps the Enter and the Escape of an input method's conversion away from every handler of the app; installed once in `main.ts` |
| `ui/states.ts` | `renderLoading`, `renderError(err, onRetry)`, `renderEmpty(text)`, `renderOfflineBanner(pendingCount?)`, `watchOnline(cb)` |
| `ui/dialog.ts` | `openDialog(title, body, initialFocus, onEscape)`, `askDialog({title, content, answers, start})` (a question with any answers), `confirmDialog`, `promptDialog`, `openField` (the dialog with one field behind it, P3-FIX-08; `danger` for the look of its button, `first` for what has the focus in place of the field), `closeAllDialogs()`, `closeDialogsOf(panel)` (accessible, stacked on top of each other, focus trap with `select`/`textarea`, Escape closes the top one, focus return; no `window.confirm`) (P2-FIX-05); the one dialog rule: the top dialog keeps the focus, Escape and Tab are handled on the document in the capture phase, `initialFocus` is an element or a function, a dialog goes with the drawer it was opened from, a `danger` confirm starts on Cancel (P2-FIX-32); `confirmDialog` takes `cancelLabel` for a question whose safe way has its own words ("Go back to the token", P3-FIX-03) |
| `ui/panels.ts` | `registerPanel(close)`, `closeAllPanels()`, `isTopPanel(panel)`, `topPanel()` — the card panel and the side panels live on `document.body`, register themselves, and only the last one in the document answers Escape (P2-FIX-05); a side panel is matched by the frame's class `.side-panel` (P2-FIX-29) |
| `ui/side-panel.ts` | `renderSidePanel(opts)` — the frame of People, Labels, Archived and Activity: the aside and its heading, Escape for the top panel, focus keeping and the close; a view supplies only its body (P2-FIX-13). The frame opens the aside as a modal drawer (`ui/drawer.ts`). Only one side panel is open: the frame closes the open one before it builds the next (P2-FIX-29) |
| `ui/layers.ts` | The open layers in the history of the browser (D-038): `addLayer(close)` for a drawer, a dialog or a menu that opened, `onPage(then)` for every change of the address, `leavePage()` for one step back from the page. Back closes the layer on top; a step between layers never reaches the router (P3-FIX-12) |
| `ui/tab-stops.ts` | `tabStops(root)`, `keepTab(ev, root, always)` — which controls the Tab key reaches and how it stays in a dialog or a drawer, for `ui/dialog.ts` and `ui/drawer.ts` (P4-FIX-01) |
| `ui/drawer.ts` | `openDrawer(panel, close)` — makes a side panel or the card panel a modal drawer: puts it into `document.body` with its backdrop under it, makes everything under the top drawer `inert`, keeps Tab inside it, closes it on a backdrop click with the drawer's own close, and registers it with `ui/panels.ts`. The drawers form a stack (a card on Archived) (P2-FIX-30) |
| `ui/motion.ts` | `captureBoard(board)`, `playBoard(board, from, dropped)`, `finishBoardMotion()` — cards and columns glide from where they were to where a rebuild puts them; `leave(el, exit)` — removes an overlay at once and shows a dead copy on its way out; a rebuild in the middle of a movement goes on per card, where its place is still the same (P2-FIX-50); `celebrate(root)`; `prefersReducedMotion()`, `canAnimate()`. Decoration only: nothing waits for it (P2-FIX-49, D-031) |
| `ui/press.ts` | `afterPress()` — resolves when a press that is going on has had its click: a question that opens on the blur of a field waits for it (P2-FIX-50) |
| `ui/sheet-drag.ts` | `enableSheetDrag(sheet, {isHandle, close})` — a finger on the top bar pulls a phone sheet down and closes it; used by `ui/drawer.ts` and by the sheet menus of `ui/menu.ts` (P2-FIX-50) |
| `ui/announce.ts` | `announce(text)` — one polite, visually hidden live region for screen-reader announcements (P2-16) |
| `ui/svg.ts` | `svg(tag, attrs, ...children)` — the one way to make an SVG element, for the icons, the mark and the QR code (P3-08c) |
| `ui/icon.ts` | `renderIcon(name)` — the small line icons as inline SVG built node by node: the tile badges (checklist, comment, link, blocked) the icons of the header and its menus (P2-FIX-39) and those of a checklist item's menu and of the card's footer (P2-FIX-40); decorative, in the text colour and at the text size (P2-FIX-34). `renderDot(kind)`: the small dot before a state |
| `ui/menu.ts` | `openMenu(anchor, items, options?)`, `closeMenu()`, `moreButton(look, label, key)` (the button "⋯" that opens one), `menuHead(name)` — the one popover menu (`role="menu"`, one at a time): arrow keys, Home, End, Escape and a click outside; an item can be a checkbox or a radio (`checked`, `radio`) and can carry an `icon`, a `meta` text at its right, a `dot`, a `separator` before it, `current` for the page on screen and a `side` button beside it; the options give the menu a `label` (its accessible name), a `head` line that is no item, `align: "end"` and `sheet: true`, which makes it a sheet at the bottom of a phone's screen over a scrim (P2-FIX-39); a layout change closes the menu, and `fallbackFocus` takes the focus when the anchor is hidden then (P2-FIX-53); `placeMenu(menu, anchor, …)` keeps every menu inside the window, and `watchMenu(…)` answers the keys and a press beside it, also for those of `views/filter-bar.ts` (P2-FIX-50); a menu without room under its anchor opens above it, and the class `menu-solid` makes it a solid surface for a menu over a drawer (P2-FIX-40) |
| `ui/toast.ts` | `showToast({text, action?, ms?, alert?})`, `closeToast(text?)` (with a text only the toast that says it), `showRefusal(text)` (an alert toast) — one short line at the bottom of the page with at most one action, gone after 6 s (the time stops under the pointer or with the focus in it), spoken once through `ui/announce.ts`; never inert under a drawer (P2-FIX-34) |
| `ui/time.ts` | `formatRelative(ms, now)`, `formatDate(ms)`, `formatDateTime(ms)` — pure, no locale APIs |
| `views/*.ts` | `start.ts`, `room.ts` (`openRoom`, `showCreatedRoom` — link from fragment or device record, then the join prompt for edit/owner, which follows the stream too: a link reset meanwhile shows its page; a view link opened on a device that remembers the join link asks the server once whether that one still works, and replaces it when it was reset; `leaveRoom(root)` stops the session, closes its panels and every dialog of the page, and an open that finishes after it gives up — P2-FIX-05; `holdRoom(root)` keeps a room with something unsaved when the browser steps out of it, until the board's question is answered), `board.ts`, `header.ts` (`renderBoardHeader(session, {navigate, device, presence, actions, timer?, onOwnerKeySaved?}) → BoardHeader`: the top bar — Rooms, name, role, the "Key not saved" chip (gone as soon as the personal code keeps the key: `board.ts` follows `watchMyBoards`, P3-21), `saveSlot`, the AI connector state, the avatar stack, Share and the Room menu; `HeaderActions` are what the menu's items do (people, labels, archived, activity, tokens, and on a phone `filters` with `open`/`count`/`sort`/`setSort`), `ownerKey` gives the chip and "Save owner key"; `tabsSlot` takes the phone's column tabs as the bar's second row, `menuButton()` is the menu's button in the current layout, `export` is there for every role, `keep`, `move` and `burn` for the owner only, `refresh()` redraws the chip and the phone's dot, `relayout()` switches between the two layouts, P2-FIX-39), `share.ts` (`shareLinks`, `openShareDialog` — the owner's Reset link per row and its retry/reload states, P2-18; the stored link version is read again before the question, and tokens the old link made while it was open are named after the reset; the question also names the web AI apps that stay connected, P3-19; `LinkResets`, one per session, keeps an unfinished reset and the tokens still to revoke when a row is rebuilt or the dialog closes, in memory only; Try again waits like the Reset buttons while a question is prepared or open; `linkControls(what, link, {key?, fresh?, row?})` builds the field, Copy and QR code of one link, for the page after a move too, P4-09c; the last known links show after 250 ms without an answer, and a late answer replaces them, but not under a question or a reset), `link-replaced.ts` (`renderLinkReplaced` — "This link was replaced" with "Remove from this device", P2-18; `removeLabel` for a board that would leave the person's list, P3-21), `owner-key.ts` (`openOwnerKeyDialog`, `roomKeyJson` v2, `shouldShowOwnerKeyReminder(role, device, dismissed, kept)`, `codeOffer(roomId)` — the dialog offers the personal code first where the code would keep this key, P3-21), `device-rooms.ts` (`renderDeviceRooms(container, {now, navigate, onChanged?})` — the list on the start page, "My boards" with a code in use, and the ways to save, enter and see the code; it follows `watchMyBoards`, P3-21), `remove-room.ts` (`askRemoveRoom(room, isHere)`, `onlyHere(state?)` — the question before a board leaves this browser or every device, P3-21), `card-panel.ts`, `join.ts` (`renderJoin`), `tokens.ts` (P3; `renderTokensView` returns a `TokensView`: the cleanup with `leave(then?)` and `holdsToken()`, so that every way out asks while a new token is on screen, P3-FIX-03), `ai-access.ts` (P3-19; `renderAiAccess(session, {onStep, onChanged, onCode?}) → AiAccessView`: the first part of that page — the question which AI app to connect, the connected ones with a list box per board, the form that connects one with a token, and the new token; `onStep` hides the rest of the page while a step is open, `holds()` and `giveUp()` join the page's own `leave`; every request goes through `device/ai.ts`; it follows `watchMyBoards` and draws again when the apps or the use of a code changed, P3-21), `ai-ways.ts` (P3-FIX-10; `renderAiWays`: the question and only the steps for the chosen app, the simplest way first; without a board of one's own only the private way), `ai-boards.ts` (P3-08c; the boards an AI app may use, for `ai-access.ts` and the page an AI app sends a person to: `aiRooms`, `boardPicker` — a list box per board and the mixing warning —, and `connectForm` — the list, the error line, Connect, Cancel and the lock; the page's `ask()` is a last question, its `send()` does the work), `consent.ts` (P3-08c; `renderConsent(root, {navigate, query, leave, api?})`: the page `/oauth/authorize`, one face at a time — who asks and the boards, the same boards again, no board, a link that does not work, the end; the token stays in one variable until the consent was answered), `ai-asker.ts` (P3-08c; `askerOf(address)` — host, known or not, a program on this device or not, null for an address the browser cannot open —, `addressName(asker)` — the name under which an unknown app is saved —, `plainName(name, max)`), `token-once.ts` (`renderTokenOnce` — the "Copy your token now" panel for local tokens and AI apps; `wipe()` empties every place that held the token), `snippets.ts` (`signInSnippet`, `localSnippet`, `aiSnippets`: the setup blocks for signing in, for the bridge and for a token — a title, the text to copy, and optional steps and Copy label), … |
| `views/error-page.ts` | `renderErrorPage({title, text, onRetry?, actions?, onBack?, className?, keepFocus?})` — the one layout of every page that cannot open what was asked for (`.problem-page`: the Kanished name, a heading, one sentence, the actions; "Try again" only with `onRetry`, "Back to start" with `onBack`; the first action takes the focus, unless `keepFocus`). `roomProblem(code)` gives the heading, the sentence and whether a retry can help for an error code (`bad_link`, `no_key`, `key_mismatch` and `unauthorized` stay as they are: no retry); `renderRoomProblem(code, {onRetry?, actions?, onBack})` is the page for it; for `no_key`, `room.ts` adds "Enter my code" when no code is in use (P3-21). Used by `room.ts` (a room that cannot be opened), `board.ts` (a fatal session event), `link-replaced.ts` and `burned.ts` (with "Remove from this device") and `not-found.ts` (P2-FIX-37). `canEncrypt()` and `renderInsecurePage()`: a page opened without HTTPS has no WebCrypto, so the router shows this page in place of the whole app. `renderBrandLine()`: the line with the mark and the name, also above the pages of the code and of a sign-in |
| `views/burned.ts` | `renderBurned(root, {reason, roomId, onBack})` — the page of a room that is deleted, `reason` is `burned-by-you`, `files-remain`, `gone` or `not-found` (a link of a room that this device never had, so it can have a mistake). It sends nothing to the server. "Remove from this device" ("Remove from my boards" when the personal code keeps the list) is there only when the browser holds the room. It asks first (`askRemoveRoom` with `gone`) when the room leaves every device or takes an owner key with it that is not saved, because the operator can bring a room back from a backup; not after `burned-by-you` (P4-04) |
| `views/room-closed.ts` | `renderRoomClosed(root, {code, link, roomName?, navigate, leave?, onRetry})` — the page of a room that does not open or closed, for `room.ts` and `board.ts`: `room_not_found` shows the page of `burned.ts`; a `401` shows "This link was replaced" with "Remove from this device" only when the device record holds the link that failed (P2-18), also at the click: a link that came from the person's list meanwhile opens the board (P3-20); when it holds another link, the page offers "Open the saved room" and the record stays. Over a room that was open it looks in the person's list in the background, and offers the same when a link there works (P3-20). When the board would leave the list on every device, the button says "Remove from my boards" and asks first (P3-21). When texts were not saved, `board.ts` shows them below this page, puts the focus into the first one, and gives `leave` of its `LeaveGuard`, so every button here asks as on the board before it does anything (P3-FIX-13). A `GoneCode` of the session (`burned-by-you`, `files-remain`) goes to `burned.ts` as it is (P4-04) |
| `views/unsaved-text.ts` | Typed text that is not on the board: `placeBack(session, change, forms)` returns the text of a refused change to the draft of its card field or to the board's form (`{kept, left}`), with the stored text its author knew as the base (`seen` of the change, `room/change.ts`), `changeTexts(state, change)` lists the texts of a change, `renderUnsavedTexts(texts, title?)` shows texts without a field, each with a Copy button, `cardDrafts(session)` lists the unsaved text of every card, `takeLostDrafts(session, before)` hands out once what was typed into a card, a comment or a checklist item that is gone, with a sentence that says what is gone (P3-FIX-09). In memory only |
| `views/page-address.ts` | The page inside a room: `RoomPage` (`"board"`, `"tokens"`), `pageOfPath`, `roomPath`, and `PageAddress` (`current()`, `show(page)`, `onChange(listener)`). `historyAddress(roomId)` is the browser's address: `show("tokens")` adds a history entry at `/r/<roomId>/tokens` and carries the part after `#` along unchanged, `show("board")` goes one step back from such an entry (else it replaces the address), and `changed()` is called by `room.ts` when the browser moved in its history while the room stayed open. A test uses `memoryAddress()` of `testutil/fakes.ts`, which has no history. `board.ts` follows the address and never calls `history` itself (P3-FIX-03) |
| `views/card/*.ts` | the card-panel section pattern (P2-06): `context.ts` (`CardSectionContext`, `buildSectionContext`, `renderSection`, `cardSection(name)`), one file per section; `send.ts` (`sectionSender()` — sends the changes of a section and keeps the message of a refused one, P3-21; `draftField(ctx, field, tag, attrs)`, a field whose text is kept as a draft), `picker.ts` (`sectionPicker(name, parts, first)` — the button and the list of checkboxes of assignees and labels, P3-21); `panel-host.ts` (`PanelHost`, `setPanelHost`, `onPanelClose`, `rerenderPanel`, `holdPanel`, `openLabelManager` — the one host the sections register with; `isShownCard(cardId)`, which everything asks that writes kept state after a wait; `focusAfterRender(...keys)` and `applyPendingFocus(panel)` give the focus to the button that opened an editor once the editor is gone, P2-FIX-31), `drafts.ts` (`getDraft`, `setDraft`, `clearDraft`, `clearCardDrafts`, `draftFields`, `getDraftBase`, `renderDraftNote` — unsaved text per card and field with the stored text it was typed over, in memory on the session object only, P2-FIX-31), `overwrite.ts` (`TextEdit`, `followStored`, `wouldOverwrite`, `missesDraft`, `askOverwrite`, `renderChangedNote`, `inEditorNote` — a stored text that someone else changes while it is open in an editor, also used by the column rename), `editor.ts` (`textEditor`, `openEdit`, `entryEditor` — the one text editor of the title, the description, a checklist item and a comment, P3-FIX-08), `assignees.ts` (`renderAssigneesSection`, checkbox picker), `checklist.ts` (`renderChecklistSection` — an item is its tick box, its text and one `⋯` button whose menu holds Edit, Move up, Move down and Delete, P2-FIX-40), `comments.ts` (`renderCommentsSection(ctx, now)`), `dates.ts` (`renderPriorityDatesSection(ctx, today)` — priority select and start/due date inputs, text-only on view links, P2-10; the three fields are one row, `.date-fields` > `.date-field`, each with its label above and its error below, P2-FIX-40; `unsavedDates()` lists the dates that stand in their field unsaved, for the board's `LeaveGuard`), `links.ts` (`renderLinksSection` — safe anchors plus the add form, P2-11), `dependencies.ts` (`renderDependenciesSection` — blocker list, add-blocker picker with cycle-refusing options, Blocks list, P2-12), `history.ts` (`renderHistorySection(ctx, now)` — plain sentences newest first, "Show all (N)", P2-15; what changed from the session's `entryDetail`, P2-FIX-25) |
| `views/room-timer.ts` | `renderRoomTimer(session, extend?)` → `{label, banner, update}` — the line “Deleted in 23 days if unused” for the header and the banner with “Export now” (sends the event `kanished:export` on `document`) and “Extend”; `openKeepDialog(session, onClosed)` — the owner's choice of the limit (P4-02) |
| `views/export.ts` | `openExportDialog(session, {now?, onDone?})` — “Export this room”: the Markdown file and the JSON file, made from `session.state` without a request, one for each press, because a browser can keep back the second of two; `onDone(exported)` runs once when it is gone. `fileButton(session, kind, label, error, …)` is one such button, for the move too. The board opens it from the Room menu and on the event `kanished:export` (P4-03) |
| `views/burn.ts` | `openBurnDialog(session, warning?)` — “Burn this room?”, owner only: one dialog with the export and the typed name of the room. `warning` is what else is lost: a token that is shown only once. Quotation marks, dashes, spaces and signs that nobody sees count as what a keyboard gives. After a lost answer it asks for the room and calls it burned only when it is gone; a room that goes within the next minute, before the connection is back, was burned by this request too. After a burn the room leaves this browser and the person's list, and `session.end` shows the page of `burned.ts`; with `files-remain` the record stays, because the room can come back (P4-04) |
| `views/move.ts` | `openMoveDialog(session, {unsaved, warning?, isHere, onMoved})` — “Move to a fresh room?”, owner only: the question with what is copied and what is lost, the JSON export, then the progress of `import/move.ts` in a dialog that only “Cancel move”, Escape or Back ends. After a failure it offers what `MoveError` allows: Try again or Copy again, and the new room with its links once the copy is whole, which opens only when it is still there; when it is `lost`, Finish the copy and an export, which a toast offers when the person has left the board. `session.whenGone` keeps the old board until the move says how it ended. `onMoved(created, page?)` (`room.ts`) puts the page with the three new links in the place and the address of the old room (P4-09c) |
| `views/members.ts` | `renderMembersPanel(session, {onClose, presence?})` — the People side panel (live; an agent whose token was revoked is listed last with "(revoked)", P2-FIX-36; with `presence` every member who is online carries "Online" and a visitor with a view link has a row of its own, P2-FIX-39), `memberIdsSorted(session)` — the People order reused by the assignee picker |
| `views/labels.ts` | `renderLabelManager(session, {onClose, cardId?})` — the room label set (live): create, rename, recolour, delete; opened from a card, a new label goes on that card too (P3-FIX-11); one colour control (`colourDots`) for a new label and for an existing one (P2-FIX-36) |
| `views/archived.ts` | `renderArchivedPanel(session, {openCard, onClose})` — the archived cards (live): search, Restore after the limit confirm, Delete with confirm (P2-13) |
| `views/archive-undo.ts` | `archiveCard(session, cardId, save, done?)` — archives a card from the tile menu or the card panel and shows the "Card archived" toast with Undo; Undo is the Archived panel's `restoreCard` (same limit question), a refusal shows as an alert toast (P2-FIX-34). It then puts the card back under the one it was under, when that one is still in the column, and only then focuses the tile, so that a long column scrolls to it; Restore in the Archived panel puts a card at the bottom (P3-FIX-13) |
| `views/column-limit.ts` | `confirmColumnLimit(state, columnId, movingCardId?)` — the "Column is full" confirm before add/move/restore, `confirmRestore(session, columnId)` — the same before a restore, asked again when the card would go to another column by then (P2-FIX-58), `promptColumnLimit(session, columnId)` — the "Set card limit…" prompt sending `column.updated` (P2-13), `saysOtherColumn(session, columnId, title, undone?)` — says that the column a person chose by its name is gone or renamed (P2-FIX-58) |
| `views/activity.ts` | `renderActivityPanel(session, {openCard, onClose, now})` — the owner-only room activity log (live, paged by 50, card titles as buttons, P2-15) |
| `views/code-text.ts` | how a text is read as a personal code (P3-21): `readTyped(text)` (pure; with the message for the person), `readLoose(text)` (the characters alone, for the line under the field), `isPersonalCode(text)`; also for the start page |
| `views/code-field.ts` | the field for a personal code (P3-21): `renderCodeField()` (the label, the field, the code as it is read, a counter and the error line; it never changes the typed text), `codeGroups(code)` (groups of 4 with a line break only between them) |
| `views/my-boards.ts` | `renderMyBoards(root, {navigate, link})` — the page `/my-boards` (P3-21): the field for a code, what a link with a code opens, the two questions, and "Your personal code" with a new code, another code, stop and delete. The first face follows `codeState()`; a question stays until it is answered; every operation gets the `id` that was on screen. `LINK_SEEN` stands in place of the code of a link whose `#` was escaped, so that the server saw it |
| `views/save-code.ts` | the dialogs with a code on screen (P3-21): `openSaveCode({onClosed?})` makes the first code when there is none and shows it only when the server has the list; `openNewCode()` shows the code that is to take the place of the one in use, without a QR code, and sends it when the person has saved it; after the password manager or copying by hand the person says so first. `onlyHereText(onlyHere)` says how much of this browser is not in the list |
| `views/code-notice.ts` | `codeNotice(text, ...buttons)` and `renderCodeProblem(problem)`: why the list was not brought up to date, with "Try again" or "Reload"; `renderCodeSaving(problem)` for a first code that the server has not confirmed; for the start page and the page of the code (P3-21) |
| `views/move-dialog.ts` | `openMoveDialog(session, cardId)` — the "Move to…" dialog: column and position selects, the full-column confirm, announcements (P2-16) |
| `views/quick-move.ts` | `columnChoices(session, cardId)`, `moveToColumn(session, cardId, columnId)` — the one-tap move to the end of a column behind the column button of the card and the phone card menu; asks at a full column like the dialog does (P2-FIX-50) |
| `views/column-tabs.ts` | `renderColumnTabs(state, {scrollTo, counts?, canAdd?, onActive?}) → {el, setActive(columnId), headFor(columnId), heading(), watch(container)}` — the phone layout's column switcher, the second row of the header's bar: one button per column with its visible card count and the tick of a done column, `aria-current` on the column in view; `onActive` tells the board which column the menu at the end of the row belongs to; `headFor` keeps the mark on the tapped column while the board slides past others, and a rebuilt row goes on to `heading()` (P2-FIX-50); `watch` follows the scroll position with an `IntersectionObserver` (threshold 0.6), and returns the cleanup (P2-19b, P2-FIX-39) |
| `views/filter-bar.ts` | `renderFilterBar(session, {initial, onChange, visibleCount, fallbackFocus}) → {el, update(state), openSheet(returnFocus), activeCount(), setSort(sort)}` — the filter bar: debounced text search, assignee/label/priority checkbox menus, due/blocked radios, sort select, Clear filters, "Showing N of M cards" or "No cards match" (P2-14); on a phone the bar has no row of its own: the header's menu opens the full-screen sheet (`openSheet`, a drawer with every choice as a chip and a button that says how many cards show) and sets the order (`setSort`), and the bar shows only its status line with Edit and Clear while a filter is on (P2-19b, P2-FIX-39, P2-FIX-53); `destroy()` detaches its layout listener |
| `views/online.ts` | `watchPresence(session, {now}) → Presence` (`people()`, `isOnline(memberId)`, `offline()`, `subscribe`, `destroy()`) — decodes presence events once for the whole board: names from the state, then the payload, then "Viewer"; a 10 s interval drops expired entries (P2-17); somebody new in the list gets an answer through `session.answerPresence` (P3-FIX-11). `renderAvatarStack(session, presence, {onOpen}) → {el, destroy()}` — the header's stacked avatars: a dot on who is online, the accessible name "People: N members, M online: …", the same names in a tip under the pointer and under the keyboard focus (Escape hides it), a click opens People (FR-LINK-06, P2-FIX-39). `onlineLabel(person)`, `countWords(n, noun)` |
| `views/card/labels.ts` | `renderLabelsSection(ctx)` — chips, the checkbox picker, the manager link (P2-09) |
| `router.ts` | `/` → start, `/my-boards` → the personal code (the code of a link leaves the address and its history entry before anything else runs, also without HTTPS, and goes to the view as an argument only, P3-21), `/r/<roomId>` and `/r/<roomId>/tokens` → room (link from the fragment, else the device record; the page inside the room is a part of the path, P3-FIX-03), `/oauth/authorize` → the sign-in of an AI app (`consent.ts`, P3-08c); it is left with `location.replace` |

## 5. Error handling

- Go functions return errors; HTTP handlers map them to `httpx.WriteError` with a stable code.
- A recover middleware turns panics into 500 `internal`; the server keeps running.
- The web app maps every error code to plain words and a retry path.

## 6. Storage

- `/data/rooms/<roomId>.db` — one SQLite file per room, WAL mode (Phase 1). A new room is written as
  `<roomId>.db.new` and gets its name when it is complete. Files with that ending are left over from a server
  that was killed; the next start removes them.
- `/data/restore/` — what a restore puts aside (README "Restore a backup"). The server never reads it, but `store.Open` refuses
  to start while `restore/unfinished` exists.
- `/data/instance.db` — the sealed records of AI connections and personal
  lists and the hashes of retired codes (PROTOCOL.md §6.6). They hold no room id, name, address or exact
  time, and the server has no key to them. A damaged file, or one of a newer version, is never changed or
  replaced: the server logs it and serves the boards without it (D-033). It holds nothing about AI apps that
  registered: their client id contains the registration (D-017). For an app that signed in it holds one key and
  one number per AI connection, which open nothing without the app's token (D-036). Version 2 of the file added
  these two columns.
- The daily counters of new rooms and new sealed records and the rate-limit buckets stay **in memory** and reset on
  restart; client IPs are never written to disk.
- Never destructive migrations; each room file stores its schema version.

## 7. Networking

- Plain HTTP on `KANISHED_ADDR` behind a TLS reverse proxy. Client IP from `X-Forwarded-For` only
  when the peer is in `KANISHED_TRUSTED_PROXIES`.
- Server timeouts: ReadHeader 5 s, Read 30 s, Idle 120 s. No write timeout for a whole response
  (SSE); `statusWriter` sets a deadline of 30 s for every 32 KiB of any response instead.
- Bounds on memory, streams and connections: DECISIONS.md D-030 (`internal/server/memory.go`,
  `stream.go`, `listener.go`, `internal/room`, `internal/store/openrooms.go`).
- The web app's files carry an ETag (`304` when unchanged) and are sent gzipped when the browser
  accepts it; both are prepared at start (`internal/server/static.go`).
- The routes of the API are registered with `Server.api` (`internal/server/routes.go`), which knows the methods
  of every path and answers `405` for the others.
- Optional second listener for metrics: `KANISHED_METRICS_ADDR` serves only `GET /metrics`, with the timeouts and
  the header limit of the public one, a write timeout and at most 16 connections (`internal/server/metrics.go`).
  A metric never has a label with a value from a request, a room or a client. The public listener answers `404`
  for `/metrics`. When the address cannot be used, the server does not start.
- The server makes no outgoing connections (`scripts/check.sh` looks for them).

## 8. Security and privacy

- Secrets at runtime: access-secret hashes in room files; room keys never readable on the server (except
  in memory while it answers a call of an AI connection).
- Security headers on every response (CSP `default-src 'self'`, no referrer, no framing, no use by other sites), and
  `Strict-Transport-Security` when a trusted proxy says that the client came over https
  (`internal/server/headers.go`, D-040).
- Logs: CONVENTIONS.md §Logging.

## 9. Concurrency

- One goroutine per request (net/http). Each open room has one writer lock; events are appended in
  order under it. Idle rooms are closed, and at most 50 stay open (D-030). A request for a room that
  is being closed waits for the end of that, outside the store's lock (`lockRoom`).
  SSE subscribers per room get events through a channel.
- `DeleteRoom` takes the room out of the store and remembers its id until its files are gone; meanwhile
  every request gets `ErrRoomNotFound` at once. Operations in progress finish on the open file, and the
  last one closes it and removes `.db`, `-wal` and `-shm` (`finishDelete`). A file that cannot be removed
  is logged and tried again every minute and when the server stops; the room stays unreachable until the
  server ends. A start removes `-wal` and `-shm` files whose `.db` file is gone (P4-10).
- The sweeper reads the times of a room that is not open on a connection of its own, and the store marks the
  room as closing for that moment: requests for it wait as in `lockRoom`, and no file has two connections.
- `DeleteRoomIf` holds the same mark, also for an open room, from its look at the times until the room is
  deleted or stays. A method whose success is room activity records it before it releases the room
  (`noteActivity`), because the server's `Touch` comes later.
- Activity that cannot be written when a room is closed (a full disk) stays in the store: `RoomTimer` counts it,
  the next opening takes it over, and the janitor tries every minute to write it (`saveActivity`).
