package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// EventByID returns the seq and ts of the stored event with eventID, found=false when the room
// has no such event. The server uses it to answer an idempotent retry before the storage check
// (P3-15), so it checks by like AppendEvent does: no longer valid → ErrUnauthorized.
func (st *Store) EventByID(ctx context.Context, roomID string, by Credential, eventID string) (seq, ts int64, found bool, err error) {
	if !crypto.ValidRoomID(eventID) {
		return 0, 0, false, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return 0, 0, false, err
	}
	defer st.release(r)
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, false, fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }() // read only
	if err := checkCredential(ctx, tx, by); err != nil {
		return 0, 0, false, err
	}
	err = tx.QueryRowContext(ctx, `SELECT seq, ts FROM events WHERE id = ?`, eventID).Scan(&seq, &ts)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, false, nil
	}
	if err != nil {
		return 0, 0, false, fmt.Errorf("lookup event id: %w", err)
	}
	return seq, ts, true, nil
}

// AppendEvent stores one event of by under the room's writer lock in one transaction; by.ID is the
// event's actor, and a credential that is no longer valid → ErrUnauthorized. Posting the same
// event id twice returns the existing seq and ts with existed = true (idempotent retry,
// PROTOCOL.md §4.1). seq starts at 1 and is strictly increasing per room. A full disk →
// ErrStorageFull; the transaction is rolled back and the room stays readable.
func (st *Store) AppendEvent(ctx context.Context, roomID, eventID string, by Credential, blob string, now int64) (seq, ts int64, existed bool, err error) {
	defer func() { err = mapDiskFull(err) }()
	if !crypto.ValidRoomID(eventID) || by.ID == "" || len(by.ID) > 64 || blob == "" {
		return 0, 0, false, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return 0, 0, false, err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()

	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, false, fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := checkCredential(ctx, tx, by); err != nil {
		return 0, 0, false, err
	}
	var existingSeq, existingTS int64
	err = tx.QueryRowContext(ctx, `SELECT seq, ts FROM events WHERE id = ?`, eventID).
		Scan(&existingSeq, &existingTS)
	if err == nil {
		if err := tx.Commit(); err != nil {
			return 0, 0, false, fmt.Errorf("commit: %w", err)
		}
		return existingSeq, existingTS, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, 0, false, fmt.Errorf("lookup event id: %w", err)
	}

	// Retries above add no data. Check only new events, under the same lock
	// as the write, and use subtraction to avoid overflowing the sum.
	if maxBytes := st.maxRoomSize.Load(); maxBytes > 0 {
		if r.sizeBytes == 0 {
			if err := st.loadSize(ctx, r, roomID, tx); err != nil {
				return 0, 0, false, err
			}
		}
		if int64(len(blob)) > maxBytes-r.sizeBytes {
			return 0, 0, false, ErrRoomFull
		}
	}

	var lastSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&lastSeq); err != nil {
		return 0, 0, false, fmt.Errorf("read last_seq: %w", err)
	}
	seq = lastSeq + 1
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO events (seq, id, actor, ts, blob) VALUES (?, ?, ?, ?, ?)`,
		seq, eventID, by.ID, now, blob); err != nil {
		return 0, 0, false, fmt.Errorf("insert event: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE room SET last_seq = ? WHERE id = 1`, seq); err != nil {
		return 0, 0, false, fmt.Errorf("update last_seq: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, false, fmt.Errorf("commit: %w", err)
	}
	st.refreshSize(ctx, r, roomID)
	return seq, now, false, nil
}

// Events returns the stored envelopes with seq > after in seq order, plus the room's lastSeq.
// The slice is empty and non-nil when there are none. after < 0 or limit outside 1–1000 →
// ErrBadInput.
func (st *Store) Events(ctx context.Context, roomID string, after int64, limit int) ([]events.Envelope, int64, error) {
	if after < 0 || limit < 1 || limit > 1000 {
		return nil, 0, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return nil, 0, err
	}
	defer st.release(r)

	rows, err := r.db.QueryContext(ctx,
		`SELECT seq, id, actor, ts, blob FROM events WHERE seq > ? ORDER BY seq LIMIT ?`, after, limit)
	if err != nil {
		return nil, 0, fmt.Errorf("read events: %w", err)
	}
	out := []events.Envelope{}
	for rows.Next() {
		var env events.Envelope
		if err := rows.Scan(&env.Seq, &env.ID, &env.Actor, &env.TS, &env.Blob); err != nil {
			_ = rows.Close()
			return nil, 0, fmt.Errorf("scan event: %w", err)
		}
		out = append(out, env)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, 0, fmt.Errorf("iterate events: %w", err)
	}
	if err := rows.Close(); err != nil {
		return nil, 0, fmt.Errorf("close rows: %w", err)
	}

	var lastSeq int64
	if err := r.db.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&lastSeq); err != nil {
		return nil, 0, fmt.Errorf("read last_seq: %w", err)
	}
	return out, lastSeq, nil
}

// SnapshotRow is one stored snapshot (PROTOCOL.md §6.3).
type SnapshotRow struct {
	UpToSeq       int64
	Blob          string
	FormatVersion int
}

// Snapshot returns the newest snapshot with up_to_seq < before; before <= 0 means "the newest".
// None → ErrNoSnapshot (the HTTP layer maps that to 200 with blob: null, PROTOCOL.md §6.1).
func (st *Store) Snapshot(ctx context.Context, roomID string, before int64) (SnapshotRow, error) {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return SnapshotRow{}, err
	}
	defer st.release(r)

	const q = `SELECT up_to_seq, blob, format_version FROM snapshots`
	var row SnapshotRow
	if before > 0 {
		err = r.db.QueryRowContext(ctx, q+` WHERE up_to_seq < ? ORDER BY up_to_seq DESC LIMIT 1`, before).
			Scan(&row.UpToSeq, &row.Blob, &row.FormatVersion)
	} else {
		err = r.db.QueryRowContext(ctx, q+` ORDER BY up_to_seq DESC LIMIT 1`).
			Scan(&row.UpToSeq, &row.Blob, &row.FormatVersion)
	}
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return SnapshotRow{}, ErrNoSnapshot
		}
		return SnapshotRow{}, fmt.Errorf("read snapshot: %w", err)
	}
	return row, nil
}

// snapshotsKept is how many snapshots a room keeps, newest by up_to_seq (PROTOCOL.md §6.3), so a
// wrong snapshot cannot destroy the one good snapshot behind it.
const snapshotsKept = 3

// snapshotOverlap is how many events older than the oldest kept snapshot the server keeps, so
// clients that are catching up can still fetch them (PROTOCOL.md §6.3).
const snapshotOverlap = 1000

// eventMinAgeMillis is how old an event must be before a snapshot may delete it, 7 days
// (PROTOCOL.md §6.3). A snapshot never deletes an event that is newer, so a client that was offline
// for a day still finds the events it needs.
const eventMinAgeMillis = 7 * 24 * 60 * 60 * 1000

// PutSnapshot stores a snapshot of by (no longer valid → ErrUnauthorized) under the writer lock, then keeps the snapshotsKept newest
// snapshots and compacts old events (PROTOCOL.md §6.3): an event is deleted only when its seq is
// at or below the oldest kept snapshot minus snapshotOverlap and it is older than
// eventMinAgeMillis at now. upToSeq < 1, an empty blob or formatVersion < 1 → ErrBadInput;
// upToSeq > lastSeq or at or below the newest stored snapshot → ErrConflict; an upToSeq that is
// already stored commits nothing and returns nil, so the stored snapshot always wins. now is the
// server clock in milliseconds. After the commit it runs PRAGMA incremental_vacuum (outside the
// transaction) to give the freed pages back to the file; a vacuum error is logged with the room id
// and does not fail the request. last_seq and idempotency for recent event ids are unaffected —
// note that an event id older than the compaction point may be appended again (accepted: clients
// retry within seconds, not after 1 000 events). A full disk → ErrStorageFull.
func (st *Store) PutSnapshot(ctx context.Context, roomID string, by Credential, upToSeq int64, blob string, formatVersion int, now int64) (err error) {
	defer func() { err = mapDiskFull(err) }()
	if upToSeq < 1 || blob == "" || formatVersion < 1 {
		return ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()

	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin snapshot tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := checkCredential(ctx, tx, by); err != nil {
		return err
	}
	var lastSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&lastSeq); err != nil {
		return fmt.Errorf("read last_seq: %w", err)
	}
	if upToSeq > lastSeq {
		return ErrConflict
	}
	var newest int64
	err = tx.QueryRowContext(ctx, `SELECT up_to_seq FROM snapshots ORDER BY up_to_seq DESC LIMIT 1`).Scan(&newest)
	switch {
	case err == nil && upToSeq <= newest:
		// Older than the stored snapshot → refused. At the same position → the stored snapshot
		// stays and nothing is written (a second writer at the same point may be wrong).
		if upToSeq == newest {
			return nil
		}
		return ErrConflict
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return fmt.Errorf("read snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO snapshots (up_to_seq, blob, ts, format_version) VALUES (?, ?, ?, ?)`,
		upToSeq, blob, now, formatVersion); err != nil {
		return fmt.Errorf("write snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM snapshots WHERE up_to_seq NOT IN (SELECT up_to_seq FROM snapshots ORDER BY up_to_seq DESC LIMIT ?)`,
		snapshotsKept); err != nil {
		return fmt.Errorf("prune snapshots: %w", err)
	}
	var oldest int64
	if err := tx.QueryRowContext(ctx, `SELECT MIN(up_to_seq) FROM snapshots`).Scan(&oldest); err != nil {
		return fmt.Errorf("read oldest snapshot: %w", err)
	}
	if cutoff := oldest - snapshotOverlap; cutoff > 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM events WHERE seq <= ? AND ts < ?`,
			cutoff, now-eventMinAgeMillis); err != nil {
			return fmt.Errorf("compact events: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit snapshot tx: %w", err)
	}

	if _, err := r.db.ExecContext(ctx, `PRAGMA incremental_vacuum`); err != nil {
		st.log.Warn("incremental_vacuum after snapshot", "room", roomID, "err", err)
	}
	st.refreshSize(ctx, r, roomID)
	return nil
}
