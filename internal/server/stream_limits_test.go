package server

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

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

// TestStreamLimitsRelease checks that a refused stream leaves no slot behind.
func TestStreamLimitsRelease(t *testing.T) {
	l := newStreamLimits(10, 10, 1)
	release := l.open("a", "c")
	if release == nil || l.open("a", "c") != nil {
		t.Fatal("want one stream, then a refusal")
	}
	release()
	for _, b := range []*limits.Budget{l.address, l.credential} {
		if n := b.Used(); n != 0 {
			t.Errorf("%d slots still held", n)
		}
	}
}
