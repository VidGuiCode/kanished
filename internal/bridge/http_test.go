package bridge

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/mcp"
)

// testRoomID is a valid room id (22 base64url characters).
const testRoomID = "Qm9hcmQxMjM0NTY3ODkwMQ"

// testToken returns a local token for url with fresh secret and key.
func testToken(t *testing.T, url string) crypto.Token {
	t.Helper()
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return crypto.Token{Kind: "local", URL: url, RoomID: testRoomID, TokenID: "tokenAAAAAA", Secret: secret, Key: key}
}

// sleeps records the injected sleeps.
type sleeps struct {
	mu sync.Mutex
	d  []time.Duration
}

func (s *sleeps) sleep(_ context.Context, d time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.d = append(s.d, d)
	return nil
}

// newTestRoom returns a Room against srv with recorded sleeps and a log buffer.
func newTestRoom(t *testing.T, srv *httptest.Server, tok crypto.Token, buf *bytes.Buffer) (*Room, *sleeps) {
	t.Helper()
	sl := &sleeps{}
	var log = logging.New(io.Discard, "debug")
	if buf != nil {
		log = logging.New(buf, "debug")
	}
	r, err := New(tok, Options{HTTPClient: srv.Client(), Log: log, Sleep: sl.sleep, BaseDelay: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	return r, sl
}

// scripted answers the requests with the given statuses in order (the last one repeats) and
// records the bodies.
type scripted struct {
	mu       sync.Mutex
	statuses []int
	bodies   []string
	header   http.Header
	reply    string
	n        int
}

func (s *scripted) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, _ := io.ReadAll(r.Body)
	s.bodies = append(s.bodies, string(b))
	st := s.statuses[min(s.n, len(s.statuses)-1)]
	s.n++
	for k, v := range s.header {
		w.Header()[k] = v
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(st)
	if st >= 200 && st < 300 {
		_, _ = io.WriteString(w, s.reply)
		return
	}
	_, _ = io.WriteString(w, `{"error":{"code":"bad_request","message":"no"}}`)
}

func (s *scripted) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.n
}

func TestRetryOn5xx(t *testing.T) {
	h := &scripted{statuses: []int{503, 503, 201}, reply: `{"seq":7,"ts":1}`}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	var out struct{ Seq int64 }
	if err := r.api.do(context.Background(), "POST", "/api/v1/rooms/x/events", map[string]string{"id": "abc", "blob": "b"}, &out); err != nil {
		t.Fatal(err)
	}
	if h.count() != 3 || out.Seq != 7 {
		t.Fatalf("requests = %d, seq = %d; want 3, 7", h.count(), out.Seq)
	}
	if h.bodies[0] != h.bodies[1] || h.bodies[1] != h.bodies[2] {
		t.Fatalf("retries changed the body: %q", h.bodies)
	}
	if len(sl.d) != 2 {
		t.Fatalf("sleeps = %v, want 2", sl.d)
	}
}

func TestNoRetryOn4xx(t *testing.T) {
	h := &scripted{statuses: []int{400}}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	err := r.api.do(context.Background(), "GET", "/x", nil, nil)
	var ae *mcp.APIError
	if !errors.As(err, &ae) || ae.Status != 400 || ae.Code != "bad_request" || h.count() != 1 {
		t.Fatalf("err = %v, requests = %d", err, h.count())
	}
}

func TestRetryAfter(t *testing.T) {
	h := &scripted{statuses: []int{429, 200}, header: http.Header{"Retry-After": {"2"}}, reply: `{}`}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	if _, err := mcp.NewTools(r, mcp.Identity{}, nil, nil).ListBoards(t.Context(), mcp.ListBoardsInput{}); err != nil {
		t.Fatal(err)
	}
	if len(sl.d) != 1 || sl.d[0] != 2*time.Second {
		t.Fatalf("sleeps = %v, want [2s]", sl.d)
	}
	// A long Retry-After is reported in full without blocking the tool.
	h2 := &scripted{statuses: []int{429, 200}, header: http.Header{"Retry-After": {"3600"}}, reply: `{}`}
	srv2 := httptest.NewServer(h2)
	defer srv2.Close()
	r2, sl2 := newTestRoom(t, srv2, testToken(t, srv2.URL), nil)
	_, err := mcp.NewTools(r2, mcp.Identity{}, nil, nil).ListBoards(t.Context(), mcp.ListBoardsInput{})
	if err == nil || err.Error() != "Rate limit reached. Try again in 3600 seconds." || h2.count() != 1 || len(sl2.d) != 0 {
		t.Fatalf("long delay: err %v, requests %d, sleeps %v", err, h2.count(), sl2.d)
	}
}

func TestRetryGivesUp(t *testing.T) {
	h := &scripted{statuses: []int{503}}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	err := r.api.do(context.Background(), "GET", "/x", nil, nil)
	var ae *mcp.APIError
	if !errors.As(err, &ae) || ae.Status != 503 {
		t.Fatalf("err = %v", err)
	}
	if h.count() != 4 { // MaxRetries (3) + 1
		t.Fatalf("requests = %d, want 4", h.count())
	}
	// The delays grow and stay within the cap.
	for i, d := range sl.d {
		base := time.Millisecond << i
		if d < base || d >= base+base/2+time.Nanosecond {
			t.Errorf("sleep %d = %v, want in [%v, %v)", i, d, base, base+base/2)
		}
	}
}

func TestBackoffCap(t *testing.T) {
	a := &API{opts: Options{BaseDelay: 4 * time.Second}}
	for n := range 5 {
		if d := a.backoff(n); d > maxBackoff || d < time.Second {
			t.Errorf("backoff(%d) = %v", n, d)
		}
	}
	if d := a.backoff(40); d != maxBackoff {
		t.Errorf("backoff(40) = %v, want %v", d, maxBackoff)
	}
	// A random part, so that the bridges that lost the server do not all come back at the same moment.
	waits := map[time.Duration]bool{}
	for range 50 {
		d := a.backoff(0)
		if d < 4*time.Second || d >= 6*time.Second {
			t.Fatalf("backoff(0) = %v, want 4 s to 6 s", d)
		}
		waits[d] = true
	}
	if len(waits) < 2 {
		t.Error("backoff(0) is the same 50 times")
	}
}

func TestNetworkErrorRetried(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	url := "http://" + ln.Addr().String()
	_ = ln.Close() // nothing listens any more
	var buf bytes.Buffer
	sl := &sleeps{}
	r, err := New(testToken(t, url), Options{Log: logging.New(&buf, "debug"), Sleep: sl.sleep, BaseDelay: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.api.do(context.Background(), "GET", "/api/v1/rooms/x/events?after=1&limit=2", nil, nil); err == nil {
		t.Fatal("no error from a closed listener")
	}
	if len(sl.d) != 3 {
		t.Fatalf("sleeps = %d, want 3 retries", len(sl.d))
	}
	if !strings.Contains(buf.String(), "retrying request") || strings.Contains(buf.String(), "after=") {
		t.Fatalf("log: %s", buf.String())
	}
}

func TestContextCancelNotRetried(t *testing.T) {
	h := &scripted{statuses: []int{503}}
	srv := httptest.NewServer(h)
	defer srv.Close()
	r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := r.api.do(ctx, "GET", "/x", nil, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if len(sl.d) != 0 {
		t.Fatalf("a cancelled request was retried: %v", sl.d)
	}
	// A sleep that ends with the context stops the retries.
	ctx2, cancel2 := context.WithCancel(context.Background())
	r2, err := New(testToken(t, srv.URL), Options{HTTPClient: srv.Client(), BaseDelay: time.Hour,
		Sleep: func(ctx context.Context, d time.Duration) error { cancel2(); return sleepCtx(ctx, d) }})
	if err != nil {
		t.Fatal(err)
	}
	if err := r2.api.do(ctx2, "GET", "/x", nil, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

func TestSleepCtx(t *testing.T) {
	if err := sleepCtx(context.Background(), time.Millisecond); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := sleepCtx(ctx, time.Hour); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}

func TestErrorMapping(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		body   string
		check  func(error) bool
	}{
		"401": {401, `{"error":{"code":"unauthorized","message":"x"}}`, func(err error) bool { return errors.Is(err, mcp.ErrTokenInvalid) }},
		"404 room_not_found": {404, `{"error":{"code":"room_not_found","message":"room not found"}}`,
			func(err error) bool { return errors.Is(err, mcp.ErrRoomNotFound) }},
		"404 not_found": {404, `{"error":{"code":"not_found","message":"nope"}}`, func(err error) bool {
			var ae *mcp.APIError
			return errors.As(err, &ae) && ae.Status == 404 && ae.Code == "not_found" && ae.Message == "nope"
		}},
		"HTML body": {418, `<html>teapot</html>`, func(err error) bool {
			var ae *mcp.APIError
			return errors.As(err, &ae) && ae.Status == 418 && ae.Code == "bad_response" && ae.Message == "unexpected response"
		}},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, tc.body)
		}))
		r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
		if err := r.api.do(context.Background(), "GET", "/x", nil, nil); !tc.check(err) {
			t.Errorf("%s: err = %v", name, err)
		}
		srv.Close()
	}
	// A 2xx body that is not the expected JSON is bad_response too.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `not json`)
	}))
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	var out struct{}
	var ae *mcp.APIError
	if err := r.api.do(context.Background(), "GET", "/x", nil, &out); !errors.As(err, &ae) || ae.Code != "bad_response" {
		t.Fatalf("err = %v", err)
	}
}

func TestAuthHeader(t *testing.T) {
	var got *http.Request
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Clone(context.Background())
		_, _ = io.WriteString(w, `{}`)
	}))
	defer srv.Close()
	tok := testToken(t, srv.URL)
	r, _ := newTestRoom(t, srv, tok, nil)
	if err := r.api.do(context.Background(), "POST", "/api/v1/rooms/"+testRoomID+"/events", map[string]string{"id": "x"}, nil); err != nil {
		t.Fatal(err)
	}
	if got.Header.Get("Authorization") != "Bearer "+crypto.B64U(tok.Secret) {
		t.Fatalf("Authorization = %q", got.Header.Get("Authorization"))
	}
	if got.Header.Get("Accept") != "application/json" || got.Header.Get("Content-Type") != "application/json" ||
		got.Header.Get("User-Agent") != "kanished-bridge/dev" {
		t.Fatalf("headers = %v", got.Header)
	}
	if got.URL.RawQuery != "" || strings.Contains(got.URL.String(), crypto.B64U(tok.Secret)) {
		t.Fatalf("URL carries data: %s", got.URL)
	}
}

func TestLogsHaveNoSecrets(t *testing.T) {
	h := &scripted{statuses: []int{503, 502, 500, 504}}
	srv := httptest.NewServer(h)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	var buf bytes.Buffer
	r, _ := newTestRoom(t, srv, tok, &buf)
	_, err := r.Append(context.Background(), testPayload("Secret title"))
	if err == nil {
		t.Fatal("no error")
	}
	if strings.Count(buf.String(), "retrying request") != 3 {
		t.Fatalf("log: %s", buf.String())
	}
	for _, s := range []string{tok.String(), crypto.B64U(tok.Secret), crypto.B64U(tok.Key[:]), "Secret title", h.bodies[0]} {
		if strings.Contains(buf.String(), s) || strings.Contains(err.Error(), s) {
			t.Fatalf("a secret or content reached the log or the error")
		}
	}
}

func TestBridge429(t *testing.T) {
	for _, tc := range []struct {
		name, header string
		statuses     []int
		wait         time.Duration
		requests     int
		wantError    string
	}{
		{"one second", "1", []int{429, 200}, time.Second, 4, ""},
		{"ten seconds", "10", []int{429, 200}, 10 * time.Second, 4, ""},
		{"missing", "", []int{429, 200}, 5 * time.Second, 4, ""},
		{"invalid", "+2", []int{429, 200}, 5 * time.Second, 4, ""},
		{"zero", "0", []int{429, 200}, 5 * time.Second, 4, ""},
		{"large", "9999999999999999999999999", []int{429, 200}, 5 * time.Second, 4, ""},
		{"over cutoff", "11", []int{429, 200}, 0, 1, "Rate limit reached. Try again in 11 seconds."},
		{"refused again", "3", []int{429, 429, 200}, 3 * time.Second, 2, "Rate limit reached. Try again in 3 seconds."},
		{"later GET in same tool", "2", []int{429, 200, 429, 200}, 2 * time.Second, 3, "Rate limit reached. Try again in 2 seconds."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := &scripted{statuses: tc.statuses, reply: `{}`}
			if tc.header != "" {
				h.header = http.Header{"Retry-After": {tc.header}}
			}
			srv := httptest.NewServer(h)
			defer srv.Close()
			r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
			tools := mcp.NewTools(r, mcp.Identity{}, nil, nil)
			text, err := tools.ListBoards(t.Context(), mcp.ListBoardsInput{})
			if tc.wantError == "" {
				if err != nil || !strings.Contains(text, "1 board in this room") {
					t.Fatalf("read after retry: %q, %v", text, err)
				}
			} else if err == nil || err.Error() != tc.wantError {
				t.Fatalf("err = %v, want %q", err, tc.wantError)
			}
			// A successful first read loads room info, a snapshot and events.
			if h.count() != tc.requests || (tc.wait == 0 && len(sl.d) != 0) ||
				(tc.wait > 0 && (len(sl.d) != 1 || sl.d[0] != tc.wait)) {
				t.Fatalf("requests %d, waits %v; want %d and %v", h.count(), sl.d, tc.requests, tc.wait)
			}
		})
	}
	t.Run("write refused before append", func(t *testing.T) {
		h := &scripted{statuses: []int{429, 200}, reply: `{}`}
		srv := httptest.NewServer(h)
		defer srv.Close()
		r, sl := newTestRoom(t, srv, testToken(t, srv.URL), nil)
		tools := mcp.NewTools(r, mcp.Identity{Rights: "edit"}, nil, nil)
		_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "First", Column: "To do"})
		if err == nil || err.Error() != "Rate limit reached. Try again in 5 seconds." || h.count() != 1 || len(sl.d) != 0 {
			t.Fatalf("err %v, requests %d, waits %v", err, h.count(), sl.d)
		}
	})
	t.Run("write refused at append", func(t *testing.T) {
		f := newFakeAPI("edit")
		h := &scripted{statuses: []int{429, 201}, header: http.Header{"Retry-After": {"7"}}, reply: `{"seq":2}`}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if req.Method == http.MethodPost {
				h.ServeHTTP(w, req)
				return
			}
			f.ServeHTTP(w, req)
		}))
		defer srv.Close()
		tok := testToken(t, srv.URL)
		f.seed(t, tok.Key, 1)
		r, sl := newTestRoom(t, srv, tok, nil)
		tools := mcp.NewTools(r, mcp.Identity{RoomID: tok.RoomID, TokenID: tok.TokenID, Rights: "edit"}, nil, nil)
		_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "First", Column: "To do"})
		if err == nil || err.Error() != "Rate limit reached. Try again in 7 seconds." || h.count() != 1 || len(sl.d) != 0 {
			t.Fatalf("err %v, posts %d, waits %v", err, h.count(), sl.d)
		}
	})
	t.Run("cancel while waiting", func(t *testing.T) {
		h := &scripted{statuses: []int{429, 200}, header: http.Header{"Retry-After": {"1"}}}
		srv := httptest.NewServer(h)
		defer srv.Close()
		r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		r.api.opts.Sleep = func(ctx context.Context, d time.Duration) error {
			cancel()
			return sleepCtx(ctx, d)
		}
		_, err := mcp.NewTools(r, mcp.Identity{}, nil, nil).GetBoard(ctx, mcp.GetBoardInput{})
		if err == nil || ctx.Err() != context.Canceled || h.count() != 1 {
			t.Fatalf("err %v, ctx %v, requests %d", err, ctx.Err(), h.count())
		}
	})
}

// boardFor returns a fake API with a one-column board and the tools of an edit token whose client
// has a short timeout. wrap may replace the handler.
func boardFor(t *testing.T, timeout time.Duration, wrap func(*fakeAPI) http.Handler) (*fakeAPI, *mcp.Tools) {
	t.Helper()
	f := newFakeAPI("edit")
	srv := httptest.NewServer(wrap(f))
	t.Cleanup(srv.Close)
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 1)
	client := srv.Client()
	client.Timeout = timeout
	r, err := New(tok, Options{HTTPClient: client, Sleep: (&sleeps{}).sleep, BaseDelay: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	return f, mcp.NewTools(r, mcp.Identity{RoomID: tok.RoomID, TokenID: tok.TokenID, Rights: "edit"}, nil, nil)
}

// TestLateOrCutAnswerIsRetried: the server stores the event but its first answers come too late, cut
// off or from a proxy. The same event id is sent again, so there is one card; when no good answer
// ever comes, the agent hears that the change may have been saved.
func TestLateOrCutAnswerIsRetried(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	for _, tc := range []struct {
		name  string
		spoil func(w http.ResponseWriter, r *http.Request)
		posts int // POSTs sent when every answer is spoiled
	}{
		{"late", func(_ http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}, 2},
		{"late body", func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `{"seq":`)
			w.(http.Flusher).Flush()
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}, 2},
		{"cut body", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "100")
			w.WriteHeader(201)
			_, _ = io.WriteString(w, `{"seq":2`)
		}, 4},
		{"no seq", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, `{}`) }, 1},
		{"proxy error", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(504)
			_, _ = io.WriteString(w, `<html>`)
		}, 4},
	} {
		for _, spoiled := range []int{1, 100} {
			t.Run(fmt.Sprintf("%s %d times", tc.name, spoiled), func(t *testing.T) {
				var posts atomic.Int32
				f, tools := boardFor(t, 700*time.Millisecond, func(f *fakeAPI) http.Handler {
					return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if r.Method == http.MethodPost && int(posts.Add(1)) <= spoiled {
							f.ServeHTTP(httptest.NewRecorder(), r) // stored, but the answer is lost
							tc.spoil(w, r)
							return
						}
						f.ServeHTTP(w, r)
					})
				})
				text, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "Pay invoice", Column: "To do"})
				if spoiled == 1 && tc.posts > 1 {
					if err != nil || !strings.HasPrefix(text, "Created card ") || posts.Load() != 2 {
						t.Fatalf("%q, %v after %d posts", text, err, posts.Load())
					}
				} else if !errors.Is(err, mcp.ErrUnconfirmed) || int(posts.Load()) != tc.posts {
					t.Fatalf("%q, %v after %d posts, want ErrUnconfirmed after %d", text, err, posts.Load(), tc.posts)
				}
				f.mu.Lock()
				defer f.mu.Unlock()
				if len(f.envs) != 2 {
					t.Fatalf("%d events stored, want the board and one card", len(f.envs))
				}
			})
		}
	}
}

// TestDefiniteRefusalIsNotUnconfirmed: a refusal by the server itself keeps its own sentence.
func TestDefiniteRefusalIsNotUnconfirmed(t *testing.T) {
	_, tools := boardFor(t, 5*time.Second, func(f *fakeAPI) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				f.ServeHTTP(w, r)
				return
			}
			w.WriteHeader(507)
			_, _ = io.WriteString(w, `{"error":{"code":"room_full","message":"x"}}`)
		})
	})
	_, err := tools.CreateCard(t.Context(), mcp.CreateCardInput{Title: "x", Column: "To do"})
	if err == nil || err.Error() != "The room has reached its size limit. No more changes can be saved." {
		t.Fatalf("err = %v", err)
	}
}

// TestRedirectsAreRefused: a redirect is never followed, so the bearer stays with the token's own
// address and a write never turns into a read that looks like success.
func TestRedirectsAreRefused(t *testing.T) {
	var followed atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		followed.Add(1)
		_, _ = io.WriteString(w, `{"seq":7,"rights":"edit"}`)
	}))
	defer target.Close()
	for _, status := range []int{301, 302, 303, 307, 308} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+r.URL.Path, status)
		}))
		client := srv.Client()
		r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
		if _, err := r.Identity(t.Context()); !errors.Is(err, mcp.ErrServerMoved) {
			t.Errorf("%d: Identity: %v", status, err)
		}
		if _, err := r.Append(t.Context(), testPayload("x")); !errors.Is(err, mcp.ErrServerMoved) {
			t.Errorf("%d: Append: %v", status, err)
		}
		if client.CheckRedirect != nil {
			t.Error("the caller's client was changed")
		}
		srv.Close()
	}
	if followed.Load() != 0 {
		t.Fatalf("%d redirects were followed", followed.Load())
	}
}

// TestLargePages: a page over the read limit is asked again in smaller pages.
func TestLargePages(t *testing.T) {
	f := newFakeAPI("read")
	var limits []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if l := r.URL.Query().Get("limit"); l != "" {
			limits = append(limits, l)
		}
		f.ServeHTTP(w, r)
	}))
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 2)
	text := strings.Repeat("d", 19_000)
	for seq := int64(3); seq <= 702; seq++ {
		blob, err := events.Encrypt(tok.Key, testRoomID, events.Payload{V: 1, Type: events.TypeCardUpdated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"card0000002","description":%q}`, text)})
		if err != nil {
			t.Fatal(err)
		}
		f.envs = append(f.envs, events.Envelope{Seq: seq, ID: fmt.Sprintf("evt%019d", seq), Actor: events.ActorLinkOwner, TS: seq, Blob: blob})
	}
	r, _ := newTestRoom(t, srv, tok, nil)
	st, err := r.Load(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if st.LastSeq != 702 || st.Cards["card0000002"].Description != text {
		t.Fatalf("lastSeq %d", st.LastSeq)
	}
	if strings.Join(limits, ",") != "1000,500,500" {
		t.Fatalf("limits asked: %v", limits)
	}
}
