package loadtest

import (
	"bytes"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// proxy stands in front of a server. answered returns true for a request that it answered itself.
func proxy(t *testing.T, target string, answered func(http.ResponseWriter, *http.Request) bool) string {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	next := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(u) }, FlushInterval: -1, ErrorLog: log.New(io.Discard, "", 0)}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !answered(w, r) {
			next.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(ts.Close)
	return ts.URL
}

// peek returns the body of a request and leaves it in place.
func peek(r *http.Request) string {
	b, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(bytes.NewReader(b))
	return string(b)
}

// TestRunAgentRoom: the calls are measured while the room has no snapshot, and the change after them makes the
// server write it.
func TestRunAgentRoom(t *testing.T) {
	cfg := small(startServer(t), 2)
	cfg.Cards = 250 // 504 events
	rooms := setup(t, cfg)
	if got, err := RunAgentRoom(t.Context(), cfg, rooms[0]); err != nil || got != (AgentRoom{Snapshot: SnapshotNotDue}) {
		t.Errorf("a room with a snapshot: %+v, %v", got, err)
	}
	few := rooms[1]
	few.LastSeq = 499
	if got, err := RunAgentRoom(t.Context(), cfg, few); err != nil || got != (AgentRoom{Snapshot: SnapshotNotDue}) {
		t.Errorf("a room with 499 events: %+v, %v", got, err)
	}

	direct, reads := cfg, atomic.Int32{}
	cfg.URL = proxy(t, cfg.URL, func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/mcp" && strings.Contains(peek(r), `"get_board"`) {
			reads.Add(1)
			if upTo, err := snapshotOf(r.Context(), direct, rooms[1]); err != nil || upTo != 0 {
				t.Errorf("call %d: a snapshot up to %d (%v)", reads.Load(), upTo, err)
			}
		}
		return false
	})
	got, err := RunAgentRoom(t.Context(), cfg, rooms[1])
	if err != nil {
		t.Fatal(err)
	}
	if got.Boards.Count != 20 || got.Boards.Errors != 0 || got.Boards.P95 == 0 || reads.Load() != 20 || got.Change.Err || got.Change.Dur == 0 || got.Snapshot != SnapshotWritten {
		t.Errorf("%+v after %d calls", got, reads.Load())
	}
	if upTo, err := snapshotOf(t.Context(), cfg, rooms[1]); err != nil || upTo != rooms[1].LastSeq+1 {
		t.Errorf("the snapshot is up to event %d (%v), want %d", upTo, err, rooms[1].LastSeq+1)
	}
}

// TestRunAgentRoomErrors: refused calls are errors of the result, and without the change there is no snapshot.
func TestRunAgentRoomErrors(t *testing.T) {
	cfg := small(startServer(t), 2)
	cfg.Cards = 250
	rooms := setup(t, cfg)
	cfg.URL = proxy(t, cfg.URL, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/mcp" && strings.Contains(peek(r), `"tools/call"`) {
			w.WriteHeader(http.StatusTeapot)
			return true
		}
		return false
	})
	got, err := RunAgentRoom(t.Context(), cfg, rooms[1])
	if err != nil || got.Boards.Errors != 20 || !got.Change.Err || got.Snapshot != SnapshotMissing {
		t.Errorf("%+v, %v", got, err)
	}
	if (Result{Agent: got}).Pass() {
		t.Error("the result passes")
	}
}

// TestRun has two rooms and a server that keeps the only place for a call until a second has gone by.
func TestRun(t *testing.T) {
	cfg := small(startServer(t), 2)
	cfg.Cards, cfg.Concurrency, cfg.Duration = 250, 1, 1500*time.Millisecond
	var changes atomic.Int32
	second := make(chan struct{})
	cfg.URL = proxy(t, cfg.URL, func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/events") && changes.Add(1) == 3 {
			close(second) // each room has one change at once and another after a second
		}
		if r.URL.Path == "/mcp" && changes.Load() > 0 && strings.Contains(peek(r), `"tools/call"`) {
			<-second
		}
		return false
	})
	res, err := Run(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	// 30 ticks in 1.5 seconds. About 20 of them find the place taken.
	if res.Late < 10 || res.MCP.Count == 0 || res.MCP.Count+res.Late != 30 || res.MCP.Errors > 0 {
		t.Errorf("/mcp: %d calls, %d late, %d errors (%s)", res.MCP.Count, res.Late, res.MCP.Errors, res.MCP.Why)
	}
	if res.Agent.Snapshot != SnapshotWritten || res.Agent.Boards.Count != 20 {
		t.Errorf("the last room: %+v", res.Agent)
	}
}

// TestRunFails: what cannot be measured is an error, and never a result with nothing in it.
func TestRunFails(t *testing.T) {
	server := startServer(t)
	for name, tc := range map[string]struct{ path, want string }{
		"/mcp":    {"/mcp", "connect to /mcp: "},
		"streams": {"/stream", "open a stream: status 418 (no code)"},
	} {
		cfg := small(server, 1)
		cfg.URL = proxy(t, server, func(w http.ResponseWriter, r *http.Request) bool {
			if !strings.HasSuffix(r.URL.Path, tc.path) {
				return false
			}
			w.WriteHeader(http.StatusTeapot)
			return true
		})
		if res, err := Run(t.Context(), cfg); err == nil || !strings.HasPrefix(err.Error(), tc.want) || res.Measured() {
			t.Errorf("%s: %v, %+v", name, err, res)
		}
	}

	// When only the bridge fails, the rest is still there.
	cfg := small(server, 1)
	var err error
	if cfg.Program, err = os.Executable(); err != nil {
		t.Fatal(err)
	}
	var measuring atomic.Bool // Setup reads the board like a bridge
	cfg.URL = proxy(t, server, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/mcp" {
			measuring.Store(true)
		}
		if !measuring.Load() || !strings.HasPrefix(r.UserAgent(), "kanished-bridge/") {
			return false
		}
		w.WriteHeader(http.StatusTeapot)
		return true
	})
	if res, err := Run(t.Context(), cfg); err == nil || !strings.HasPrefix(err.Error(), "start the bridge: ") || !res.Measured() || res.SSE.Count == 0 || res.Pass() {
		t.Errorf("the bridge: %v, %+v", err, res)
	}
}
