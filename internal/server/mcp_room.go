package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/store"
)

// A decrypted board can need many times the memory of its stored form, so /mcp holds few at once
// (PROTOCOL.md §11.2, DECISIONS.md D-030). A call that finds no place waits for memoryWait.
const (
	maxOpenBoards              = 2
	maxOpenBoardsPerConnection = 1
	// maxWaitingCalls is how many calls may wait for a place. A call that waits keeps its connection to
	// the server, so without a bound they would take all of them from everybody else (P3-REVIEW). It is
	// well below the connections that are left beside maxStreams. An AI app sends some calls at the same
	// time, and maxWaitingCallsPerConnection is above that.
	maxWaitingCalls              = 32
	maxWaitingCallsPerConnection = 16
	// firstWaitingCalls of these places are only for the first waiting call of a connection: some busy AI
	// apps cannot take every place, and an app with a single call still waits. They are more than the
	// connections that one address can make in a day (recordsPerAddress).
	firstWaitingCalls = 11
	// maxCallTime is how long a call may work on its board: another one waits for the place. What it saved
	// until then stays, and the tool says so.
	maxCallTime = 20 * time.Second
	// stopGrace is how long the calls that have a board may go on when the server begins to stop. It is
	// below the time that Run gives all requests.
	stopGrace = 5 * time.Second
)

// What an AI app reads when the server cannot do what a tool asked for. The sentences of internal/mcp
// about tokens and keys are written for the bridge, where a person holds both.
var (
	errServerBusy   error = &mcp.ToolError{Msg: "The server is busy. Try again in a moment."}
	errServerStops  error = &mcp.ToolError{Msg: "The Kanished server is being restarted. Try again in a moment."}
	errCallStopped  error = &mcp.ToolError{Msg: "The call was stopped before it was done. Try again."}
	errCallTooLong  error = &mcp.ToolError{Msg: "The call took too long and was stopped."}
	errBoardFailed  error = &mcp.ToolError{Msg: "The Kanished server could not read this board. Try again in a moment."}
	errBoardUnread  error = &mcp.ToolError{Msg: "This board cannot be read through this AI app. Ask a person to remove the board from the app in Kanished and to add it again."}
	errBoardNewer   error = &mcp.ToolError{Msg: "This board was saved by a newer version of Kanished. The person who runs this server has to update it."}
	errReadOnlyNow  error = &mcp.ToolError{Msg: "This AI app can only read this board now."}
	errTextTooLarge error = &mcp.ToolError{Msg: "The text is too large to save. Shorten the text."}
)

// webRoom is one board of an AI connection for one tool call: mcp.RoomClient and mcp.EventSource over
// the store. openBoard makes it, and one goroutine at a time uses it.
//
// Rule: the room key, the token of the AI app, the list key and everything decrypted are in memory for
// one call only. They never go into a log line, an error, a cache, a field of Server, a package
// variable or a file; only stored (encrypted) data may be kept between calls. close drops them at the
// end of the call. That is best effort: Go can leave copies of a key, on the stack for example, until
// the memory is used again.
type webRoom struct {
	s      *Server
	roomID string
	key    crypto.Key
	cred   store.Credential // the room's web token, as checked for this call
	until  context.Context  // ends when the time of the call is over
	cancel func()           // ends until
	loader *mcp.Loader      // nil after close
	noted  bool             // unreadable events of this room are in the log already
	gone   map[string]bool  // the members whose token is not active any more, as of the last Load
}

// LogValue keeps the value out of every log line.
func (w *webRoom) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// newWebRoom returns the room of one call. The caller calls close when the call is over.
func (s *Server) newWebRoom(roomID string, key crypto.Key, cred store.Credential) *webRoom {
	w := &webRoom{s: s, roomID: roomID, key: key, cred: cred}
	w.until, w.cancel = context.WithTimeoutCause(s.stopped, s.callTime, errCallTooLong)
	// The Loader writes a line for every event it cannot read, and reads all of them again in every
	// call. It gets no log; Load notes them once.
	w.loader = mcp.NewLoader(w, key, roomID, w.Limits(), nil)
	return w
}

// openBoard opens one board of the connection for one call, once there is a place for it. check runs
// when the call has its place, so what it finds is not older than the wait: it authenticates the board's
// token and returns its credential, or the error of the call. Opening is activity in the room and a use
// of its token (PROTOCOL.md §11.2). The caller calls done when the call is over, also after a panic: it
// wipes the key and gives the place back. After an error, or a panic in check, the place is free already
// and done is nil. openBoard copies the key: b can be wiped at any time.
func (s *Server) openBoard(ctx context.Context, connectionID string, b *ailist.Board, check func(context.Context) (store.Credential, error)) (w *webRoom, done func(), err error) {
	release, err := s.takeBoardPlace(ctx, connectionID)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if done == nil {
			release()
		}
	}()
	cred, err := check(ctx)
	if err != nil {
		return nil, nil, err
	}
	s.touch(ctx, b.RoomID)
	if err := s.st.TouchToken(ctx, b.RoomID, cred.TokenID, s.nowMillis()); err != nil {
		s.log.Warn("touch token", "room", b.RoomID, "error", err)
	}
	w = s.newWebRoom(b.RoomID, b.Key, cred)
	return w, func() {
		defer release()
		w.close()
	}, nil
}

// takeBoardPlace waits until the connection may have one more board open; when too many calls wait
// already, it answers errServerBusy at once. The calls of one connection wait for each other first (turns):
// only one of them tries to get a place of the server, so a connection with many calls is not served
// before one with a single call. release gives the place back and can be called more than once.
func (s *Server) takeBoardPlace(ctx context.Context, connectionID string) (release func(), err error) {
	ok := s.turns.TryAcquire(connectionID, 1)
	if ok {
		if ok = s.boards.TryAcquire(connectionID, 1); !ok {
			s.turns.Release(connectionID, 1)
		}
	}
	if !ok {
		if stopWaiting, mayWait := s.waiting.take(connectionID); mayWait {
			ok = s.waitForPlace(ctx, connectionID)
			stopWaiting()
		}
	}
	release = sync.OnceFunc(func() {
		s.boards.Release(connectionID, 1)
		s.turns.Release(connectionID, 1)
	})
	switch {
	case ok && ctx.Err() == nil:
		return release, nil
	case ok:
		release()
		return nil, callEnded(ctx)
	case ctx.Err() != nil:
		return nil, callEnded(ctx)
	default:
		return nil, errServerBusy
	}
}

// waitingCalls counts the calls that wait for a board: first has the places for the first waiting call of
// each connection, more those for all others.
type waitingCalls struct{ first, more *limits.Budget }

func newWaitingCalls() waitingCalls {
	return waitingCalls{
		first: limits.NewBudget(firstWaitingCalls, 1),
		more:  limits.NewBudget(maxWaitingCalls-firstWaitingCalls, maxWaitingCallsPerConnection-1),
	}
}

// take counts one more call of the connection, or returns false when too many wait. The caller calls
// giveBack when the call does not wait any more.
func (w waitingCalls) take(connectionID string) (giveBack func(), ok bool) {
	for _, places := range []*limits.Budget{w.first, w.more} {
		if places.TryAcquire(connectionID, 1) {
			return func() { places.Release(connectionID, 1) }, true
		}
	}
	return nil, false
}

// Used returns how many calls wait.
func (w waitingCalls) Used() int64 { return w.first.Used() + w.more.Used() }

// waitForPlace waits for a place in turns and then for one in boards, for at most memoryWait.
func (s *Server) waitForPlace(ctx context.Context, connectionID string) bool {
	wait, cancel := context.WithTimeout(ctx, s.memoryWait)
	defer cancel()
	if !s.turns.Acquire(wait, connectionID, 1) {
		return false
	}
	if !s.boards.Acquire(wait, connectionID, 1) {
		s.turns.Release(connectionID, 1)
		return false
	}
	return true
}

// endWith returns a context that ends with ctx and with each of the others, for the cause of the one
// that ended. The caller calls cancel.
func endWith(ctx context.Context, others ...context.Context) (merged context.Context, cancel func()) {
	merged, end := context.WithCancelCause(ctx)
	stops := make([]func() bool, 0, len(others))
	for _, other := range others {
		if other.Err() != nil { // AfterFunc would tell it a moment later
			end(context.Cause(other))
		}
		stops = append(stops, context.AfterFunc(other, func() { end(context.Cause(other)) }))
	}
	return merged, func() {
		for _, stop := range stops {
			stop()
		}
		end(nil)
	}
}

// callEnded says why the context of a call ended.
func callEnded(ctx context.Context) error {
	var te *mcp.ToolError
	if errors.As(context.Cause(ctx), &te) {
		return te
	}
	return errCallStopped
}

// stopCalls ends the calls of /mcp when the server begins to stop: at once those that wait for a board,
// and after stopGrace those that have one.
func (s *Server) stopCalls() {
	s.stop(errServerStops)
	time.AfterFunc(s.stopGrace, func() { s.end(errServerStops) })
}

// close drops the key and the board. Every later call of a method that needs them fails.
func (w *webRoom) close() {
	w.cancel()
	w.key = crypto.Key{}
	if w.loader != nil {
		w.loader.Wipe()
		w.loader = nil
	}
}

// identity is who calls the tools on this board, with the rights its room has stored.
func (w *webRoom) identity() mcp.Identity {
	return mcp.Identity{RoomID: w.roomID, TokenID: w.cred.TokenID, Rights: w.cred.Rights}
}

// errRoomClosed is a mistake in this program: a room was used after its call.
var errRoomClosed = errors.New("the board of this call is closed")

// Load returns the board with every event that is stored now.
func (w *webRoom) Load(ctx context.Context) (*events.State, error) {
	if w.loader == nil {
		return nil, w.toolError(ctx, errRoomClosed, errBoardFailed)
	}
	ctx, cancel := endWith(ctx, w.until)
	defer cancel()
	st, err := w.loader.Refresh(ctx)
	if n := w.loader.Skipped(); n > 0 && !w.noted {
		w.noted = true
		w.s.log.Warn("mcp: events of a board are unreadable", "room", w.roomID, "events", n)
	}
	if err != nil {
		return nil, w.toolError(ctx, err, errBoardFailed)
	}
	active, err := w.s.activeTokens(ctx, w.roomID) // after the board, so that a new agent is among them
	if err != nil {
		return nil, w.toolError(ctx, err, errBoardFailed)
	}
	w.gone = mcp.RevokedAgents(st, active)
	return st, nil
}

// Revoked returns the member ids of the revoked agents, as of the last Load.
func (w *webRoom) Revoked() map[string]bool { return w.gone }

// Append encrypts p and stores it like POST …/events. Then it brings the board up to date for Applied
// and writes a snapshot when one is due; a failure there is logged and never fails the change.
func (w *webRoom) Append(ctx context.Context, p events.Payload) (int64, error) {
	if w.loader == nil {
		return 0, w.toolError(ctx, errRoomClosed, errBoardFailed)
	}
	ctx, cancel := endWith(ctx, w.until)
	defer cancel()
	id, err := crypto.NewID(16)
	if err != nil {
		return 0, w.toolError(ctx, fmt.Errorf("event id: %w", err), errBoardFailed)
	}
	blob, err := events.Encrypt(w.key, w.roomID, p)
	if err != nil {
		return 0, w.toolError(ctx, fmt.Errorf("encrypt event: %w", err), errBoardFailed)
	}
	if len(blob) > eventBlobLimit {
		return 0, errTextTooLarge
	}
	seq, _, _, err := w.s.appendEvent(ctx, w.roomID, w.cred, id, blob)
	if err != nil {
		// SQLite can fail while it commits; then nobody knows whether the event is stored.
		return 0, w.toolError(ctx, err, mcp.ErrUnconfirmed)
	}
	if _, err := w.loader.SnapshotIfDue(ctx, webSnapshots{w}); err != nil && ctx.Err() == nil {
		w.s.log.Warn("mcp: snapshot not written", "room", w.roomID, "error", err)
	}
	return seq, nil
}

// Applied reports whether the board shows the event with that seq. Append brought it up to date.
func (w *webRoom) Applied(seq int64) (applied, known bool) {
	if w.loader == nil {
		return false, false
	}
	return w.loader.Applied(seq)
}

// Info returns what the server knows about the room.
func (w *webRoom) Info(ctx context.Context) (store.RoomMeta, error) {
	m, err := w.s.st.Room(ctx, w.roomID)
	if err != nil {
		return store.RoomMeta{}, w.toolError(ctx, err, errBoardFailed)
	}
	return m, nil
}

// Limits returns the server's card and column limits.
func (w *webRoom) Limits() events.Limits {
	return events.Limits{MaxCardsPerRoom: w.s.cfg.MaxCardsPerRoom, MaxColumnsPerBoard: w.s.cfg.MaxColumnsPerBoard}
}

// Snapshot reads a stored snapshot while there is memory for it in the server's share for snapshots
// (loads). The place of the call covers the snapshot after that.
func (w *webRoom) Snapshot(ctx context.Context, before int64) (mcp.StoredSnapshot, error) {
	for {
		info, err := w.s.st.SnapshotInfo(ctx, w.roomID, before)
		if errors.Is(err, store.ErrNoSnapshot) {
			return mcp.StoredSnapshot{}, mcp.ErrNoSnapshot
		}
		if err != nil {
			return mcp.StoredSnapshot{}, err
		}
		row, err := w.loadSnapshot(ctx, info)
		if errors.Is(err, store.ErrNoSnapshot) {
			continue // newer ones replaced it in between
		}
		if err != nil {
			return mcp.StoredSnapshot{}, err
		}
		return mcp.StoredSnapshot{UpToSeq: row.UpToSeq, Blob: row.Blob, FormatVersion: row.FormatVersion}, nil
	}
}

// loadSnapshot reads the snapshot that info describes, or returns store.ErrNoSnapshot when it is gone.
func (w *webRoom) loadSnapshot(ctx context.Context, info store.SnapshotInfo) (store.SnapshotRow, error) {
	need := min(info.Size, loadMemory)
	wait, cancel := context.WithTimeout(ctx, w.s.memoryWait)
	defer cancel()
	if !w.s.loads.Acquire(wait, "", need) {
		return store.SnapshotRow{}, errBusy
	}
	defer w.s.loads.Release("", need)
	// The server deletes the oldest snapshots first, so this is the described one or nothing.
	return w.s.st.Snapshot(ctx, w.roomID, info.UpToSeq+1)
}

// Events reads one page of stored events: at most eventsPageBytes, but at least one event.
func (w *webRoom) Events(ctx context.Context, after int64, limit int) ([]events.Envelope, int64, error) {
	return w.s.st.EventsPage(ctx, w.roomID, after, limit, eventsPageBytes)
}

// FormatVersion returns the format version of this server (PROTOCOL.md §4.6).
func (w *webRoom) FormatVersion(context.Context) (int, error) { return w.s.formatVersion, nil }

// webSnapshots stores the snapshots of a webRoom like PUT …/snapshot.
type webSnapshots struct{ w *webRoom }

// ReserveSnapshot implements mcp.SnapshotMemory with the memory for snapshot uploads: a snapshot of a
// call needs as much as one that arrives. It does not wait, because the change of the call is saved.
func (k webSnapshots) ReserveSnapshot(size int) (release func(), ok bool) {
	bodies := k.w.s.snapshotBodies
	n := min(bodyCost*int64(size), snapshotBodyMemory)
	if !bodies.budget.TryAcquire("", n) {
		return nil, false
	}
	return func() {
		bodies.mu.Lock()
		defer bodies.mu.Unlock()
		bodies.budget.Release("", n)
		bodies.wake()
	}, true
}

// PutSnapshot implements mcp.SnapshotSink.
func (k webSnapshots) PutSnapshot(ctx context.Context, upToSeq int64, blob string) error {
	err := k.w.s.storeSnapshot(ctx, k.w.roomID, k.w.cred, upToSeq, blob)
	if errors.Is(err, store.ErrConflict) {
		return mcp.ErrSnapshotConflict
	}
	return err
}

// toolError turns an error into what the AI app reads. An unexpected one is logged, without anything of
// the board, and becomes unexpected.
func (w *webRoom) toolError(ctx context.Context, err, unexpected error) error {
	return w.s.boardError(ctx, w.roomID, err, unexpected)
}

// boardError is toolError for the room with that id.
func (s *Server) boardError(ctx context.Context, roomID string, err, unexpected error) error {
	var te *mcp.ToolError
	switch {
	case errors.Is(err, mcp.ErrWrongKey):
		return errBoardUnread
	case errors.Is(err, mcp.ErrOutdated):
		return errBoardNewer
	case errors.As(err, &te):
		return te
	case errors.Is(err, store.ErrRoomNotFound):
		return mcp.ErrRoomNotFound // the tools say that the board is closed, with its name
	case errors.Is(err, store.ErrUnauthorized):
		return mcp.ErrTokenInvalid // as above
	case errors.Is(err, store.ErrForbidden):
		return errReadOnlyNow
	case errors.Is(err, store.ErrRoomFull):
		s.metrics.Refused(metrics.LimitRoomSize)
		return &mcp.APIError{Status: http.StatusInsufficientStorage, Code: "room_full", Message: "room is full"}
	case errors.Is(err, store.ErrStorageFull):
		s.metrics.Refused(metrics.LimitStorage)
		return &mcp.APIError{Status: http.StatusInsufficientStorage, Code: "storage_full", Message: "storage is full"}
	case errors.Is(err, store.ErrClosed):
		return errServerStops
	case ctx.Err() != nil:
		// The store commits all of an event or, when the call ends before that, nothing.
		return callEnded(ctx)
	case errors.Is(err, errBusy):
		return errServerBusy
	}
	s.log.Error("mcp: board failed", "room", roomID, "error", err)
	return unexpected
}
