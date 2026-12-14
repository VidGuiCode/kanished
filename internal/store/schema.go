package store

import (
	"context"
	"database/sql"
	"fmt"
)

// schemaVersion is stored in PRAGMA user_version; future migrations add steps, never destructive.
// v2 (P2-03) adds credentials.link_version: the link version of the view/edit credentials
// (0 = random Phase 1 secret, 1 = derived from the owner secret, PROTOCOL.md §2).
// v3 (P2-FIX-09a) replaces the single `snapshot` row with the `snapshots` table, which keeps
// several snapshots and their format version (PROTOCOL.md §4.6, §6.3).
// v4 (P3-01): first web connector date (OQ-09) and the creating link of each token (OQ-19):
// room.web_connector_since, credentials.created_by_role and credentials.created_by_link_version.
const schemaVersion = 4

// ddl is applied once to a new room file (auto_vacuum is set separately in createSchema).
const ddl = `
CREATE TABLE room (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  inactivity_days INTEGER NOT NULL DEFAULT 30,
  last_seq INTEGER NOT NULL DEFAULT 0,
  web_connector_since INTEGER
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
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
  created_by_role TEXT, created_by_link_version INTEGER
);
`

// createSchema applies ddl to a new room file and sets user_version.
func createSchema(ctx context.Context, db *sql.DB) error {
	// auto_vacuum=INCREMENTAL must be set outside a transaction and before the first table; inside
	// the multi-statement Exec below it would be a silent no-op (P1-12 compacts with it).
	if _, err := db.ExecContext(ctx, `PRAGMA auto_vacuum = INCREMENTAL`); err != nil {
		return fmt.Errorf("set auto_vacuum: %w", err)
	}
	var av int
	if err := db.QueryRowContext(ctx, `PRAGMA auto_vacuum`).Scan(&av); err != nil {
		return fmt.Errorf("read auto_vacuum: %w", err)
	}
	if av != 2 {
		return fmt.Errorf("auto_vacuum = %d, want 2 (INCREMENTAL)", av)
	}
	if _, err := db.ExecContext(ctx, ddl); err != nil {
		return fmt.Errorf("create schema: %w", err)
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", schemaVersion)); err != nil {
		return fmt.Errorf("set user_version: %w", err)
	}
	// Switch the fresh file to WAL only now: auto_vacuum above is a no-op once the file is in WAL
	// mode, and incremental_vacuum (P1-12 compaction) needs auto_vacuum=INCREMENTAL.
	if _, err := db.ExecContext(ctx, `PRAGMA journal_mode = WAL`); err != nil {
		return fmt.Errorf("set journal_mode: %w", err)
	}
	var jm string
	if err := db.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&jm); err != nil {
		return fmt.Errorf("read journal_mode: %w", err)
	}
	if jm != "wal" {
		return fmt.Errorf("journal_mode = %q, want wal", jm)
	}
	return nil
}

// checkSchema verifies an existing room file has the supported schema version and migrates older
// versions in place (never destructive): v1 → v2 adds credentials.link_version (P2-03), v2 → v3
// moves the snapshot into the snapshots table (P2-FIX-09a), v3 → v4 adds the token columns
// (P3-01). Every older version runs all later steps in order.
func checkSchema(ctx context.Context, db *sql.DB) error {
	var v int
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return fmt.Errorf("read user_version: %w", err)
	}
	if v == schemaVersion {
		return nil
	}
	if v < 1 || v > schemaVersion {
		return fmt.Errorf("unsupported room schema version %d", v)
	}
	steps := []func(context.Context, *sql.DB) error{migrateV1toV2, migrateV2toV3, migrateV3toV4}
	for _, step := range steps[v-1:] {
		if err := step(ctx, db); err != nil {
			return err
		}
	}
	return nil
}

// migrateV1toV2 adds credentials.link_version to a v1 room file in one transaction and sets
// user_version = 2. Existing credentials keep version 0 (random Phase 1 secrets).
func migrateV1toV2(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `ALTER TABLE credentials ADD COLUMN link_version INTEGER NOT NULL DEFAULT 0`); err != nil {
		return fmt.Errorf("add link_version: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 2`); err != nil {
		return fmt.Errorf("set user_version: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migration: %w", err)
	}
	return nil
}

// migrateV2toV3 moves the single `snapshot` row into the `snapshots` table in one transaction and
// sets user_version = 3 (P2-FIX-09a). The moved row keeps its position, blob and time and gets
// format version 1, because every snapshot written before the format version existed is format 1.
// The old table stays, empty, so the migration never drops data.
func migrateV2toV3(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `CREATE TABLE snapshots (
  up_to_seq INTEGER PRIMARY KEY,
  blob TEXT NOT NULL,
  ts INTEGER NOT NULL,
  format_version INTEGER NOT NULL
)`); err != nil {
		return fmt.Errorf("create snapshots: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO snapshots (up_to_seq, blob, ts, format_version) SELECT up_to_seq, blob, ts, 1 FROM snapshot`); err != nil {
		return fmt.Errorf("move snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM snapshot`); err != nil {
		return fmt.Errorf("empty snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 3`); err != nil {
		return fmt.Errorf("set user_version: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migration: %w", err)
	}
	return nil
}

// migrateV3toV4 adds the first web connector date (room.web_connector_since, OQ-09) and the
// creating link of each token (credentials.created_by_role and created_by_link_version, OQ-19) in
// one transaction and sets user_version = 4 (P3-01). The columns are metadata only: no content, no
// key. Existing rows get NULL.
func migrateV3toV4(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	for _, stmt := range []string{
		`ALTER TABLE room ADD COLUMN web_connector_since INTEGER`,
		`ALTER TABLE credentials ADD COLUMN created_by_role TEXT`,
		`ALTER TABLE credentials ADD COLUMN created_by_link_version INTEGER`,
		`PRAGMA user_version = 4`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("migrate to v4: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migration: %w", err)
	}
	return nil
}
