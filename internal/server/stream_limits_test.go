package server

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// hookWriter records a response and runs a hook at a fixed point of the stream handler.
type hookWriter struct {
	header       http.Header
	status       int
	body         bytes.Buffer
	onDeadline   func() // runs when the handler clears the read deadline: after authenticate, before Subscribe
	onFirstEvent func() // runs in the write of the first stored event: during catch-up
	once         sync.Once
}

func (h *hookWriter) Header() http.Header { return h.header }
func (h *hookWriter) WriteHeader(c int)   { h.status = c }
func (h *hookWriter) Flush()              {}
func (h *hookWriter) Write(p []byte) (int, error) {
	if h.onFirstEvent != nil && bytes.Contains(p, []byte("event: event")) {
		h.once.Do(h.onFirstEvent)
	}
	return h.body.Write(p)
}
func (h *hookWriter) SetReadDeadline(time.Time) error {
	if h.onDeadline != nil {
		h.once.Do(h.onDeadline)
	}
	return nil
}

// serveStream runs one stream request against w and fails the test when it does not end by itself.
func serveStream(t *testing.T, s *Server, w http.ResponseWriter, roomID, auth string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/rooms/"+roomID+"/stream?after=0", nil).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+auth)
	s.Handler().ServeHTTP(w, req)
	if ctx.Err() != nil {
		t.Error("the stream stayed open")
	}
}

// credentialEnds lists the two ways a credential stops working: each returns the credential and
// the function that ends it.
var credentialEnds = map[string]func(t *testing.T, s *Server, roomID string, secrets map[store.Role][]byte) (auth string, end func()){
	"token revoke": func(t *testing.T, s *Server, roomID string, secrets map[store.Role][]byte) (string, func()) {
		id, tok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
		return bearer(tok), func() {
			if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(secrets[store.RoleEdit])); rec.Code != http.StatusNoContent {
				t.Errorf("revoke: %d %s", rec.Code, rec.Body.String())
			}
		}
	},
	"link reset": func(t *testing.T, s *Server, roomID string, secrets map[store.Role][]byte) (string, func()) {
		return bearer(secrets[store.RoleView]), func() {
			next, err := crypto.NewSecret()
			if err != nil {
				t.Error(err)
			}
			body, _ := json.Marshal(map[string]any{"secretHash": crypto.HashSecret(next), "version": 1})
			if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/links/view", body, bearer(secrets[store.RoleOwner])); rec.Code != http.StatusNoContent {
				t.Errorf("reset: %d %s", rec.Code, rec.Body.String())
			}
		}
	},
}

// TestStreamOpenedDuringRevoke ends the credential between the stream's authentication and its
// subscription: the stream must not open, or nothing would ever close it.
func TestStreamOpenedDuringRevoke(t *testing.T) {
	for name, prepare := range credentialEnds {
		t.Run(name, func(t *testing.T) {
			s := newTestServerWithLog(t, &bytes.Buffer{})
			roomID, secrets := newTestRoom(t, s)
			auth, end := prepare(t, s, roomID, secrets)
			w := &hookWriter{header: http.Header{}, onDeadline: end}
			serveStream(t, s, w, roomID, auth)
			if w.status != http.StatusUnauthorized {
				t.Errorf("status = %d, want 401; body %q", w.status, w.body.String())
			}
			if n := s.hub.Subscribers(roomID); n != 0 {
				t.Errorf("%d subscriptions left, want 0", n)
			}
		})
	}
}

// TestStreamCatchUpEndsOnRevoke ends the credential while the stream still sends stored events: no
// event posted afterwards may reach it.
func TestStreamCatchUpEndsOnRevoke(t *testing.T) {
	for name, prepare := range credentialEnds {
		t.Run(name, func(t *testing.T) {
			s := newTestServerWithLog(t, &bytes.Buffer{})
			roomID, secrets := newTestRoom(t, s)
			fillRoom(t, s, roomID, secrets, 6, eventBlobLimit) // more than one page
			auth, end := prepare(t, s, roomID, secrets)
			later := newEventID(t)
			w := &hookWriter{header: http.Header{}, onFirstEvent: func() {
				end()
				body, _ := json.Marshal(map[string]string{"id": later, "blob": sealTestBlob(t, roomID)})
				if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, bearer(secrets[store.RoleEdit])); rec.Code != http.StatusCreated {
					t.Errorf("post: %d %s", rec.Code, rec.Body.String())
				}
			}}
			serveStream(t, s, w, roomID, auth)
			if strings.Contains(w.body.String(), later) {
				t.Error("an event posted after the credential ended was delivered")
			}
			if n := strings.Count(w.body.String(), "event: event"); n != 1 {
				t.Errorf("%d events sent, want only the one that was being written", n)
			}
		})
	}
}

// TestStreamHead sends HEAD, which the GET route also matches: the answer has no body, so a stream
// would run unseen on a connection that a proxy already gives to the next request.
func TestStreamHead(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, ts.URL+"/api/v1/rooms/"+roomID+"/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer(secrets[store.RoleView]))
	for range 3 { // the second request uses the connection of the first
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusMethodNotAllowed || res.Header.Get("Allow") != "GET" {
			t.Errorf("HEAD: %d Allow %q, want 405 with GET", res.StatusCode, res.Header.Get("Allow"))
		}
	}
	if n := s.streams.Load(); n != 0 {
		t.Errorf("%d streams open, want 0", n)
	}
}

// TestStreamLimits opens streams up to each cap: the next one is refused with 429 and accepted
// again once one closed.
func TestStreamLimits(t *testing.T) {
	cases := map[string]struct {
		limits *streamLimits
		other  bool // another credential of the same address still gets a stream
	}{
		"per credential": {newStreamLimits(10, 10, 2), true},
		"per address":    {newStreamLimits(10, 2, 10), false},
		"whole server":   {newStreamLimits(2, 10, 10), false},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			s, ts, roomID, secrets := newStreamTestServer(t)
			s.streamLimits = tc.limits
			ctx, closeOne := context.WithCancel(t.Context())
			defer closeOne()
			resp, _ := openStreamCtx(t, ts, roomID, secrets[store.RoleView], "", ctx)
			defer func() { _ = resp.Body.Close() }()
			openStream(t, ts, roomID, secrets[store.RoleView], "")

			res := getStream(t, ts, roomID, bearer(secrets[store.RoleView]), "")
			retry := res.Header.Get("Retry-After")
			if status, code, _ := readErr(t, res); status != http.StatusTooManyRequests || code != "rate_limited" || retry != "10" {
				t.Fatalf("stream over the cap: %d %s Retry-After %q, want 429 rate_limited 10", status, code, retry)
			}
			if tc.other {
				openStream(t, ts, roomID, secrets[store.RoleEdit], "")
			}
			before := s.streams.Load()
			closeOne()
			waitFor(t, 2*time.Second, func() bool { return s.streams.Load() == before-1 }, "stream did not end")
			openStream(t, ts, roomID, secrets[store.RoleView], "")
		})
	}
}

// TestStreamLimitNumbers takes streams until none is left, with the numbers of PROTOCOL.md §7.
func TestStreamLimitNumbers(t *testing.T) {
	for name, tc := range map[string]struct {
		address, credential string // empty: another one for each stream
		streams             int
		full                fullLimit
	}{
		"one address":    {"a", "", 150, fullAddress},
		"one credential": {"", "c", 200, fullCredential},
		"the server":     {"", "", 350, fullServer},
	} {
		l := testServer(t, t.TempDir()).streamLimits
		n := 0
		for ; n < 1000; n++ {
			release, full := l.open(cmp.Or(tc.address, fmt.Sprint(n)), cmp.Or(tc.credential, fmt.Sprint(n)))
			if release == nil {
				if full != tc.full {
					t.Errorf("%s: limit %d is full, want %d", name, full, tc.full)
				}
				break
			}
		}
		if n != tc.streams {
			t.Errorf("%s: %d streams, want %d", name, n, tc.streams)
		}
	}
}

// TestStreamLimitsRelease checks that a refused stream leaves no slot behind.
func TestStreamLimitsRelease(t *testing.T) {
	l := newStreamLimits(10, 10, 1)
	release, _ := l.open("a", "c")
	if again, _ := l.open("a", "c"); release == nil || again != nil {
		t.Fatal("want one stream, then a refusal")
	}
	release()
	for _, b := range []*limits.Budget{l.address, l.credential} {
		if n := b.Used(); n != 0 {
			t.Errorf("%d slots still held", n)
		}
	}
}

// TestStreamAheadOfRoom opens a stream with an after that the room never reached, as a tab does
// after the operator restored an older backup: it is told, and receives what comes next.
func TestStreamAheadOfRoom(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	fillRoom(t, s, roomID, secrets, 2, 40)
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "10")
	if m := c.nextEvent(t, 2*time.Second); m != (sseMsg{event: "reset", data: `{"lastSeq":2}`}) {
		t.Fatalf("first message = %+v, want reset with lastSeq 2", m)
	}
	postEvent(t, ts, roomID, secrets[store.RoleEdit], newEventID(t), sealTestBlob(t, roomID))
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 3 {
		t.Errorf("seq = %d, want 3", env.Seq)
	}
	// A client that is exactly up to date is not reset.
	_, same := openStream(t, ts, roomID, secrets[store.RoleView], "3")
	same.expectNone(t, 200*time.Millisecond)
}
