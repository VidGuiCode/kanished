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
	"github.com/VidGuiCode/kanished/internal/store"
)

// catchUpPage is how many stored events the stream reads per page during catch-up.
const catchUpPage = 500

// handleStream answers GET /api/v1/rooms/{id}/stream?after=<seq> (view role and up,
// PROTOCOL.md §7): first every stored event with seq > after, then live ones, with a keep-alive
// comment every s.keepAlive. The stream is not room activity (PROTOCOL.md §6): an idle open tab
// must not keep a room alive. The handler starts no goroutine of its own; it ends when the
// request context ends, the subscription channel closes (slow client or shutdown) or a write
// fails. Every write and flush has a deadline of s.writeTimeout, so a client that stops reading
// ends the handler.
func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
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
	// The server's ReadTimeout (30 s) would cancel the request context and end every stream after
	// 30 s; long-lived responses clear the read deadline (AGENTS.md §10 gotcha). The write deadline
	// is re-armed before every write instead of being cleared.
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Time{}); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.log.Error("stream: clear read deadline", "room", roomID, "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return
	}
	if err := s.armWrite(rc); err != nil {
		s.log.Error("stream: set write deadline", "room", roomID, "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return
	}
	// Subscribe before reading stored events, so nothing published during catch-up is missed.
	sub := s.hub.Subscribe(roomID, cred.ID)
	defer s.hub.Unsubscribe(sub)
	s.streams.Add(1)
	defer s.streams.Add(-1)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	if err := s.armWrite(rc); err != nil {
		return
	}
	if err := rc.Flush(); err != nil {
		return
	}

	// Catch-up: pages of stored events with seq > lastSent.
	lastSent := after
	for {
		evs, lastSeq, err := s.st.Events(r.Context(), roomID, lastSent, catchUpPage)
		if err != nil {
			// Headers are already sent; the client reconnects and catches up.
			s.log.Warn("stream catch-up failed", "room", roomID, "error", err)
			return
		}
		for _, env := range evs {
			b, err := json.Marshal(env)
			if err != nil {
				s.log.Error("stream: marshal envelope", "room", roomID, "error", err)
				return
			}
			if err := s.armWrite(rc); err != nil {
				return
			}
			if err := writeSSE(w, "event", b); err != nil {
				return
			}
			lastSent = env.Seq
		}
		if err := s.armWrite(rc); err != nil {
			return
		}
		if err := rc.Flush(); err != nil {
			return
		}
		if len(evs) == 0 || lastSent >= lastSeq {
			break
		}
	}

	// Live loop.
	ticker := time.NewTicker(s.keepAlive)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case m, ok := <-sub.C():
			if !ok {
				return // dropped as slow, or shutdown
			}
			if m.Event == "event" && m.Seq <= lastSent {
				continue // already sent during catch-up
			}
			if err := s.armWrite(rc); err != nil {
				return
			}
			if err := writeSSE(w, m.Event, m.Data); err != nil {
				return
			}
			if err := s.armWrite(rc); err != nil {
				return
			}
			if err := rc.Flush(); err != nil {
				return
			}
			if m.Event == "event" {
				lastSent = m.Seq
			}
		case <-ticker.C:
			if err := s.armWrite(rc); err != nil {
				return
			}
			if _, err := io.WriteString(w, ": keep-alive\n\n"); err != nil {
				return
			}
			if err := s.armWrite(rc); err != nil {
				return
			}
			if err := rc.Flush(); err != nil {
				return
			}
		}
	}
}

// armWrite sets the write deadline to now + s.writeTimeout before an SSE write or flush.
// A writer without deadline support (http.ErrNotSupported, e.g. httptest.ResponseRecorder)
// is not an error.
func (s *Server) armWrite(rc *http.ResponseController) error {
	if err := rc.SetWriteDeadline(time.Now().Add(s.writeTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return fmt.Errorf("set write deadline: %w", err)
	}
	return nil
}

// writeSSE writes exactly one SSE message: "event: <event>\ndata: <data>\n\n". It refuses data
// containing a newline or carriage return — JSON from json.Marshal never does, so this only
// guards against misuse.
func writeSSE(w io.Writer, event string, data []byte) error {
	if bytes.ContainsAny(data, "\n\r") {
		return errors.New("sse data must be a single line")
	}
	_, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
	return err
}
