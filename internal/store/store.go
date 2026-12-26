// Package store keeps each room in its own SQLite file under <dataDir>/rooms/<roomId>.db (WAL
// mode, pure Go driver): room metadata, the append-only encrypted event log with server-assigned
// seq, the newest snapshot and the access-secret hashes. The store never sees plaintext, room
// keys or secrets — only their hashes and opaque blobs.
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite" // registers the driver name "sqlite"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// Sentinel errors of this package. Messages never include hashes, blobs or secrets.
var (
	// ErrRoomNotFound is returned for unknown, malformed or burned rooms.
	ErrRoomNotFound = errors.New("room not found")
	// ErrFilesRemain is returned by DeleteRoom for a room that is gone for everybody while a file of it could
	// not be removed yet.
	ErrFilesRemain = errors.New("room deleted, but its files remain")
	// ErrRoomExists is returned by CreateRoom when the room file already exists.
	ErrRoomExists = errors.New("room already exists")
	// ErrUnauthorized is returned when no credential matches the secret hash.
	ErrUnauthorized = errors.New("unauthorized")
	// ErrForbidden is returned when a credential is valid but its stored role no longer allows the
	// write: the rights of a web token can change while a request is on its way.
	ErrForbidden = errors.New("forbidden")
	// ErrConflict is returned e.g. for a snapshot upToSeq beyond lastSeq or older than stored.
	ErrConflict = errors.New("conflict")
	// ErrNoSnapshot is returned by Snapshot when the room has none.
	ErrNoSnapshot = errors.New("no snapshot")
	// ErrBadInput is returned for invalid arguments (ids, hashes, limits).
	ErrBadInput = errors.New("invalid input")
	// ErrRoomFull means a new event would exceed the room size limit.
	ErrRoomFull = errors.New("room full")
	// ErrUnfinishedRestore is returned by Open while the data folder can be half old and half restored.
	ErrUnfinishedRestore = errors.New("a restore did not finish: run the restore commands of the README again")
	// ErrClosed is returned by every method after Close.
	ErrClosed = errors.New("store closed")
)

// Role is a credential's role (PROTOCOL.md §6.2).
type Role string

const (
	RoleView  Role = "view"
	RoleEdit  Role = "edit"
	RoleOwner Role = "owner"
)

// Allows reports whether the role includes the needed role (owner ⊇ edit ⊇ view).
func (r Role) Allows(need Role) bool {
	switch r {
	case RoleOwner:
		return true
	case RoleEdit:
		return need == RoleEdit || need == RoleView
	case RoleView:
		return need == RoleView
	}
	return false
}

// Credential is one access credential. ID is the envelope actor ("link:view", …, "token:<id>").
// Kind is "" for a link and "local" or "web" for an API token; LinkVersion is the row's
// link_version (tokens 0). Burn is always false: tokens have no burn right (OQ-10). Only
// Authenticate returns one that the write methods accept: they check its hash again inside their
// own transaction, because a request body can arrive long after the credential was replaced or
// revoked.
type Credential struct {
	ID          string
	Role        Role
	TokenID     string
	Rights      string
	Burn        bool
	Kind        string
	LinkVersion int

	hash string // the secret hash Authenticate matched; never exposed (checkCredential)
}

// RoomMeta is the room row plus its used page and WAL bytes (PROTOCOL.md §6.1).
type RoomMeta struct {
	ID                 string
	CreatedAt          int64
	LastActivityAt     int64
	InactivityDays     int
	LastSeq            int64
	SizeBytes          int64
	WebConnectorActive bool         // the room has an active web connector token (P3-01)
	WebConnectorSince  int64        // time of the room's first web connector token, 0 = never; never cleared (OQ-09)
	LinkVersions       LinkVersions // link versions of the view/edit credentials (owner-only in the API)
}

// LinkVersions are the link versions stored on the view and edit credentials (PROTOCOL.md §2:
// 0 = random Phase 1 secret, 1 = derived from the owner secret).
type LinkVersions struct {
	View int
	Edit int
}

// Store keeps the open rooms in a cache; idle rooms are closed by the janitor. One *sql.DB per
// room with one connection, plus a per-room writer lock, so appends are ordered. A room file never
// has two of our connections (lockRoom), so there is no SQLITE_BUSY between them.
type Store struct {
	maxRoomSize atomic.Int64
	clock       atomic.Pointer[func() time.Time] // when web tokens end (SetClock)
	doubt       atomic.Bool                      // the clock may be wrong (DoubtClock)
	dataDir     string
	log         *slog.Logger
	files       fileSizes // what every room takes

	mu      sync.Mutex
	rooms   map[string]*roomDB
	closing map[string]chan struct{} // rooms out of the cache whose file is still in use (openrooms.go)
	deleted map[string]*roomDB       // deleted rooms that still have files; nil when not open (finishDelete)
	unsaved map[string]int64         // last activity of rooms that are not open, where it could not be written (saveActivity)
	closed  bool

	maxOpen int // rooms kept open at once; tests set it

	stop chan struct{}
	wg   sync.WaitGroup
}

// roomDB is one open room file.
type roomDB struct {
	id        string
	db        *sql.DB
	mu        sync.Mutex // writer lock: serialises event appends and snapshot writes
	sizeBytes int64      // used pages plus WAL, guarded by mu; zero means refresh before use
	walBytes  int64      // the WAL's part of sizeBytes, guarded by mu
	refs      int
	unused    chan struct{} // closed with the last reference; set while deleteIf waits for that
	lastUsed  time.Time
	memAct    atomic.Int64 // newest activity time seen while open; written to disk at most once a minute
}

// unfinishedRestore is the folder in the data folder in which the restore commands of the README put the old
// data, until the restored data is complete. Nothing else in the folder "restore" matters to the server.
const unfinishedRestore = "restore/unfinished"

// Open creates the rooms directory, removes unfinished rooms and starts the janitor (every minute, closes
// rooms idle for 5 minutes with no operation in progress). It changes nothing in a folder with an unfinished restore.
func Open(dataDir string, log *slog.Logger) (*Store, error) {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("resolve data dir: %w", err)
	}
	if _, err := os.Lstat(filepath.Join(abs, unfinishedRestore)); err == nil {
		return nil, ErrUnfinishedRestore
	}
	if err := os.MkdirAll(filepath.Join(abs, "rooms"), 0o700); err != nil {
		return nil, fmt.Errorf("create rooms dir: %w", err)
	}
	st := &Store{
		dataDir: abs,
		log:     log,
		rooms:   map[string]*roomDB{},
		closing: map[string]chan struct{}{},
		deleted: map[string]*roomDB{},
		unsaved: map[string]int64{},
		maxOpen: defaultMaxOpenRooms,
		stop:    make(chan struct{}),
	}
	st.SetClock(time.Now)
	st.removeUnfinished()
	st.wg.Add(1)
	go st.janitor()
	return st, nil
}

// SetClock sets the clock that decides when a web token ends. The server passes its own, so that
// both agree on the time.
func (st *Store) SetClock(now func() time.Time) { st.clock.Store(&now) }

// DoubtClock says whether the clock may be wrong, as it can be after the start of a machine. While it is in
// doubt, a web token that is only too old by the clock does not work, but it keeps its row and its name,
// so it works again when the clock is right (P3-REVIEW).
func (st *Store) DoubtClock(on bool) { st.doubt.Store(on) }

// webTokenLife is how long a web token works after its last use, or after its creation when it was
// never used (PROTOCOL.md §9.1).
const webTokenLife = 90 * 24 * time.Hour

// activeCredential is the SQL condition of a credential that works: not revoked, and no web token
// whose time is over. Such a token counts as revoked everywhere, so every query that asks for
// active credentials uses this condition with webTokensEndedAt as its argument.
const activeCredential = `(revoked = 0 AND NOT (kind IS 'web' AND MAX(created_at, COALESCE(last_used_at, 0)) <= ?))`

// webTokensEndedAt is the time in milliseconds: a web token last used then or before has ended.
func (st *Store) webTokensEndedAt() int64 {
	return (*st.clock.Load())().Add(-webTokenLife).UnixMilli()
}

// Close stops the janitor, closes every open room, removes the files of deleted rooms and marks the
// store closed. Later calls return ErrClosed; calling Close twice is safe.
func (st *Store) Close() error {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return ErrClosed
	}
	st.closed = true
	rooms := st.rooms
	st.rooms = map[string]*roomDB{}
	st.mu.Unlock()

	close(st.stop)
	st.wg.Wait()

	var firstErr error
	for id, r := range rooms {
		r.mu.Lock()
		// In-memory activity of up to a minute is not on disk yet; write it before closing, so the
		// room does not expire early (P2-FIX-07).
		flushCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := r.flushActivity(flushCtx); err != nil {
			st.log.Warn("flush activity", "room", id, "err", err)
		}
		cancel()
		if err := r.db.Close(); err != nil && firstErr == nil {
			firstErr = fmt.Errorf("close room %s: %w", id, err)
		}
		r.mu.Unlock()
	}
	st.saveActivity()
	st.finishDeletes(true)
	return firstErr
}

// janitor closes idle rooms every minute and tries again what a full or broken disk refused: to write the
// activity of closed rooms and to remove the files of deleted ones.
func (st *Store) janitor() {
	defer st.wg.Done()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-st.stop:
			return
		case now := <-ticker.C:
			st.closeIdle(now, 5*time.Minute)
			st.saveActivity()
			st.finishDeletes(false)
		}
	}
}

// closeIdle closes cached rooms that have no operation in progress and have been idle for
// maxIdle. Callers (janitor, tests) pass now explicitly.
func (st *Store) closeIdle(now time.Time, maxIdle time.Duration) {
	idle := func(r *roomDB) bool { return r != nil && r.refs == 0 && now.Sub(r.lastUsed) >= maxIdle }
	st.mu.Lock()
	var ids []string
	for id, r := range st.rooms {
		if idle(r) {
			ids = append(ids, id)
		}
	}
	st.mu.Unlock()
	// One after the other: a request for a room later in the list does not wait for all before it.
	for _, id := range ids {
		st.mu.Lock()
		r := st.rooms[id]
		take := idle(r)
		if take {
			st.takeOutLocked(id)
		}
		st.mu.Unlock()
		if take {
			st.closeRoom(idleRoom{id, r})
		}
	}
}

// acquire validates the room id (before building any path — this blocks path traversal), opens
// the room file if needed and takes a reference. release drops it. Opening and the schema check
// run under st.mu: two concurrent first opens of an old room would otherwise both migrate it, and
// the second ALTER TABLE / CREATE TABLE would fail on the already migrated file. A room can be opened
// on a full disk too (dsnFullDisk), except one of an older schema, which needs space to migrate →
// ErrStorageFull.
//
// Opening a room over the cap of open rooms closes the least recently used idle one (D-030). A room
// that is being closed is opened again only after that (lockRoom).
func (st *Store) acquire(ctx context.Context, roomID string) (*roomDB, error) {
	if !crypto.ValidRoomID(roomID) {
		return nil, ErrRoomNotFound
	}
	var evicted []idleRoom
	// Deferred first, so it runs after st.mu is free: closing a file must not stop other rooms.
	defer func() { st.closeRooms(evicted) }()
	if err := st.lockRoom(ctx, roomID); err != nil {
		return nil, err
	}
	defer st.mu.Unlock()
	if r, ok := st.rooms[roomID]; ok {
		r.refs++
		r.lastUsed = time.Now()
		return r, nil
	}
	// Holding st.mu across the open costs other rooms only a short wait (a room is opened once and
	// a migration is rare) and nothing called here takes the lock itself.
	path := st.roomPath(roomID)
	if _, err := os.Stat(path); err != nil {
		return nil, ErrRoomNotFound
	}
	db, err := openRoomFile(ctx, dsn(path, false))
	if err = mapDiskFull(err); errors.Is(err, ErrStorageFull) {
		db, err = openRoomFile(ctx, dsnFullDisk(path))
		err = mapDiskFull(err)
	}
	if err != nil {
		return nil, err
	}
	r := &roomDB{id: roomID, db: db, refs: 1, lastUsed: time.Now()}
	if err := st.loadSize(ctx, r, roomID, db); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	r.noteActivity(st.unsaved[roomID]) // written when the room is closed, at the latest
	delete(st.unsaved, roomID)
	evicted = st.evictLocked()
	st.rooms[roomID] = r
	return r, nil
}

// openRoomFile opens an existing room file with one connection and checks its schema.
func openRoomFile(ctx context.Context, dsn string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open room: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := checkSchema(ctx, db); err != nil {
		_ = db.Close() // the schema error says more
		return nil, err
	}
	return db, nil
}

// release drops a reference taken by acquire. The last one of a deleted room removes its files.
func (st *Store) release(r *roomDB) { st.letGo(r, true) }

// letGo is release for a reference that can also be no use of the room: that does not keep it open longer.
func (st *Store) letGo(r *roomDB, used bool) {
	st.mu.Lock()
	if r.refs > 0 {
		r.refs--
	}
	if used {
		r.lastUsed = time.Now()
	}
	if r.refs == 0 && r.unused != nil {
		close(r.unused)
		r.unused = nil
	}
	last := r.refs == 0 && st.deleted[r.id] == r
	st.mu.Unlock()
	if last {
		st.finishDelete(r.id, false)
	}
}

// roomPath is the room's database file. roomID is validated before this is called.
func (st *Store) roomPath(roomID string) string {
	return filepath.Join(st.dataDir, "rooms", roomID+".db")
}

// uriPath escapes the characters that end or change the path of a SQLite file: URI, so a data
// directory whose name has one of them is opened as it is written.
var uriPath = strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23")

// dsn builds the SQLite DSN: busy timeout 5 s, synchronous FULL (an acknowledged event survives
// power loss), and a page cache of at most 128 KiB instead of SQLite's 2 MB, because every open room
// has its own (D-030). mode=rw never creates a file; mode=rwc is used only when creating. WAL journal is
// set in the DSN for existing rooms; a NEW room must not open in WAL yet: PRAGMA auto_vacuum is a
// silent no-op in WAL mode, and createSchema sets it before switching the fresh file to WAL (P1-12).
func dsn(path string, create bool) string {
	mode := "rw"
	if create {
		mode = "rwc"
	}
	d := "file:" + uriPath.Replace(filepath.ToSlash(path)) +
		"?mode=" + mode +
		"&_pragma=busy_timeout(5000)" +
		"&_pragma=synchronous(FULL)" +
		"&_pragma=cache_size(-128)"
	if !create {
		d += "&_pragma=journal_mode(WAL)"
	}
	return d
}

// dsnFullDisk is the DSN for an existing room on a full disk. SQLite normally needs a new -shm file
// before it can read a room in WAL mode, and a full disk has no space for it; with exclusive
// locking it keeps that index in memory instead. Exclusive locking must be set before the file is
// first read, so journal_mode is left out: the file is in WAL mode already. The room keeps this
// mode until it is closed for being idle, also when there is space again; only other programs
// notice, because they cannot open the file meanwhile. The page cache is as small
// as in dsn. The driver runs the _pragma values in alphabetical order and cache_size reads the file, so
// it stands in one value with the locking mode.
func dsnFullDisk(path string) string {
	return "file:" + uriPath.Replace(filepath.ToSlash(path)) +
		"?mode=rw" +
		"&_pragma=busy_timeout(5000)" +
		"&_pragma=locking_mode(EXCLUSIVE)%3BPRAGMA%20cache_size(-128)" +
		"&_pragma=synchronous(FULL)"
}

// removeFiles removes a database file of the room and the files that SQLite keeps beside it; missing
// files are fine. It reports whether all are gone, and logs why not. The database file goes first, because
// the others are no room without it, and when it stays they stay too, because it may need them.
func (st *Store) removeFiles(roomID, base string) bool {
	for _, p := range []string{base, base + "-wal", base + "-shm", base + "-journal"} {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			st.log.Warn("remove room file", "room", roomID, "err", err)
			return false
		}
	}
	return true
}

// newRoomSuffix ends the name of a room file that is not complete yet: CountRooms does not count it, and
// no request opens it.
const newRoomSuffix = ".new"

// newRoomRe matches the files of a room that is not complete yet.
var newRoomRe = regexp.MustCompile(`^[A-Za-z0-9_-]{22}\.db\.new(-wal|-shm|-journal)?$`)

// besideRoomRe matches the files that SQLite keeps beside a room file; the group is the room file.
var besideRoomRe = regexp.MustCompile(`^([A-Za-z0-9_-]{22}\.db)-(?:wal|shm|journal)$`)

// removeUnfinished removes what a server left that was killed while it made or deleted a room: a room that
// is not complete, to which nobody has a link, and the files beside a room file that is gone, which nothing
// can read any more. A .db file is never removed for looking empty: what a real room holds can be in its
// -wal file only. A failure is logged and does not stop the start.
func (st *Store) removeUnfinished() {
	dir := filepath.Join(st.dataDir, "rooms")
	entries, err := os.ReadDir(dir)
	if err != nil {
		st.log.Warn("look for unfinished rooms", "err", err)
	}
	for _, e := range entries {
		if e.IsDir() || !newRoomRe.MatchString(e.Name()) && !besideNoRoom(dir, e.Name()) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, e.Name())); err != nil && !os.IsNotExist(err) {
			st.log.Warn("remove an unfinished room", "err", err)
		}
	}
}

// besideNoRoom reports whether name is a file beside a room file that is certainly not there: any other
// error than "not found" may be a room.
func besideNoRoom(dir, name string) bool {
	m := besideRoomRe.FindStringSubmatch(name)
	if m == nil {
		return false
	}
	_, err := os.Lstat(filepath.Join(dir, m[1]))
	return os.IsNotExist(err)
}

// syncDir makes a new or a removed name in the folder survive a power loss. Not every system can do that
// for a folder; as in SQLite, that is no error.
func syncDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}
