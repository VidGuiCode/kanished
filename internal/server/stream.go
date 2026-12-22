package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// catchUpPage and catchUpBytes bound how many stored events the stream reads per page during
// catch-up. A page stays in memory until the client took it, so it is small.
const (
	catchUpPage  = 500
	catchUpBytes = 256 << 10
)

// Open streams are bounded for the whole server, per client address and per credential of a room
// (PROTOCOL.md §7, D-030).
const (
	maxStreams              = 350
	maxStreamsPerAddress    = 150
	maxStreamsPerCredential = 200
)

// streamRetryAfter is the Retry-After of a stream refused because too many are open.
const streamRetryAfter = 10

// streamLimits counts the open streams.
type streamLimits struct {
	address, credential *limits.Budget
}

func newStreamLimits(total, perAddress, perCredential int64) *streamLimits {
	return &streamLimits{
		address:    limits.NewBudget(total, perAddress),
		credential: limits.NewBudget(total, perCredential),
	}
}

// open takes a slot for one stream. release is nil when there is none.
func (l *streamLimits) open(address, credential string) (release func()) {
	if !l.address.TryAcquire(address, 1) {
		return nil
	}
	if !l.credential.TryAcquire(credential, 1) {
		l.address.Release(address, 1)
		return nil
	}
	return func() {
		l.credential.Release(credential, 1)
		l.address.Release(address, 1)
	}
}

// stream is one open SSE response.
type stream struct {
	s        *Server
	w        http.ResponseWriter
	rc       *http.ResponseController
	r        *http.Request
	roomID   string
	sub      *room.Subscription
	lastSent int64 // seq of the newest event the client has
}

// handleStream answers GET /api/v1/rooms/{id}/stream?after=<seq> (view role and up,
// PROTOCOL.md §7): first every stored event with seq > after, then live ones, with a keep-alive
// comment every s.keepAlive. The stream is not room activity (PROTOCOL.md §6): an idle open tab
// must not keep a room alive. The handler starts no goroutine of its own; it ends when the
// request context ends, the subscription ends (slow client, revoked credential or shutdown) or a
// write fails. Every write and flush has a deadline (statusWriter), so a client that stops
// reading ends the handler.
func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		// The route also matches HEAD, whose answer has no body: the stream would never end.
		w.Header().Set("Allow", http.MethodGet)
		httpx.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "use GET")
		return
	}
	roomID, cred, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	after := int64(0)
	if v := r.URL.Query().Get("after"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "after must be a whole number ≥ 0")
			return
		}
		after = n
	}
	release := s.streamLimits.open(s.clientKey(r), "cred:"+roomID+":"+cred.ID)
	if release == nil {
		w.Header().Set("Retry-After", strconv.Itoa(streamRetryAfter))
		httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited",
			fmt.Sprintf("Too many open connections. Try again in %d seconds.", streamRetryAfter))
		return
	}
	defer release()
	// The server's ReadTimeout (30 s) would cancel the request context and end every stream after
	// 30 s; long-lived responses clear the read deadline (AGENTS.md §10 gotcha).
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Time{}); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.log.Error("stream: clear read deadline", "room", roomID, "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return
	}
	// Subscribe before reading stored events, so nothing published during catch-up is missed.
	sub := s.hub.Subscribe(roomID, cred.ID)
	defer s.hub.Unsubscribe(sub)
	// A revoke or a link reset commits first and then ends the open streams. One that did both
	// before the subscription existed is seen here; a later one ends the subscription.
	hash, _ := bearerHash(r) // authenticate accepted it
	if _, err := s.st.Authenticate(r.Context(), roomID, hash); err != nil {
		s.writeStoreError(w, err)
		return
	}
	s.streams.Add(1)
	defer s.streams.Add(-1)

	st := &stream{s: s, w: w, rc: rc, r: r, roomID: roomID, sub: sub, lastSent: after}
	if st.start() && st.catchUp() {
		st.live()
	}
}

// start sends the headers and a first comment: some browsers hand the response to the page only
// when its first body byte arrives.
func (st *stream) start() bool {
	h := st.w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no")
	h.Set("Connection", "keep-alive")
	st.w.WriteHeader(http.StatusOK)
	return st.comment("ok")
}

// comment sends an SSE comment, which clients ignore.
func (st *stream) comment(text string) bool {
	if _, err := io.WriteString(st.w, ": "+text+"\n\n"); err != nil {
		return false
	}
	return st.rc.Flush() == nil
}

// catchUp sends the stored events with seq > lastSent in pages. It returns false when the stream
// has to end; the client then reconnects and continues where it was.
func (st *stream) catchUp() bool {
	share := shareOf(st.r)
	for first := true; ; first = false {
		if !share.take(st.r.Context(), readCost*catchUpBytes) {
			return false
		}
		evs, lastSeq, err := st.s.st.EventsPage(st.r.Context(), st.roomID, st.lastSent, catchUpPage, catchUpBytes)
		if err != nil {
			// Headers are already sent; the client reconnects and catches up.
			st.s.log.Warn("stream catch-up failed", "room", st.roomID, "error", err)
			return false
		}
		if first && st.lastSent > lastSeq && !st.reset(lastSeq) {
			return false
		}
		share.shrink(pageSize(evs))
		for _, env := range evs {
			b, err := json.Marshal(env)
			if err != nil {
				st.s.log.Error("stream: marshal envelope", "room", st.roomID, "error", err)
				return false
			}
			// The channel is not read yet, so a revoked credential is noticed here.
			if st.sub.Ended() || writeSSE(st.w, "event", b) != nil {
				return false
			}
			st.lastSent = env.Seq
		}
		if st.rc.Flush() != nil {
			return false
		}
		if len(evs) == 0 || st.lastSent >= lastSeq {
			share.shrink(0)
			return true
		}
		evs = nil // the next page may wait for its share; this one must not stay in memory
		share.shrink(0)
	}
}

// reset tells a client that it is ahead of the room: the operator restored an older backup, and
// what the client has after lastSeq is gone (PROTOCOL.md §7).
func (st *stream) reset(lastSeq int64) bool {
	st.lastSent = lastSeq
	return writeSSE(st.w, "reset", fmt.Appendf(nil, `{"lastSeq":%d}`, lastSeq)) == nil
}

// live sends what the hub publishes until the stream ends.
func (st *stream) live() {
	ticker := time.NewTicker(st.s.keepAlive)
	defer ticker.Stop()
	for {
		select {
		case <-st.r.Context().Done():
			return
		case m, ok := <-st.sub.C():
			if !ok {
				return // dropped as slow, credential revoked, or shutdown
			}
			sent := st.send(m)
			st.sub.Done(m)
			if !sent {
				return
			}
		case <-ticker.C:
			if !st.comment("keep-alive") {
				return
			}
		}
	}
}

// send writes one live message, unless catch-up already sent it.
func (st *stream) send(m room.Message) bool {
	if m.Event == "event" {
		if m.Seq <= st.lastSent {
			return true
		}
		st.lastSent = m.Seq
	}
	return writeSSE(st.w, m.Event, m.Data) == nil && st.rc.Flush() == nil
}

// writeSSE writes exactly one SSE message: "event: <event>\ndata: <data>\n\n". It refuses data
// containing a newline or carriage return — JSON from json.Marshal never does, so this only
// guards against misuse. The data is not copied: many streams can wait on the same large message.
func writeSSE(w io.Writer, event string, data []byte) error {
	if bytes.ContainsAny(data, "\n\r") {
		return errors.New("sse data must be a single line")
	}
	if _, err := io.WriteString(w, "event: "+event+"\ndata: "); err != nil {
		return err
	}
	if _, err := w.Write(data); err != nil {
		return err
	}
	_, err := io.WriteString(w, "\n\n")
	return err
}
