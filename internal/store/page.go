package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/events"
)

// EventsPage is Events with a second bound: it stops before the page's blobs exceed maxBytes, so
// the size of a page does not depend on the size of the events. The first event is always
// returned, whatever its size; maxBytes < 1 means no bound. A caller reads on from the last seq
// of the page until it reaches lastSeq (PROTOCOL.md §6.1).
func (st *Store) EventsPage(ctx context.Context, roomID string, after int64, limit int, maxBytes int64) ([]events.Envelope, int64, error) {
	if after < 0 || limit < 1 || limit > 1000 {
		return nil, 0, ErrBadInput
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return nil, 0, err
	}
	defer st.release(r)

	out, err := readPage(ctx, r.db, after, limit, maxBytes)
	if err != nil {
		return nil, 0, err
	}
	var lastSeq int64
	if err := r.db.QueryRowContext(ctx, `SELECT last_seq FROM room WHERE id = 1`).Scan(&lastSeq); err != nil {
		return nil, 0, fmt.Errorf("read last_seq: %w", err)
	}
	return out, lastSeq, nil
}

// readPage reads the rows of one page. The connection is free again when it returns.
func readPage(ctx context.Context, db *sql.DB, after int64, limit int, maxBytes int64) (out []events.Envelope, err error) {
	rows, err := db.QueryContext(ctx,
		`SELECT seq, id, actor, ts, blob FROM events WHERE seq > ? ORDER BY seq LIMIT ?`, after, limit)
	if err != nil {
		return nil, fmt.Errorf("read events: %w", err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			out, err = nil, fmt.Errorf("close rows: %w", cerr)
		}
	}()
	out = []events.Envelope{}
	var size int64
	for rows.Next() {
		var env events.Envelope
		if err := rows.Scan(&env.Seq, &env.ID, &env.Actor, &env.TS, &env.Blob); err != nil {
			return nil, fmt.Errorf("scan event: %w", err)
		}
		size += int64(len(env.Blob))
		if maxBytes > 0 && size > maxBytes && len(out) > 0 {
			return out, nil
		}
		out = append(out, env)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate events: %w", err)
	}
	return out, nil
}

// SnapshotInfo describes a stored snapshot without its blob.
type SnapshotInfo struct {
	UpToSeq       int64
	FormatVersion int
	Size          int64 // length of the blob
}

// SnapshotInfo returns the description of the snapshot that Snapshot returns for the same
// arguments, without reading its blob. None → ErrNoSnapshot.
func (st *Store) SnapshotInfo(ctx context.Context, roomID string, before int64) (SnapshotInfo, error) {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return SnapshotInfo{}, err
	}
	defer st.release(r)
	var info SnapshotInfo
	err = r.db.QueryRowContext(ctx, `SELECT up_to_seq, format_version, octet_length(blob) FROM snapshots
WHERE ? <= 0 OR up_to_seq < ? ORDER BY up_to_seq DESC LIMIT 1`,
		before, before).Scan(&info.UpToSeq, &info.FormatVersion, &info.Size)
	if errors.Is(err, sql.ErrNoRows) {
		return SnapshotInfo{}, ErrNoSnapshot
	}
	if err != nil {
		return SnapshotInfo{}, fmt.Errorf("read snapshot info: %w", err)
	}
	return info, nil
}

// SnapshotPiece returns up to size bytes of a snapshot's blob, from off on. A stored snapshot
// never changes, so the pieces of one fit together; when it was deleted since → ErrNoSnapshot.
func (st *Store) SnapshotPiece(ctx context.Context, roomID string, upToSeq, off, size int64) ([]byte, error) {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return nil, err
	}
	defer st.release(r)
	var b []byte
	// As a BLOB: SQLite then finds the position without counting the characters before it.
	err = r.db.QueryRowContext(ctx, `SELECT substr(CAST(blob AS BLOB), ?, ?) FROM snapshots WHERE up_to_seq = ?`,
		off+1, size, upToSeq).Scan(&b)
	if errors.Is(err, sql.ErrNoRows) || err == nil && len(b) == 0 {
		return nil, ErrNoSnapshot
	}
	if err != nil {
		return nil, fmt.Errorf("read snapshot piece: %w", err)
	}
	return b, nil
}
