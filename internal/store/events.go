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
// (P3-15), so it checks by like AppendEvent does, and an event that is there is room activity at now.
func (st *Store) EventByID(ctx context.Context, roomID string, by Credential, eventID string, now int64) (seq, ts int64, found bool, err error) {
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
	if err := st.checkCredential(ctx, tx, by, RoleEdit); err != nil {
		return 0, 0, false, err
	}
	err = tx.QueryRowContext(ctx, `SELECT seq, ts FROM events WHERE id = ?`, eventID).Scan(&seq, &ts)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, false, nil
	}
	if err != nil {
		return 0, 0, false, fmt.Errorf("lookup event id: %w", err)
	}
	r.noteActivity(now)
	return seq, ts, true, nil
}

// NewEvent is one event to store; Blob is its encrypted content.
type NewEvent struct{ ID, Blob string }

// AppendResult says where an event is stored. Existed: it was there before, and nothing was written.
type AppendResult struct {
	Seq, TS int64
	Existed bool
}

// AppendEvent is AppendEvents for one event.
func (st *Store) AppendEvent(ctx context.Context, roomID, eventID string, by Credential, blob string, now int64) (seq, ts int64, existed bool, err error) {
	results, err := st.AppendEvents(ctx, roomID, by, []NewEvent{{ID: eventID, Blob: blob}}, now)
	if err != nil {
		return 0, 0, false, err
	}
	return results[0].Seq, results[0].TS, results[0].Existed, nil
}

// AppendEvents stores events of by in order, all or none, under the room's writer lock in one
// transaction, and returns one result per event; by.ID is their actor. A credential that is no longer
// valid → ErrUnauthorized, one whose role does not allow it (any more) → ErrForbidden, here and in
// every method that takes by. An event id that is stored already gives its existing seq and ts with
// Existed = true (idempotent retry, PROTOCOL.md §4.1), also when the other events are new. seq starts at
// 1 and is strictly increasing per room. No event, a malformed one or the same id twice → ErrBadInput;
// new events that do not all fit into the room → ErrRoomFull. A full disk → ErrStorageFull; the
// transaction is rolled back and the room stays readable.
func (st *Store) AppendEvents(ctx context.Context, roomID string, by Credential, evs []NewEvent, now int64) (results []AppendResult, err error) {
	defer func() { err = mapDiskFull(err) }()
	if by.ID == "" || len(by.ID) > 64 || !validNewEvents(evs) {
		return nil, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return nil, err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()
	// Before the transaction, because reclaimWAL needs the size and cannot run inside one. Nothing
	// else writes events while r.mu is held.
	results, size, err := findStored(ctx, r.db, evs)
	if err != nil {
		return nil, err
	}
	switch {
	case size > largeWrite:
		st.emptyWAL(ctx, r, roomID)
	case size > 0:
		st.reclaimWAL(ctx, r, roomID, size)
	}

	defer func() {
		if err != nil { // after the rollback
			st.dropFailedWrite(ctx, r, roomID)
		}
	}()
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := st.checkCredential(ctx, tx, by, RoleEdit); err != nil {
		return nil, err
	}
	if size == 0 {
		r.noteActivity(now)
		return results, nil // retries add no data, so a full room answers them too
	}
	if err := st.checkRoomSize(ctx, r, roomID, tx, size); err != nil {
		return nil, err
	}
	if err := insertEvents(ctx, tx, by.ID, evs, results, now); err != nil {
		return nil, err
	}
	if err := st.checkUsedPages(ctx, tx); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit: %w", err)
	}
	r.noteActivity(now)
	st.refreshSize(ctx, r, roomID)
	return results, nil
}

// validNewEvents reports whether evs has at least one event, every event an id and a blob, and no id
// is there twice.
func validNewEvents(evs []NewEvent) bool {
	seen := make(map[string]bool, len(evs))
	for _, ev := range evs {
		if !crypto.ValidRoomID(ev.ID) || ev.Blob == "" || seen[ev.ID] {
			return false
		}
		seen[ev.ID] = true
	}
	return len(evs) > 0
}

// findStored returns the results of the events that are stored already, empty ones for the others, and
// the size of the blobs of those.
func findStored(ctx context.Context, db *sql.DB, evs []NewEvent) (results []AppendResult, size int64, err error) {
	results = make([]AppendResult, len(evs))
	for i, ev := range evs {
		res := &results[i]
		err := db.QueryRowContext(ctx, `SELECT seq, ts FROM events WHERE id = ?`, ev.ID).Scan(&res.Seq, &res.TS)
		switch {
		case err == nil:
			res.Existed = true
		case errors.Is(err, sql.ErrNoRows):
			size += int64(len(ev.Blob))
		default:
			return nil, 0, fmt.Errorf("lookup event id: %w", err)
		}
	}
	return results, size, nil
}

// insertEvents writes the events whose result is not Existed and fills in their results.
func insertEvents(ctx context.Context, tx *sql.Tx, actor string, evs []NewEvent, results []AppendResult, now int64) error {
	var seq int64
	if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&seq); err != nil {
		return fmt.Errorf("read last_seq: %w", err)
	}
	for i, ev := range evs {
		if results[i].Existed {
			continue
		}
		seq++
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO events (seq, id, actor, ts, blob) VALUES (?, ?, ?, ?, ?)`,
			seq, ev.ID, actor, now, ev.Blob); err != nil {
			return fmt.Errorf("insert event: %w", err)
		}
		results[i] = AppendResult{Seq: seq, TS: now}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE room SET last_seq = ? WHERE id = 1`, seq); err != nil {
		return fmt.Errorf("update last_seq: %w", err)
	}
	return nil
}

// Events returns the stored envelopes with seq > after in seq order, plus the room's lastSeq.
// The slice is empty and non-nil when there are none. after < 0 or limit outside 1–1000 →
// ErrBadInput.
func (st *Store) Events(ctx context.Context, roomID string, after int64, limit int) ([]events.Envelope, int64, error) {
	return st.EventsPage(ctx, roomID, after, limit, 0)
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

// PutSnapshot stores a snapshot of by under the writer lock, then keeps the snapshotsKept newest
// snapshots and compacts old events (PROTOCOL.md §6.3): an event is deleted only when its seq is
// at or below the oldest kept snapshot minus snapshotOverlap and it is older than
// eventMinAgeMillis at now. upToSeq < 1, an empty blob or formatVersion < 1 → ErrBadInput;
// upToSeq > lastSeq or at or below the newest stored snapshot → ErrConflict; an upToSeq that is
// already stored commits nothing and returns stored = false, so the stored snapshot always wins. now
// is the server clock in milliseconds. After the commit it runs PRAGMA incremental_vacuum (outside the
// transaction) to give the freed pages back to the file; a vacuum error is logged with the room id
// and does not fail the request. last_seq and idempotency for recent event ids are unaffected —
// note that an event id older than the compaction point may be appended again (accepted: clients
// retry within seconds, not after 1 000 events). A full disk → ErrStorageFull.
func (st *Store) PutSnapshot(ctx context.Context, roomID string, by Credential, upToSeq int64, blob string, formatVersion int, now int64) (stored bool, err error) {
	defer func() { err = mapDiskFull(err) }()
	if upToSeq < 1 || blob == "" || formatVersion < 1 {
		return false, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return false, err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()
	if len(blob) > largeWrite {
		st.emptyWAL(ctx, r, roomID)
	}

	defer func() {
		if err != nil { // after the rollback
			st.dropFailedWrite(ctx, r, roomID)
		}
	}()
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("begin snapshot tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := st.checkCredential(ctx, tx, by, RoleEdit); err != nil {
		return false, err
	}
	var lastSeq int64
	if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&lastSeq); err != nil {
		return false, fmt.Errorf("read last_seq: %w", err)
	}
	if upToSeq > lastSeq {
		return false, ErrConflict
	}
	var newest int64
	err = tx.QueryRowContext(ctx, `SELECT up_to_seq FROM snapshots ORDER BY up_to_seq DESC LIMIT 1`).Scan(&newest)
	switch {
	case err == nil && upToSeq <= newest:
		// Older than the stored snapshot → refused. At the same position → the stored snapshot
		// stays and nothing is written (a second writer at the same point may be wrong).
		if upToSeq == newest {
			r.noteActivity(now)
			return false, nil
		}
		return false, ErrConflict
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return false, fmt.Errorf("read snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO snapshots (up_to_seq, blob, ts, format_version) VALUES (?, ?, ?, ?)`,
		upToSeq, blob, now, formatVersion); err != nil {
		return false, fmt.Errorf("write snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM snapshots WHERE up_to_seq NOT IN (SELECT up_to_seq FROM snapshots ORDER BY up_to_seq DESC LIMIT ?)`,
		snapshotsKept); err != nil {
		return false, fmt.Errorf("prune snapshots: %w", err)
	}
	var oldest int64
	if err := tx.QueryRowContext(ctx, `SELECT MIN(up_to_seq) FROM snapshots`).Scan(&oldest); err != nil {
		return false, fmt.Errorf("read oldest snapshot: %w", err)
	}
	if cutoff := oldest - snapshotOverlap; cutoff > 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM events WHERE seq <= ? AND ts < ?`,
			cutoff, now-eventMinAgeMillis); err != nil {
			return false, fmt.Errorf("compact events: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("commit snapshot tx: %w", err)
	}
	r.noteActivity(now)

	if _, err := r.db.ExecContext(ctx, `PRAGMA incremental_vacuum`); err != nil {
		st.log.Warn("incremental_vacuum after snapshot", "room", roomID, "err", err)
	}
	st.refreshSize(ctx, r, roomID)
	return true, nil
}
