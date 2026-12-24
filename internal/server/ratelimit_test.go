package server

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/store"
)

// testRateLimit is the budget of the server test helpers: they send many requests from one
// address. The limiter itself is tested in this file with a small budget.
var testRateLimit = config.RateLimit{N: 100000, Per: time.Minute}

// newLimitServer builds a server with KANISHED_RATE_LIMIT=5/min, the given trusted proxies, a
// fake clock and a log written to buf.
func newLimitServer(t *testing.T, trusted []netip.Prefix, buf io.Writer) (*Server, *fakeClock) {
	t.Helper()
	cfg := config.Default()
	cfg.RateLimit = config.RateLimit{N: 5, Per: time.Minute}
	cfg.TrustedProxies = trusted
	cfg.DataDir = t.TempDir()
	if buf == nil {
		buf = io.Discard
	}
	log := slog.New(slog.NewJSONHandler(buf, nil))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, log, testWebFS(), st)
	clock := &fakeClock{t: time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)}
	s.now = clock.now
	return s, clock
}

// reqFrom sends a request from the given peer address with optional headers ("Name: value").
func reqFrom(s *Server, method, path, peer string, body string, headers ...string) *httptest.ResponseRecorder {
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, rdr)
	req.RemoteAddr = peer
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, h := range headers {
		k, v, _ := strings.Cut(h, ": ")
		req.Header.Add(k, v)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

// want429 checks a rate-limited answer: status, Retry-After ≥ 1 and the JSON error.
func want429(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	code, ecode, msg := errorBody(t, rec)
	retry, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if code != http.StatusTooManyRequests || ecode != "rate_limited" || err != nil || retry < 1 ||
		msg != "Too many requests. Try again in "+strconv.Itoa(retry)+" seconds." {
		t.Fatalf("want 429 rate_limited with Retry-After, got %d %s %q Retry-After %q", code, ecode, msg, rec.Header().Get("Retry-After"))
	}
}

func TestRateLimitByRoute(t *testing.T) {
	const ip = "198.51.100.9:4000"
	t.Run("room creation", func(t *testing.T) {
		s, clock := newLimitServer(t, nil, nil)
		for i := 0; i < 5; i++ {
			if rec := reqFrom(s, "POST", "/api/v1/rooms", ip, "{}"); rec.Code != http.StatusBadRequest {
				t.Fatalf("request %d: %d", i+1, rec.Code)
			}
		}
		want429(t, reqFrom(s, "POST", "/api/v1/rooms", ip, "{}"))
		want429(t, reqFrom(s, "POST", "/api/v1/rooms", ip, "{}", "Authorization: Bearer x"))
		if rec := reqFrom(s, "POST", "/api/v1/rooms", "198.51.100.10:4000", "{}"); rec.Code != http.StatusBadRequest {
			t.Fatalf("another address is limited: %d", rec.Code)
		}
		clock.add(12 * time.Second) // 5/min refills one token every 12 s
		if rec := reqFrom(s, "POST", "/api/v1/rooms", ip, "{}"); rec.Code != http.StatusBadRequest {
			t.Fatalf("no token after 12 s: %d", rec.Code)
		}
	})
	t.Run("a header does not bypass", func(t *testing.T) {
		s, _ := newLimitServer(t, nil, nil)
		for i := 0; i < 5; i++ {
			reqFrom(s, "POST", "/api/v1/rooms", ip, "{}", "Authorization: Bearer x")
		}
		want429(t, reqFrom(s, "POST", "/api/v1/rooms", ip, "{}", "Authorization: Bearer x"))
	})
	t.Run("oauth and well-known share a wide budget", func(t *testing.T) {
		s, _ := newLimitServer(t, nil, nil) // strict: 5/min
		for range 6 {
			reqFrom(s, "POST", "/api/v1/rooms", ip, "{}")
		}
		want429(t, reqFrom(s, "POST", "/api/v1/rooms", ip, "{}"))
		paths := []string{"/oauth/x", "/.well-known/x", "/oauth/register", "/.well-known/oauth-authorization-server"}
		for i := range s.cfg.RateLimitAddress.N {
			if rec := reqFrom(s, "GET", paths[i%len(paths)], ip, ""); rec.Code == http.StatusTooManyRequests {
				t.Fatalf("request %d limited too early", i+1)
			}
		}
		want429(t, reqFrom(s, "GET", "/oauth/y", ip, ""))
		want429(t, reqFrom(s, "GET", "/.well-known/oauth-protected-resource", ip, ""))
		if rec := reqFrom(s, "GET", "/oauth/authorize", ip, ""); rec.Code != http.StatusOK {
			t.Fatalf("the page is limited: %d", rec.Code)
		}
		if rec := reqFrom(s, "GET", "/oauth/x", "198.51.100.10:4000", ""); rec.Code != http.StatusNotFound {
			t.Fatalf("another address is limited: %d", rec.Code)
		}
	})
	t.Run("not charged", func(t *testing.T) {
		s, _ := newLimitServer(t, nil, nil)
		rec := doReqFrom(t, s, ip)
		roomID, secrets := rec.room, rec.secrets
		for i := 0; i < 20; i++ {
			for _, p := range []string{"/healthz", "/", "/assets/x.js", "/app.js"} {
				if r := reqFrom(s, "GET", p, ip, ""); r.Code == http.StatusTooManyRequests {
					t.Fatalf("%s was limited", p)
				}
			}
			if r := reqFrom(s, "GET", "/api/v1/rooms/"+roomID, ip, "", "Authorization: Bearer "+bearer(secrets[store.RoleView])); r.Code != http.StatusOK {
				t.Fatalf("room info with a valid secret: %d", r.Code)
			}
		}
	})
}

// createdRoom is a room created through the limited server.
type createdRoom struct {
	room    string
	secrets map[store.Role][]byte
}

// doReqFrom creates a room (one charged request) from peer.
func doReqFrom(t *testing.T, s *Server, peer string) createdRoom {
	t.Helper()
	id, secrets := newTestRoomFrom(t, s, peer)
	return createdRoom{room: id, secrets: secrets}
}

// newTestRoomFrom is newTestRoom from a given peer address.
func newTestRoomFrom(t *testing.T, s *Server, peer string) (string, map[store.Role][]byte) {
	t.Helper()
	h := s.handler
	s.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = peer
		h.ServeHTTP(w, r)
	})
	defer func() { s.handler = h }()
	return newTestRoom(t, s)
}

func TestChargeFailedAuth(t *testing.T) {
	const ip = "198.51.100.9:4000"
	s, _ := newLimitServer(t, nil, nil)
	r := doReqFrom(t, s, "203.0.113.50:1000")
	wrong := bearer(bytes.Repeat([]byte{7}, 32))
	for i := 0; i < 5; i++ {
		if rec := reqFrom(s, "GET", "/api/v1/rooms/"+r.room, ip, "", "Authorization: Bearer "+wrong); rec.Code != http.StatusUnauthorized {
			t.Fatalf("bad attempt %d: %d", i+1, rec.Code)
		}
	}
	want429(t, reqFrom(s, "GET", "/api/v1/rooms/"+r.room, ip, "", "Authorization: Bearer "+wrong))
	// A correct secret from another address still works.
	if rec := reqFrom(s, "GET", "/api/v1/rooms/"+r.room, "203.0.113.60:1000", "", "Authorization: Bearer "+bearer(r.secrets[store.RoleOwner])); rec.Code != http.StatusOK {
		t.Fatalf("valid secret from another address: %d", rec.Code)
	}

	t.Run("every failure path is charged", func(t *testing.T) {
		for name, req := range map[string][2]string{
			"malformed room id": {"/api/v1/rooms/nope", "Authorization: Bearer " + wrong},
			"no bearer":         {"/api/v1/rooms/" + r.room, "X-None: 1"},
			"short secret":      {"/api/v1/rooms/" + r.room, "Authorization: Bearer abc"},
			"unknown room":      {"/api/v1/rooms/AAAAAAAAAAAAAAAAAAAAAA", "Authorization: Bearer " + wrong},
		} {
			t.Run(name, func(t *testing.T) {
				s, _ := newLimitServer(t, nil, nil)
				for i := 0; i < 5; i++ {
					if rec := reqFrom(s, "GET", req[0], ip, "", req[1]); rec.Code != http.StatusUnauthorized && rec.Code != http.StatusNotFound {
						t.Fatalf("attempt %d: %d", i+1, rec.Code)
					}
				}
				want429(t, reqFrom(s, "GET", req[0], ip, "", req[1]))
			})
		}
	})

	t.Run("a store error is not charged", func(t *testing.T) {
		s, _ := newLimitServer(t, nil, nil)
		rr := doReqFrom(t, s, "203.0.113.50:1000")
		if err := s.st.Close(); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 8; i++ {
			rec := reqFrom(s, "GET", "/api/v1/rooms/"+rr.room, ip, "", "Authorization: Bearer "+wrong)
			if rec.Code == http.StatusTooManyRequests || rec.Code < 500 {
				t.Fatalf("attempt %d: %d, want a 5xx that is never limited", i+1, rec.Code)
			}
		}
	})
}

func TestUntrustedXFFWarnOnce(t *testing.T) {
	var buf bytes.Buffer
	s, _ := newLimitServer(t, nil, &buf)
	for i := 0; i < 5; i++ {
		reqFrom(s, "POST", "/api/v1/rooms", "198.51.100.9:4000", "{}", "X-Forwarded-For: 1.2.3.4")
	}
	// The spoofed header is ignored: the 6th request from the peer is limited, whatever it claims.
	want429(t, reqFrom(s, "POST", "/api/v1/rooms", "198.51.100.9:4000", "{}", "X-Forwarded-For: 5.6.7.8"))
	if n := strings.Count(buf.String(), "X-Forwarded-For ignored: the peer is not in KANISHED_TRUSTED_PROXIES"); n != 1 {
		t.Fatalf("warn lines: %d\n%s", n, buf.String())
	}
	if !strings.Contains(buf.String(), `"peer":"198.51.100.9"`) || strings.Contains(buf.String(), "1.2.3.4") {
		t.Fatalf("warn line: %s", buf.String())
	}
}

// TestUntrustedXFFWarnRepeats keeps the wrong proxy setting visible: the warning says what it
// does and comes again after an hour.
func TestUntrustedXFFWarnRepeats(t *testing.T) {
	var buf bytes.Buffer
	s, clock := newLimitServer(t, nil, &buf)
	for range 3 {
		reqFrom(s, "GET", "/", "172.18.0.1:4000", "", "X-Forwarded-For: 1.2.3.4")
	}
	clock.add(proxyWarnEvery)
	reqFrom(s, "GET", "/", "172.18.0.1:4000", "", "X-Forwarded-For: 1.2.3.4")
	if n := strings.Count(buf.String(), "all visitors behind this proxy share one address and its limits"); n != 2 {
		t.Fatalf("warn lines: %d, want 2\n%s", n, buf.String())
	}
}

func TestTrustedProxyChain(t *testing.T) {
	s, _ := newLimitServer(t, []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}, nil)
	chain := "X-Forwarded-For: 6.6.6.6, 203.0.113.5, 10.0.0.3"
	for i := 0; i < 5; i++ {
		reqFrom(s, "POST", "/api/v1/rooms", "10.0.0.2:4000", "{}", chain)
	}
	want429(t, reqFrom(s, "POST", "/api/v1/rooms", "10.0.0.2:4000", "{}", chain))
	// Another client behind the same proxy has its own budget.
	if rec := reqFrom(s, "POST", "/api/v1/rooms", "10.0.0.2:4000", "{}", "X-Forwarded-For: 203.0.113.6"); rec.Code != http.StatusBadRequest {
		t.Fatalf("another client behind the proxy: %d", rec.Code)
	}
}

func TestPruneLimitsStops(t *testing.T) {
	s, clock := newLimitServer(t, nil, nil)
	reqFrom(s, "POST", "/api/v1/rooms", "198.51.100.9:4000", "{}")
	reqFrom(s, "GET", "/oauth/x", "198.51.100.9:4000", "")
	if s.rl.ip.Len() != 1 || s.rl.oauth.Len() != 1 {
		t.Fatalf("keys before: %d and %d", s.rl.ip.Len(), s.rl.oauth.Len())
	}
	clock.add(time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.pruneLimits(ctx, time.Millisecond); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for s.rl.ip.Len()+s.rl.oauth.Len() != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if s.rl.ip.Len()+s.rl.oauth.Len() != 0 {
		t.Fatalf("idle keys not pruned: %d and %d", s.rl.ip.Len(), s.rl.oauth.Len())
	}
}

func TestWriteRateLimitedRoundsUp(t *testing.T) {
	rec := httptest.NewRecorder()
	writeRateLimited(rec, 1500*time.Millisecond)
	if rec.Header().Get("Retry-After") != "2" {
		t.Fatalf("Retry-After %q", rec.Header().Get("Retry-After"))
	}
	rec = httptest.NewRecorder()
	writeRateLimited(rec, 0)
	if rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("Retry-After %q", rec.Header().Get("Retry-After"))
	}
}

// Shared fixtures create many rooms from one network. Dedicated tests use real budgets.
func useTestLimits(cfg *config.Config) {
	cfg.RoomsPerIPPerDay = 100_000
	cfg.RateLimit = testRateLimit
	cfg.RateLimitToken = testRateLimit
	cfg.RateLimitLink = testRateLimit
	cfg.RateLimitAddress = testRateLimit
	cfg.RateLimitPresence = testRateLimit
}
