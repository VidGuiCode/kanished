package server

import (
	"bufio"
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

// Open streams are bounded for the whole server, per client address and per credential of a room
// (PROTOCOL.md §7, D-030).
const (
	maxStreams              = 350
	maxStreamsPerAddress    = 150
	maxStreamsPerCredential = 200
)

// streamPath is the route of the streams.
const streamPath = "/api/v1/rooms/{id}/stream"

// streamRetryAfter is the Retry-After of a stream refused because too many are open.
const streamRetryAfter = 10

// streamLimits counts the open streams.
type streamLimits struct {
	address, credential *limits.Budget
	warned              [3]warnTime // by fullLimit
}

// fullLimit is the limit that refuses a stream.
type fullLimit int

const (
	fullServer fullLimit = iota
	fullAddress
	fullCredential
)

func newStreamLimits(total, perAddress, perCredential int64) *streamLimits {
	return &streamLimits{
		address:    limits.NewBudget(total, perAddress),
		credential: limits.NewBudget(total, perCredential),
	}
}

// open takes a slot for one stream. release is nil when there is none, and full says why.
func (l *streamLimits) open(address, credential string) (release func(), full fullLimit) {
	if !l.address.TryAcquire(address, 1) {
		if _, own := l.address.Missing(address, 1); own {
			return nil, fullAddress
		}
		return nil, fullServer
	}
	if !l.credential.TryAcquire(credential, 1) {
		l.address.Release(address, 1)
		return nil, fullCredential // the total is that of address
	}
	return func() {
		l.credential.Release(credential, 1)
		l.address.Release(address, 1)
	}, 0
}

// warnStreamRefused tells the operator, at most once per warnEvery and limit, that a page got no live
// stream. The line names no address and no room.
func (s *Server) warnStreamRefused(full fullLimit) {
	if !s.streamLimits.warned[full].due(s.now()) {
		return
	}
	open := s.streams.Load()
	switch full {
	case fullServer:
		s.log.Warn("live stream refused: the server has as many open as it allows. The page tries again by itself.", "limit", maxStreams, "open", open)
	case fullCredential:
		s.log.Warn("live stream refused: one link or token of a room has as many open as it may. The page tries again by itself.", "limit", maxStreamsPerCredential, "open", open)
	case fullAddress:
		// The peer can be a known proxy and the address still that of another one in front of it.
		s.log.Warn("live stream refused: one client address has as many open as it may. The page tries again by itself. "+
			"If visitors from many places share one address, it is that of a proxy: every proxy between them and this server "+
			"has to be in KANISHED_TRUSTED_PROXIES and to send X-Forwarded-For.", "limit", maxStreamsPerAddress, "open", open)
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
// PROTOCOL.md §7): first every stored event with seq > after, then one "room" message, then live ones,
// with a keep-alive comment every s.keepAlive. The stream is not room activity (PROTOCOL.md §6): an idle open tab
// must not keep a room alive. The handler starts no goroutine of its own; it ends when the
// request context ends, the subscription ends (slow client, revoked credential, burned room or shutdown) or a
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
	release, full := s.streamLimits.open(s.clientKey(r), "cred:"+roomID+":"+cred.ID)
	if release == nil {
		s.warnStreamRefused(full)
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

	conn := connOf(r)
	conn.setReadBuffer(streamReadBuffer)
	defer conn.setReadBuffer(socketBuffer) // the connection can take other requests afterwards

	st := &stream{s: s, w: w, rc: rc, r: r, roomID: roomID, sub: sub, lastSent: after}
	if st.start() && st.catchUp() && st.sendRoom() {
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

// catchUp sends the stored events with seq > lastSent in chunks. It returns false when the stream
// has to end; the client then reconnects and continues where it was.
func (st *stream) catchUp() bool {
	bw := bufio.NewWriterSize(st.w, sendBuffer)
	for first := true; ; first = false {
		evs, lastSeq, err := st.s.st.EventsPage(st.r.Context(), st.roomID, st.lastSent, eventChunk, eventChunkBytes)
		if errors.Is(err, store.ErrRoomNotFound) {
			_ = st.send(room.BurnedMessage) // burned meanwhile; the stream ends either way
			return false
		}
		if err != nil {
			// Headers are already sent; the client reconnects and catches up.
			st.s.log.Warn("stream catch-up failed", "room", st.roomID, "error", err)
			return false
		}
		if first && st.lastSent > lastSeq && !st.reset(lastSeq) {
			return false
		}
		for _, env := range evs {
			// The channel is not read yet, so a revoked credential is noticed here.
			if st.sub.Ended() {
				return false
			}
			// One SSE message, as writeSSE writes it.
			_, _ = bw.WriteString("event: event\ndata: ") // bufio returns the first error later
			if err := writeEnvelope(bw, env); err != nil {
				return false
			}
			_, _ = bw.WriteString("\n\n")
			st.lastSent = env.Seq
		}
		if bw.Flush() != nil || st.rc.Flush() != nil {
			return false
		}
		if len(evs) == 0 || st.lastSent >= lastSeq {
			return true
		}
	}
}

// reset tells a client that it is ahead of the room: the operator restored an older backup, and
// what the client has after lastSeq is gone (PROTOCOL.md §7).
func (st *stream) reset(lastSeq int64) bool {
	st.lastSent = lastSeq
	return writeSSE(st.w, "reset", fmt.Appendf(nil, `{"lastSeq":%d}`, lastSeq)) == nil
}

// sendRoom tells the client the room's timer and web-connector state: it can have missed a "room" message
// while it had no stream. A later change waits in the subscription and is sent after this one.
func (st *stream) sendRoom() bool {
	ev, ok := st.s.roomEvent(st.r.Context(), st.roomID)
	if !ok {
		return true // logged; the stream is of use without it, and live ends it when the room is gone
	}
	data, err := json.Marshal(ev)
	return err == nil && st.send(room.Message{Event: "room", Data: data})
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
				return // dropped as slow, credential revoked, room burned, or shutdown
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
	if m.Event == room.Stored {
		return m.Seq <= st.lastSent || st.catchUp()
	}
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
