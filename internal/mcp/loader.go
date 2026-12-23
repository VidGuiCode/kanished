package mcp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// StoredSnapshot is one encrypted snapshot of a room (PROTOCOL.md §6.1).
type StoredSnapshot struct {
	UpToSeq       int64
	Blob          string
	FormatVersion int // of the client that wrote it; 0 means 1 (PROTOCOL.md §4.6)
}

// EventSource reads ciphertext from a room (the HTTP API for the bridge, the store for /mcp).
type EventSource interface {
	// Snapshot returns the newest snapshot, or with before > 0 the newest one whose UpToSeq is
	// below it. ErrNoSnapshot when there is none.
	Snapshot(ctx context.Context, before int64) (StoredSnapshot, error)
	// Events returns up to limit envelopes after seq `after`, in seq order, and the room's lastSeq.
	Events(ctx context.Context, after int64, limit int) (envs []events.Envelope, lastSeq int64, err error)
	// FormatVersion returns the server's format version as it is now (PROTOCOL.md §4.6).
	FormatVersion(ctx context.Context) (int, error)
}

// ErrNoSnapshot is returned by EventSource.Snapshot when the room has no such snapshot.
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
	last      mark // the event at the cursor; zero when the log did not show it yet (a snapshot ends there)
	started   bool
	skipped   int
	unknown   bool  // a skipped event opened but its payload is unknown: perhaps a newer format (PROTOCOL.md §4.6)
	outdated  bool  // the server runs a newer format version: this program writes no snapshot any more
	snapUpTo  int64 // upToSeq of the snapshot the state started from (0: none), then of the last one written or refused as too large
	decrypted int   // snapshot or events that opened with the key, over the Loader's life
	failed    int   // snapshot or events that did not open (authentication failed)
	wiped     bool  // Wipe was called: the Loader reads nothing any more
	putAfter  int64 // no snapshot is written before this seq: the last upload did not finish in time
}

// mark names one stored event. An event that is sent again after a restored backup keeps its id and
// can even get its old seq, after other events than before; its ts is new.
type mark struct {
	id string
	ts int64
}

func markOf(env events.Envelope) mark { return mark{id: env.ID, ts: env.TS} }

// NewLoader returns a Loader for one room. log nil discards.
func NewLoader(src EventSource, key crypto.Key, roomID string, l events.Limits, log *slog.Logger) *Loader {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Loader{src: src, key: key, roomID: roomID, limits: l, log: log}
}

// errReplaced reports that the server's log ends before the cursor or holds another event there: the
// room was restored from a backup, so the state holds events that no longer exist.
var errReplaced = errors.New("the log does not hold the last applied event")

// errWiped is returned by a Loader after Wipe.
var errWiped = errors.New("the board of this call is closed")

// Wipe drops the key and the board. /mcp calls it at the end of every call, because nothing of a room
// may stay in memory there. Refresh and SnapshotIfDue then return an error. Best effort: Go may have
// made copies of the key, on the stack for example, that are only overwritten when the memory is used
// again.
func (l *Loader) Wipe() {
	l.key = crypto.Key{}
	l.state, l.started, l.wiped = nil, false, true
	l.cursor, l.last = 0, mark{}
}

// historyGap reports that the events between the cursor and from are not stored any more.
type historyGap struct{ from int64 }

func (g *historyGap) Error() string { return fmt.Sprintf("events before %d are missing", g.from) }

// Refresh brings the state up to date and returns it. Not safe for concurrent use. A transport
// error is returned as it is; the next call continues from the last applied event. When nothing
// at all opened with the key but something failed, it returns ErrWrongKey.
//
// A load whose snapshot was never compared with the log is not continued after an error but started
// again: the log can be another one by the next call, and nothing would show it.
//
// The state is never built over a hole. When the server compacted events this Loader did not see
// yet, or no longer holds the last applied event (a restored backup), the state is dropped and
// loaded again from the snapshot, once in a call. The first load does the same when the backup was
// restored between two of its requests. When no readable snapshot covers the hole, the error says from
// which event on the history exists; when the log was replaced once more, the error asks to try
// again. The next call then starts over.
func (l *Loader) Refresh(ctx context.Context) (*events.State, error) {
	if l.wiped {
		return nil, errWiped
	}
	fresh := !l.started
	if fresh {
		if err := l.start(ctx); err != nil {
			return nil, err
		}
	}
	var gap *historyGap
	err := l.catchUp(ctx, !fresh)
	if errors.Is(err, errReplaced) || (!fresh && errors.As(err, &gap)) {
		l.log.Warn("the event log does not continue the loaded board, loading it again")
		if err := l.start(ctx); err != nil {
			return nil, err
		}
		err = l.catchUp(ctx, false)
	}
	wrongKey := l.decrypted == 0 && l.failed > 0
	if errors.As(err, &gap) {
		l.started = false
		if wrongKey {
			return nil, ErrWrongKey
		}
		l.log.Warn("history is incomplete", "first_event", gap.from)
		return nil, errHistoryMissing(gap.from)
	}
	replaced := errors.Is(err, errReplaced)
	if err != nil && (replaced || l.last == mark{}) {
		l.started = false
	}
	switch {
	case err != nil && !replaced:
		return nil, err
	case wrongKey:
		return nil, ErrWrongKey
	case replaced:
		return nil, errBoardReplaced()
	}
	return l.state, nil
}

// Applied reports whether the reducer applied the event with that seq to the present state, which
// must not have changed much since: only the newest audit entries are kept. known is false when the
// state does not reach the event.
func (l *Loader) Applied(seq int64) (applied, known bool) {
	if !l.started || l.cursor < seq {
		return false, false
	}
	return appliedIn(l.state, seq)
}

// appliedIn is Applied for a state: every applied event has an audit entry (PROTOCOL.md §4.5
// rule 6), an ignored one has none.
func appliedIn(st *events.State, seq int64) (applied, known bool) {
	if st.LastSeq < seq {
		return false, false
	}
	for i := len(st.Audit) - 1; i >= 0; i-- {
		switch at := st.Audit[i].Seq; {
		case at == seq:
			return true, true
		case at < seq:
			return false, true
		}
	}
	return false, len(st.Audit) < events.MaxAudit
}

// start drops the state and begins again from the newest readable snapshot, or from nothing. A
// failed start leaves the Loader unstarted, so the next Refresh starts over.
func (l *Loader) start(ctx context.Context) error {
	l.started = false
	if err := l.loadSnapshot(ctx); err != nil {
		return err
	}
	l.skipped, l.unknown = 0, false
	l.started = true
	return nil
}

// catchUp applies the events after the cursor. It stops with a *historyGap at the first event that
// does not follow the cursor. With verify the first page also holds the event at the cursor, so that
// a restored log which grew past the cursor again is noticed without an extra request; errReplaced
// then says that the log is not the one the state was built from. After a snapshot the first page
// holds that event as well: it is not known yet, and the next call compares with it.
func (l *Loader) catchUp(ctx context.Context, verify bool) error {
	after := l.cursor
	if (verify || l.last == mark{}) && after > 0 {
		after--
	}
	stalled := false
	for {
		envs, lastSeq, err := l.src.Events(ctx, after, eventPage)
		if err != nil {
			return err
		}
		if lastSeq < l.cursor || (after < l.cursor && !l.sameLog(envs)) {
			return errReplaced
		}
		start := l.cursor
		for _, env := range envs {
			if env.Seq <= l.cursor {
				continue
			}
			if env.Seq != l.cursor+1 {
				l.testKey(env)
				return &historyGap{from: env.Seq}
			}
			l.applyOne(env)
			l.cursor, l.last = env.Seq, markOf(env)
		}
		if l.cursor >= lastSeq {
			return nil
		}
		// The server reads the events first and lastSeq after them, so an event stored in between is
		// missing from the page. The next page holds it; when that one has nothing new either, the
		// events up to lastSeq are gone.
		if l.cursor > start {
			stalled = false
		} else if stalled {
			return &historyGap{from: lastSeq + 1}
		} else {
			stalled = true
		}
		after = l.cursor
	}
}

// sameLog reports whether the page, asked from the cursor on, holds the event the state ends with.
// The first page after a snapshot tells which event that is.
func (l *Loader) sameLog(envs []events.Envelope) bool {
	for _, env := range envs {
		if env.Seq == l.cursor {
			if l.last == (mark{}) {
				l.last = markOf(env)
			}
			return markOf(env) == l.last
		}
	}
	return l.last == mark{}
}

// testKey opens an event that is not applied, only to tell a wrong key from a missing history.
func (l *Loader) testKey(env events.Envelope) {
	switch _, err := crypto.Open(l.key, l.roomID, crypto.PurposeEvent, env.Blob); {
	case err == nil:
		l.decrypted++
	case errors.Is(err, crypto.ErrDecrypt):
		l.failed++
	}
}

// Skipped counts events that could not be decrypted or decoded.
func (l *Loader) Skipped() int { return l.skipped }

// loadSnapshot starts the state from the newest snapshot. When that one is unreadable it tries the
// one behind it, once, and else starts from nothing (PROTOCOL.md §6.3). A snapshot of a newer
// format version is refused: this program cannot know what it holds.
func (l *Loader) loadSnapshot(ctx context.Context) error {
	l.state, l.cursor, l.snapUpTo = events.NewState(l.limits), 0, 0
	l.last, l.putAfter = mark{}, 0
	var before int64
	for range 2 {
		snap, err := l.src.Snapshot(ctx, before)
		if errors.Is(err, ErrNoSnapshot) {
			break
		}
		if err != nil {
			return err
		}
		if snap.FormatVersion > events.FormatVersion {
			l.outdated = true
			return ErrOutdated
		}
		if st := l.readSnapshot(snap); st != nil {
			l.state, l.cursor, l.snapUpTo = st, snap.UpToSeq, snap.UpToSeq
			return nil
		}
		l.log.Warn("snapshot unreadable", "up_to_seq", snap.UpToSeq)
		before = snap.UpToSeq
		if before < 1 {
			break
		}
	}
	if before > 0 {
		l.log.Warn("snapshot unreadable, loading from events")
	}
	return nil
}

// readSnapshot opens and parses one snapshot, or returns nil when it does not open, does not parse
// or does not cover its own position.
func (l *Loader) readSnapshot(snap StoredSnapshot) *events.State {
	plain, err := crypto.Open(l.key, l.roomID, crypto.PurposeSnapshot, snap.Blob)
	if err != nil {
		if errors.Is(err, crypto.ErrDecrypt) {
			l.failed++
		}
		return nil
	}
	l.decrypted++
	st, err := events.LoadState(plain, l.limits)
	if err != nil || st.LastSeq != snap.UpToSeq {
		return nil
	}
	return st
}

// applyOne decrypts and applies one envelope. An event that does not open or decode is skipped,
// but lastSeq still moves on, as in the browser (FR-E2E-05).
func (l *Loader) applyOne(env events.Envelope) {
	p, err := events.Decrypt(l.key, l.roomID, env)
	if err != nil {
		if errors.Is(err, crypto.ErrDecrypt) {
			l.failed++
		} else if !errors.Is(err, crypto.ErrBadBlob) && !errors.Is(err, crypto.ErrUnsupportedVersion) {
			// It opened, but this program does not know the payload inside: junk, or an event of a
			// newer format version. SnapshotIfDue asks the server which (PROTOCOL.md §4.6).
			l.decrypted++
			l.unknown = true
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
