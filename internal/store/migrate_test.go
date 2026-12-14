package store

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// oldDDLV1 is the schema v1 DDL (credentials without link_version, one snapshot row), used to
// build an old room file by hand.
const oldDDLV1 = `
CREATE TABLE room (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  inactivity_days INTEGER NOT NULL DEFAULT 30,
  last_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  blob TEXT NOT NULL
);
CREATE TABLE snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  up_to_seq INTEGER NOT NULL,
  blob TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  token_id TEXT, kind TEXT, rights TEXT, burn INTEGER NOT NULL DEFAULT 0, name_blob TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0
);
`

// oldDDLV2 is the schema v2 DDL: the v1 tables plus credentials.link_version (P2-03).
const oldDDLV2 = `
CREATE TABLE room (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  inactivity_days INTEGER NOT NULL DEFAULT 30,
  last_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  blob TEXT NOT NULL
);
CREATE TABLE snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  up_to_seq INTEGER NOT NULL,
  blob TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  link_version INTEGER NOT NULL DEFAULT 0,
  token_id TEXT, kind TEXT, rights TEXT, burn INTEGER NOT NULL DEFAULT 0, name_blob TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0
);
`

// oldDDLV3 is the schema v3 DDL (P2-FIX-09a): the snapshots table, no token creator columns and
// no room.web_connector_since.
const oldDDLV3 = `
CREATE TABLE room (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  inactivity_days INTEGER NOT NULL DEFAULT 30,
  last_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  blob TEXT NOT NULL
);
CREATE TABLE snapshots (
  up_to_seq INTEGER PRIMARY KEY,
  blob TEXT NOT NULL,
  ts INTEGER NOT NULL,
  format_version INTEGER NOT NULL
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  link_version INTEGER NOT NULL DEFAULT 0,
  token_id TEXT, kind TEXT, rights TEXT, burn INTEGER NOT NULL DEFAULT 0, name_blob TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0
);
`

// writeOldRoom builds an old room file by hand at the store's path and returns the credential
// hash it wrote, so the migration can be checked through the store afterwards.
func writeOldRoom(t *testing.T, st *Store, ddl string, userVersion int, credentialsSQL string) string {
	t.Helper()
	ctx := context.Background()
	path := st.roomPath(testRoomID)
	db, err := sql.Open("sqlite", dsn(path, true))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, ddl); err != nil {
		t.Fatal(err)
	}
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	hash := crypto.HashSecret(secret)
	if _, err := db.ExecContext(ctx,
		`INSERT INTO room (id, room_id, created_at, last_activity_at, inactivity_days, last_seq) VALUES (1, ?, 5, 5, 30, 0)`,
		testRoomID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, credentialsSQL, hash); err != nil {
		t.Fatal(err)
	}
	// One snapshot row at position 7, written before the format version existed.
	if _, err := db.ExecContext(ctx,
		`INSERT INTO snapshot (id, up_to_seq, blob, ts) VALUES (1, 7, 'old-blob', 9)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", userVersion)); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	return hash
}

// TestMigrateV1toV3 opens a v1 room file: it is migrated to v3 in place, the snapshot row moved
// into the snapshots table with format version 1, and nothing else is lost (P2-FIX-09a).
func TestMigrateV1toV3(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hash := writeOldRoom(t, st, oldDDLV1, 1,
		`INSERT INTO credentials (id, hash, role, created_at) VALUES ('link:edit', ?, 'edit', 5)`)

	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatalf("Room after migration: %v", err)
	}
	if m.LinkVersions != (LinkVersions{}) {
		t.Errorf("LinkVersions = %+v, want zero (migrated v1 credentials keep version 0)", m.LinkVersions)
	}
	cred, err := st.Authenticate(ctx, testRoomID, hash)
	if err != nil || cred.Role != RoleEdit || cred.ID != "link:edit" {
		t.Errorf("Authenticate after migration = %+v, %v", cred, err)
	}
	checkMigratedSnapshot(t, st, ctx, hash)
}

// TestMigrateV2toV3 opens a v2 room file: its snapshot row moves into the snapshots table with
// format version 1 and the old table stays, empty (P2-FIX-09a).
func TestMigrateV2toV3(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hash := writeOldRoom(t, st, oldDDLV2, 2,
		`INSERT INTO credentials (id, hash, role, created_at) VALUES ('link:edit', ?, 'edit', 5)`)

	if _, err := st.Room(ctx, testRoomID); err != nil {
		t.Fatalf("Room after migration: %v", err)
	}
	if cred, err := st.Authenticate(ctx, testRoomID, hash); err != nil || cred.Role != RoleEdit {
		t.Errorf("Authenticate after migration = %+v, %v", cred, err)
	}
	checkMigratedSnapshot(t, st, ctx, hash)
}

// checkMigratedSnapshot checks the result of a migration from v1 or v2: user_version is the
// current schemaVersion (P3-01 added v4 after v3), the moved
// snapshot readable with format version 1, the old table still there and empty, and a second open
// that does not migrate again.
func checkMigratedSnapshot(t *testing.T, st *Store, ctx context.Context, hash string) {
	t.Helper()
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	var v int
	if err := r.db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&v); err != nil {
		_ = r.db.Close()
		st.release(r)
		t.Fatal(err)
	}
	var old int
	if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM snapshot`).Scan(&old); err != nil {
		_ = r.db.Close()
		st.release(r)
		t.Fatalf("old snapshot table: %v", err)
	}
	_ = r.db.Close()
	st.mu.Lock()
	delete(st.rooms, testRoomID)
	st.mu.Unlock()
	st.release(r)
	if v != schemaVersion {
		t.Errorf("user_version after migration = %d, want %d", v, schemaVersion)
	}
	if old != 0 {
		t.Errorf("old snapshot table holds %d rows after the migration, want 0 (moved, not copied)", old)
	}

	row, err := st.Snapshot(ctx, testRoomID, 0)
	if err != nil || row.UpToSeq != 7 || row.Blob != "old-blob" || row.FormatVersion != 1 {
		t.Fatalf("snapshot after migration = %+v, %v, want upToSeq 7 old-blob format 1", row, err)
	}
	if got := snapshotSeqs(t, st, testRoomID); !slices.Equal(got, []int64{7}) {
		t.Errorf("migrated snapshots = %v, want [7]", got)
	}
	// A second open must not migrate again.
	if _, err := st.Room(ctx, testRoomID); err != nil {
		t.Fatalf("second open: %v", err)
	}
	if _, err := st.Authenticate(ctx, testRoomID, hash); err != nil {
		t.Errorf("credentials after a second open: %v", err)
	}
}

func TestMigrateV2toV3Errors(t *testing.T) {
	t.Run("no snapshot table", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx := context.Background()
		if _, err := db.ExecContext(ctx, `CREATE TABLE x(a)`); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, `PRAGMA user_version = 2`); err != nil {
			t.Fatal(err)
		}
		err := migrateV2toV3(ctx, db)
		if err == nil || !strings.Contains(err.Error(), "move snapshot") {
			t.Fatalf("migrateV2toV3 without a snapshot table = %v, want a move snapshot error", err)
		}
		if got := userVersion(t, db); got != 2 {
			t.Errorf("user_version = %d after a failed migration, want 2 (unchanged)", got)
		}
	})

	t.Run("cancelled context", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := migrateV2toV3(ctx, db); err == nil {
			t.Fatal("migrateV2toV3 with a cancelled context returned nil, want an error")
		}
		if got := userVersion(t, db); got != 0 {
			t.Errorf("user_version = %d after a cancelled migration, want 0 (unchanged)", got)
		}
	})
}

// TestCheckSchemaV2Migrates proves checkSchema sends a v2 file through the v2 → v3 step.
func TestCheckSchemaV2Migrates(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	writeOldRoom(t, st, oldDDLV2, 2,
		`INSERT INTO credentials (id, hash, role, created_at) VALUES ('link:edit', ?, 'edit', 5)`)

	path := st.roomPath(testRoomID)
	db, err := sql.Open("sqlite", dsn(path, true))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	defer func() { _ = db.Close() }()
	if err := checkSchema(ctx, db); err != nil {
		t.Fatalf("checkSchema on a v2 file: %v", err)
	}
	if got := userVersion(t, db); got != schemaVersion {
		t.Errorf("user_version after checkSchema = %d, want %d", got, schemaVersion)
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM snapshots`).Scan(&n); err != nil {
		t.Fatalf("snapshots table: %v", err)
	}
	if n != 1 {
		t.Errorf("snapshots rows = %d, want 1", n)
	}
	if err := checkSchema(ctx, db); err != nil {
		t.Errorf("checkSchema on a migrated file = %v, want nil", err)
	}
}

// TestMigrateConcurrentFirstOpen opens one old room file from several goroutines at once: every
// open succeeds and the file ends at the schema version this build expects, migrated exactly once.
// The schema check and its migration run under st.mu; without that lock the second opener migrated
// an already migrated file and failed with "duplicate column name: link_version" or SQLITE_BUSY.
func TestMigrateConcurrentFirstOpen(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hash := writeOldRoom(t, st, oldDDLV1, 1,
		`INSERT INTO credentials (id, hash, role, created_at) VALUES ('link:edit', ?, 'edit', 5)`)

	// Every opener waits for the same start, so they reach acquire together and all of them find
	// the room file unopened. The barrier is the only timing here: no sleeps.
	const openers = 8
	start := make(chan struct{})
	errs := make([]error, openers)
	var wg sync.WaitGroup
	for i := 0; i < openers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			<-start
			_, errs[n] = st.Room(ctx, testRoomID)
		}(i)
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("opener %d: %v", i, err)
		}
	}

	// The open room is at the current schema version, and the migration result is the usual one.
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatalf("acquire after the concurrent opens: %v", err)
	}
	defer st.release(r)
	if got := userVersion(t, r.db); got != schemaVersion {
		t.Errorf("user_version after the concurrent opens = %d, want %d", got, schemaVersion)
	}
	checkMigratedSnapshot(t, st, ctx, hash)
}
