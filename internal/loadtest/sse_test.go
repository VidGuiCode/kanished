package loadtest

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func newProbe(subscribers int, sent ...string) *probe {
	p := &probe{subscribers: subscribers, index: 3, open: map[string]*change{}, done: make(chan struct{}, 1)}
	for _, id := range sent {
		p.open[id] = &change{sent: time.Now(), left: subscribers}
	}
	return p
}

func stream(ids ...string) io.ReadCloser {
	var b strings.Builder
	b.WriteString(": ok\n\nevent: presence\ndata: {\"id\":\"a\"}\n\n")
	for _, id := range ids {
		fmt.Fprintf(&b, ": keep-alive\n\nevent: event\ndata: {\"seq\":1,\"id\":%q,\"blob\":\"x\"}\n\n", id)
	}
	return io.NopCloser(strings.NewReader(b.String()))
}

// TestProbe: only the own changes count, and one that a stream did not show is an error.
func TestProbe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newProbe(2, "a", "b")
		time.Sleep(20 * time.Millisecond)
		p.read(stream("other", "a", "b"))
		time.Sleep(10 * time.Millisecond)
		p.read(stream("a"))
		start := time.Now()
		got := p.wait(t.Context())
		if waited := time.Since(start); waited != deliverWithin {
			t.Errorf("waited %s for the last change", waited)
		}
		var durs []time.Duration
		for _, s := range got[:3] {
			durs = append(durs, s.Dur)
		}
		if len(got) != 4 || fmt.Sprint(durs) != "[20ms 20ms 30ms]" || got[0].Err || got[2].Err || got[0].Room != 3 {
			t.Errorf("samples: %+v", got)
		}
		if last := got[3]; !last.Err || last.Why != "a stream ended before all changes arrived" {
			t.Errorf("the missing one: %+v", last)
		}
	})
}

func TestProbeWaitsForTheLast(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newProbe(1, "a", "b")
		go func() {
			time.Sleep(time.Second)
			p.arrived("b", time.Now())
			time.Sleep(time.Second)
			p.arrived("a", time.Now())
		}()
		start := time.Now()
		if got := p.wait(t.Context()); len(got) != 2 || time.Since(start) != 2*time.Second || got[0].Err || got[1].Dur != 2*time.Second {
			t.Errorf("after %s: %+v", time.Since(start), got)
		}
		late := newProbe(1, "a")
		late.arrived("a", time.Now().Add(deliverWithin+1))
		if got := late.wait(t.Context()); len(got) != 1 || !got[0].Err {
			t.Errorf("a late change: %+v", got)
		}
	})
}

// fakeServer is a server that shows every change after 30 ms, or never answers a request for a stream.
type fakeServer struct {
	silent bool
	refuse bool                                // answers 500 and stores nothing
	answer func(n int) (status int, err error) // to the change n, from 1, after it was shown; nil: 201
	start  time.Time
	mu     sync.Mutex
	sent   []time.Duration // when each change came
	open   []*io.PipeWriter
}

func (f *fakeServer) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet {
		if f.silent {
			<-r.Context().Done()
			return nil, r.Context().Err()
		}
		body, w := io.Pipe()
		context.AfterFunc(r.Context(), func() { _ = w.CloseWithError(io.EOF) })
		f.mu.Lock()
		defer f.mu.Unlock()
		f.open = append(f.open, w)
		return &http.Response{StatusCode: 200, Body: body}, nil
	}
	var change struct{ ID string }
	if err := json.NewDecoder(r.Body).Decode(&change); err != nil {
		return nil, err
	}
	if f.refuse {
		return &http.Response{StatusCode: 500, Body: http.NoBody}, nil
	}
	n := f.show(change.ID)
	status, err := 201, error(nil)
	if f.answer != nil { // outside the lock: it can take time
		status, err = f.answer(n)
	}
	if err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: status, Body: http.NoBody}, nil
}

// show sends a change to all streams and returns its number.
func (f *fakeServer) show(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, time.Since(f.start))
	n := len(f.sent)
	time.Sleep(30 * time.Millisecond)
	for _, w := range f.open {
		fmt.Fprintf(w, "event: event\ndata: {\"id\":%q}\n\n", id)
	}
	return n
}

// TestRunSSE runs on a fake clock: the changes begin after the warm-up, one in a second.
func TestRunSSE(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeServer{start: time.Now()}
		cfg := Config{URL: "http://x", Subscribers: 2, Warmup: 10 * time.Second, Duration: 3 * time.Second, HTTP: &http.Client{Transport: f}}
		samples, err := RunSSE(t.Context(), cfg, []Room{{ID: "AAAAAAAAAAAAAAAAAAAAAA", CardIDs: []string{"AAAAAAAAAAA"}}})
		if err != nil {
			t.Fatal(err)
		}
		if got := fmt.Sprint(f.sent); got != "[10s 11s 12s]" {
			t.Errorf("changes at %s", got)
		}
		if s := Summarize(samples, cfg.Duration); s.Count != 6 || s.Errors != 0 || s.P50 != 30*time.Millisecond || s.Max != 30*time.Millisecond {
			t.Errorf("samples: %+v", s)
		}
	})
}

// TestRunSSEAnswer: a change is an error when its answer is one, whether the streams show it or not, and only once.
func TestRunSSEAnswer(t *testing.T) {
	second := func(status int, err error) func(int) (int, error) {
		return func(n int) (int, error) {
			if n == 2 {
				time.Sleep(time.Millisecond) // both streams have counted it by then
				return status, err
			}
			return 201, nil
		}
	}
	for name, tc := range map[string]struct {
		server        *fakeServer
		count, errors int
		why           string
	}{
		"shown, then status 500": {&fakeServer{answer: second(500, nil)}, 6, 1, "store a change: status 500 (no code)"},
		"shown, no answer":       {&fakeServer{answer: second(0, io.ErrUnexpectedEOF)}, 6, 1, "unexpected EOF"},
		"not stored":             {&fakeServer{refuse: true}, 0, 3, "store a change: status 500 (no code)"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				cfg := Config{URL: "http://x", Subscribers: 2, Duration: 3 * time.Second, HTTP: &http.Client{Transport: tc.server}}
				samples, err := RunSSE(t.Context(), cfg, []Room{{ID: "AAAAAAAAAAAAAAAAAAAAAA", CardIDs: []string{"AAAAAAAAAAA"}}})
				if err != nil {
					t.Fatal(err)
				}
				r := good()
				if r.SSE = Summarize(samples, cfg.Duration); r.SSE.Count != tc.count || r.SSE.Errors != tc.errors || !strings.Contains(r.SSE.Why, tc.why) {
					t.Errorf("samples: %+v", r.SSE)
				}
				if r.Pass() {
					t.Error("the result passes")
				}
			})
		})
	}
}

// TestRunSSESlowAnswer: the changes go out once a second, also when each answer takes three.
func TestRunSSESlowAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeServer{start: time.Now(), answer: func(int) (int, error) {
			time.Sleep(3 * time.Second)
			return 201, nil
		}}
		cfg := Config{URL: "http://x", Subscribers: 1, Duration: 4 * time.Second, HTTP: &http.Client{Transport: f}}
		samples, err := RunSSE(t.Context(), cfg, []Room{{ID: "AAAAAAAAAAAAAAAAAAAAAA", CardIDs: []string{"AAAAAAAAAAA"}}})
		if err != nil {
			t.Fatal(err)
		}
		if got := fmt.Sprint(f.sent); got != "[0s 1s 2s 3s]" {
			t.Errorf("changes at %s", got)
		}
		if s := Summarize(samples, cfg.Duration); s.Count != 4 || s.Errors != 0 || s.Max != 30*time.Millisecond {
			t.Errorf("samples: %+v", s)
		}
	})
}

// TestRunSSESilent: a proxy that holds the streams back ends the run with a reason.
func TestRunSSESilent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		cfg := Config{URL: "http://x", Subscribers: 1, Duration: time.Second, HTTP: &http.Client{Transport: &fakeServer{silent: true}}}
		_, err := RunSSE(t.Context(), cfg, []Room{{ID: "r"}})
		if err == nil || err.Error() != "open a stream: no answer within 1m0s; a proxy may hold the stream back" {
			t.Errorf("%v", err)
		}
		if waited := time.Since(start); waited != patience {
			t.Errorf("waited %s", waited)
		}
	})
}

// TestRunSSERefused: a server that opens no stream ends the run, and one that does not take the changes
// gives errors.
func TestRunSSERefused(t *testing.T) {
	cfg := small(startServer(t), 1)
	rooms := setup(t, cfg)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer proxy.Close()
	refused := cfg
	refused.URL = proxy.URL
	if _, err := RunSSE(t.Context(), refused, rooms); err == nil || err.Error() != "open a stream: status 429 (no code)" {
		t.Errorf("no stream: %v", err)
	}
	rooms[0].ID = "AAAAAAAAAAAAAAAAAAAAAA"
	if _, err := RunSSE(t.Context(), cfg, rooms); err == nil || err.Error() != "open a stream: status 404 (room_not_found)" {
		t.Errorf("no room: %v", err)
	}
}
