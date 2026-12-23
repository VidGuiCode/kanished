package mcp

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// SnapshotEvery is the snapshot threshold of PROTOCOL.md §6.3.
const SnapshotEvery = 500

// snapshotPause is how many events the Loader lets pass after an upload that did not finish in time.
// The snapshot stays due, and without a pause every write tool would wait for the same slow upload.
const snapshotPause = 50

// maxSnapshotBlob is the PUT body limit of PROTOCOL.md §6.1 minus room for the JSON wrapper. A
// variable only so a test can lower it.
var maxSnapshotBlob = 8<<20 - 1024

// SnapshotSink stores an encrypted snapshot: HTTP PUT for the bridge, the store for /mcp.
type SnapshotSink interface {
	PutSnapshot(ctx context.Context, upToSeq int64, blob string) error
}

// SnapshotMemory is a SnapshotSink of a program that shares its memory with others. ReserveSnapshot is
// asked before a snapshot is made whose blob has size bytes. When ok is false there is no memory now,
// and a later change tries again. release gives the memory back.
type SnapshotMemory interface {
	ReserveSnapshot(size int) (release func(), ok bool)
}

// ErrSnapshotConflict is returned by a sink when the server answers 409 (a newer snapshot exists).
var ErrSnapshotConflict = errors.New("snapshot conflict")

// ErrSnapshotLate is returned by a sink when the upload did not finish in its time.
var ErrSnapshotLate = errors.New("the snapshot upload took too long")

// ErrSnapshotTooLarge is returned by a sink when the answer is 413: the server, or a proxy with a
// lower body limit in front of it, does not take a body of this size.
var ErrSnapshotTooLarge = errors.New("snapshot too large")

// SnapshotIfDue refreshes the state and writes a snapshot through sink when
// state.LastSeq - snapUpTo >= SnapshotEvery. It returns whether a snapshot was written.
// Callers call it only for edit tokens, after a successful Append, under their own lock.
// A board with missing history is never written: Refresh returns an error for it.
// It never logs the plaintext, the blob or the key.
func (l *Loader) SnapshotIfDue(ctx context.Context, sink SnapshotSink) (bool, error) {
	st, err := l.Refresh(ctx)
	if err != nil {
		return false, err
	}
	if st.LastSeq-l.snapUpTo < SnapshotEvery || st.LastSeq < l.putAfter {
		return false, nil
	}
	if ok, err := l.sameFormat(ctx); err != nil || !ok {
		return false, err
	}
	// Most boards over the limit are far over it, and making their text takes several times its size.
	size, fits, err := st.JSONSize(base64.RawURLEncoding.DecodedLen(maxSnapshotBlob) - blobOverhead)
	if err != nil {
		return false, fmt.Errorf("snapshot: %w", err)
	}
	if !fits {
		// It is counted again after 500 more events.
		l.log.Warn("snapshot too large")
		l.snapUpTo = st.LastSeq
		return false, nil
	}
	if m, ok := sink.(SnapshotMemory); ok {
		release, ok := m.ReserveSnapshot(base64.RawURLEncoding.EncodedLen(size + blobOverhead))
		if !ok {
			l.putAfter = st.LastSeq + snapshotPause
			return false, nil
		}
		defer release()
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
	switch err := sink.PutSnapshot(ctx, st.LastSeq, blob); {
	case err == nil:
		l.snapUpTo = st.LastSeq
		return true, nil
	case errors.Is(err, ErrSnapshotConflict):
		// Another client stored a newer snapshot; wait for 500 more events.
		l.snapUpTo = st.LastSeq
		return false, nil
	case errors.Is(err, ErrSnapshotLate):
		l.putAfter = st.LastSeq + snapshotPause
		return false, err
	case errors.Is(err, ErrSnapshotTooLarge):
		// A board of this size is refused again, so wait for 500 more events.
		l.log.Warn("snapshot too large", "bytes", len(blob))
		l.snapUpTo = st.LastSeq
		return false, nil
	default:
		return false, err
	}
}

// sameFormat reports whether this program may write snapshots (PROTOCOL.md §4.6). An event that
// does not decrypt never stops them: every client fails on it in the same way. After an event that
// opened but is unknown, the server's present format version decides: when it is this program's own,
// the event was junk; when it is newer, a snapshot without the event would lose a change.
func (l *Loader) sameFormat(ctx context.Context) (bool, error) {
	if l.outdated {
		return false, nil
	}
	if !l.unknown {
		return true, nil
	}
	v, err := l.src.FormatVersion(ctx)
	if err != nil {
		return false, err
	}
	if v > events.FormatVersion {
		l.outdated = true
		l.log.Warn("snapshots stopped: the server runs a newer format version", "server_format", v)
		return false, nil
	}
	l.unknown = false
	return true, nil
}
