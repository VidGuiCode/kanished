package mcp

import (
	"context"
	"errors"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// SnapshotEvery is the snapshot threshold of PROTOCOL.md §6.3.
const SnapshotEvery = 500

// maxSnapshotBlob is the PUT body limit of PROTOCOL.md §6.1 minus room for the JSON wrapper. A
// variable only so a test can lower it.
var maxSnapshotBlob = 8<<20 - 1024

// SnapshotSink stores an encrypted snapshot: HTTP PUT for the bridge, the store for /mcp.
type SnapshotSink interface {
	PutSnapshot(ctx context.Context, upToSeq int64, blob string) error
}

// ErrSnapshotConflict is returned by a sink when the server answers 409 (a newer snapshot exists).
var ErrSnapshotConflict = errors.New("snapshot conflict")

// ErrSnapshotTooLarge is returned by a sink when the answer is 413: the server, or a proxy with a
// lower body limit in front of it, does not take a body of this size.
var ErrSnapshotTooLarge = errors.New("snapshot too large")

// SnapshotIfDue refreshes the state and writes a snapshot through sink when
// state.LastSeq - snapUpTo >= SnapshotEvery. It returns whether a snapshot was written.
// Callers call it only for edit tokens, after a successful Append, under their own lock.
// It never logs the plaintext, the blob or the key.
func (l *Loader) SnapshotIfDue(ctx context.Context, sink SnapshotSink) (bool, error) {
	st, err := l.Refresh(ctx)
	if err != nil {
		return false, err
	}
	if st.LastSeq-l.snapUpTo < SnapshotEvery {
		return false, nil
	}
	if n := l.Skipped(); n > 0 {
		// A snapshot without these events would let the server drop them for good.
		l.log.Warn("snapshot skipped: unreadable events", "skipped", n)
		return false, nil
	}
	plain, err := st.CanonicalJSON()
	if err != nil {
		return false, fmt.Errorf("snapshot: %w", err)
	}
	blob, err := crypto.Seal(l.key, l.roomID, crypto.PurposeSnapshot, plain)
	clear(plain)
	if err != nil {
		return false, fmt.Errorf("snapshot: %w", err)
	}
	if len(blob) > maxSnapshotBlob {
		// Each attempt encodes and encrypts the whole board: wait for 500 more events.
		l.log.Warn("snapshot too large", "bytes", len(blob))
		l.snapUpTo = st.LastSeq
		return false, nil
	}
	switch err := sink.PutSnapshot(ctx, st.LastSeq, blob); {
	case err == nil:
		l.snapUpTo = st.LastSeq
		return true, nil
	case errors.Is(err, ErrSnapshotConflict):
		// Another client stored a newer snapshot; wait for 500 more events.
		l.snapUpTo = st.LastSeq
		return false, nil
	case errors.Is(err, ErrSnapshotTooLarge):
		// As above: a board of this size is refused again, so wait for 500 more events.
		l.log.Warn("snapshot too large", "bytes", len(blob))
		l.snapUpTo = st.LastSeq
		return false, nil
	default:
		return false, err
	}
}
