package mcp

import (
	"context"
	"errors"
	"io"
	"log/slog"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// EventSource reads ciphertext from a room (the HTTP API for the bridge, the store for /mcp).
type EventSource interface {
	// Snapshot returns the newest snapshot, or ErrNoSnapshot when the room has none.
	Snapshot(ctx context.Context) (upToSeq int64, blob string, err error)
	// Events returns up to limit envelopes after seq `after`, in seq order, and the room's lastSeq.
	Events(ctx context.Context, after int64, limit int) (envs []events.Envelope, lastSeq int64, err error)
}

// ErrNoSnapshot is returned by EventSource.Snapshot when the room has no snapshot.
var ErrNoSnapshot = errors.New("no snapshot")

// eventPage is the number of events the Loader asks for at once (the API maximum, PROTOCOL.md §6.1).
const eventPage = 1000

// Loader turns a room's snapshot and encrypted events into a board state (PROTOCOL.md §6.3). It
// keeps the state between calls and only fetches the events after its cursor. Shared by the bridge
// and /mcp. Never logs a payload, a blob, the key or a plaintext.
type Loader struct {
	src    EventSource
	key    crypto.Key
	roomID string
	limits events.Limits
	log    *slog.Logger

	state     *events.State
	cursor    int64
	started   bool
	skipped   int
	snapUpTo  int64 // upToSeq of the snapshot the state started from (0: none or unreadable), then of the last one written
	decrypted int   // snapshot or events that opened with the key, over the Loader's life
	failed    int   // snapshot or events that did not open (authentication failed)
}

// NewLoader returns a Loader for one room. log nil discards.
func NewLoader(src EventSource, key crypto.Key, roomID string, l events.Limits, log *slog.Logger) *Loader {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Loader{src: src, key: key, roomID: roomID, limits: l, log: log}
}

// Refresh brings the state up to date and returns it. Not safe for concurrent use. A transport
// error is returned as it is; the next call continues from the last applied event. When nothing
// at all opened with the key but something failed, it returns ErrWrongKey.
func (l *Loader) Refresh(ctx context.Context) (*events.State, error) {
	if !l.started {
		if err := l.loadSnapshot(ctx); err != nil {
			return nil, err
		}
		l.started = true
	}
	reloaded := false
	for {
		envs, lastSeq, err := l.src.Events(ctx, l.cursor, eventPage)
		if err != nil {
			return nil, err
		}
		if lastSeq < l.cursor && !reloaded {
			// The operator restored an older backup: events in this state are gone and their
			// seqs are given out again (PROTOCOL.md §7).
			if err := l.reload(ctx); err != nil {
				return nil, err
			}
			reloaded = true
			continue
		}
		for _, env := range envs {
			if env.Seq <= l.cursor {
				continue
			}
			l.applyOne(env)
			l.cursor = env.Seq
		}
		if len(envs) == 0 || l.cursor >= lastSeq {
			break
		}
	}
	if l.decrypted == 0 && l.failed > 0 {
		return nil, ErrWrongKey
	}
	return l.state, nil
}

// Skipped counts events that could not be decrypted or decoded.
func (l *Loader) Skipped() int { return l.skipped }

// reload starts the state again from the room's snapshot. On an error the old state stays, and the
// next Refresh finds the same difference.
func (l *Loader) reload(ctx context.Context) error {
	old := l.snapUpTo
	l.snapUpTo = 0
	if err := l.loadSnapshot(ctx); err != nil {
		l.snapUpTo = old
		return err
	}
	return nil
}

// loadSnapshot starts the state from the newest snapshot, or from nothing.
func (l *Loader) loadSnapshot(ctx context.Context) error {
	upTo, blob, err := l.src.Snapshot(ctx)
	if errors.Is(err, ErrNoSnapshot) {
		l.state, l.cursor = events.NewState(l.limits), 0
		return nil
	}
	if err != nil {
		return err
	}
	plain, err := crypto.Open(l.key, l.roomID, crypto.PurposeSnapshot, blob)
	if err == nil {
		l.decrypted++
		st, perr := events.LoadState(plain, l.limits)
		if perr == nil {
			l.state, l.cursor, l.snapUpTo = st, upTo, upTo
			return nil
		}
	} else if errors.Is(err, crypto.ErrDecrypt) {
		l.failed++
	}
	l.log.Warn("snapshot unreadable, loading from events")
	l.state, l.cursor = events.NewState(l.limits), 0
	return nil
}

// applyOne decrypts and applies one envelope. An event that does not open or decode is skipped,
// but lastSeq still moves on, as in the browser (FR-E2E-05).
func (l *Loader) applyOne(env events.Envelope) {
	p, err := events.Decrypt(l.key, l.roomID, env)
	if err != nil {
		if errors.Is(err, crypto.ErrDecrypt) {
			l.failed++
		} else if !errors.Is(err, crypto.ErrBadBlob) && !errors.Is(err, crypto.ErrUnsupportedVersion) {
			l.decrypted++ // it opened; the payload inside is bad
		}
		l.skipped++
		l.log.Warn("event unreadable", "seq", env.Seq)
		if env.Seq > l.state.LastSeq {
			l.state.LastSeq = env.Seq
		}
		return
	}
	l.decrypted++
	l.state.Apply(env, p)
}
