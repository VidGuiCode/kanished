package server

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/store"
)

// scrape returns the text of the metrics.
func scrape(t *testing.T, s *Server) string {
	t.Helper()
	rec := httptest.NewRecorder()
	s.metricsServer().Handler.ServeHTTP(rec, httptest.NewRequest("GET", metricsPath, nil))
	if rec.Code != 200 {
		t.Fatalf("scrape: %d %s", rec.Code, rec.Body)
	}
	return rec.Body.String()
}

// numbers returns the metrics by name with labels.
func numbers(t *testing.T, s *Server) map[string]int64 {
	t.Helper()
	out := map[string]int64{}
	for line := range strings.Lines(scrape(t, s)) {
		if strings.HasPrefix(line, "#") {
			continue
		}
		name, v, _ := strings.Cut(strings.TrimSpace(line), " ")
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		out[name] = n
	}
	return out
}

// moved are the metrics that depend on the program and the clock, not on what a test does.
var moved = regexp.MustCompile(`^kanished_(go_|uptime_|storage_)`)

// wantMoved runs f and compares how the metrics changed. Those that want does not name must stay.
func wantMoved(t *testing.T, s *Server, want map[string]int64, f func()) {
	t.Helper()
	before := numbers(t, s)
	f()
	for name, v := range numbers(t, s) {
		if d := v - before[name]; d != want[name] && !moved.MatchString(name) {
			t.Errorf("%s: %+d, want %+d", name, d, want[name])
		}
	}
	for name := range want {
		if _, ok := before[name]; !ok {
			t.Errorf("no metric %s", name)
		}
	}
}

func requests(route, class string) string {
	return fmt.Sprintf("kanished_http_requests_total{route=%q,class=%q}", route, class)
}

func refusals(limit string) string {
	return fmt.Sprintf("kanished_limit_refusals_total{limit=%q}", limit)
}

func TestMetricsRouteClass(t *testing.T) {
	s := testServer(t, t.TempDir())
	s.assets["dist/assets/app.js"] = &asset{}
	id := "AAAAAAAAAAAAAAAAAAAAAA"
	for _, tc := range []struct {
		method, path string
		want         metrics.Route
	}{
		{"POST", "/api/v1/rooms", metrics.RouteAPI},
		{"GET", "/api/v1/rooms/" + id, metrics.RouteAPI},
		{"GET", "/api/v1/rooms/" + id + "/stream", metrics.RouteStream},
		{"GET", "/api/v1/rooms/" + id + "/x/stream", metrics.RouteAPI},
		{"GET", "/api/v1/rooms/" + id + "/streams", metrics.RouteAPI},
		{"GET", "/api/v1/rooms//stream", metrics.RouteAPI},
		{"GET", "/api/v1/rooms/stream", metrics.RouteAPI},
		{"GET", "/api/nope", metrics.RouteAPI},
		{"POST", "/mcp", metrics.RouteMCP},
		{"GET", "/oauth/authorize", metrics.RouteOAuth},
		{"POST", "/oauth/token", metrics.RouteOAuth},
		{"GET", "/.well-known/oauth-authorization-server", metrics.RouteOAuth},
		{"GET", "/healthz", metrics.RouteHealth},
		{"GET", "/", metrics.RouteStatic},
		{"HEAD", "/", metrics.RouteStatic},
		{"GET", "/assets/app.js", metrics.RouteStatic},
		{"GET", "/r/" + id, metrics.RouteStatic},
		{"GET", "/wp-login.php", metrics.RouteOther},
		{"POST", "/", metrics.RouteOther},
		{"GET", "/metrics", metrics.RouteOther},
		{"BREW", "/pot", metrics.RouteOther},
		{"OPTIONS", "*", metrics.RouteOther},
	} {
		if got := s.routeClass(tc.method, tc.path); got != tc.want {
			t.Errorf("%s %q: %d, want %d", tc.method, tc.path, got, tc.want)
		}
	}
}

// TestMetricsNotPublic: the public address does not have the metrics, whatever the settings are.
func TestMetricsNotPublic(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	for _, addr := range []string{"", "127.0.0.1:9090"} {
		s.cfg.MetricsAddr = addr
		for _, method := range []string{"GET", "POST"} {
			wantError(t, method+" with "+addr, doReq(t, s, method, metricsPath, nil, ""), 404, "not_found")
		}
	}
}

func TestMetricsCount(t *testing.T) {
	s, clock := newCapServer(t, 3, config.Default().MaxTotalStorage)
	var roomID, path string
	var secrets map[store.Role][]byte
	wantMoved(t, s, map[string]int64{"kanished_rooms": 1, "kanished_rooms_created_total": 1, requests("api", "2xx"): 1}, func() {
		roomID, secrets = newTestRoom(t, s)
	})
	path = "/api/v1/rooms/" + roomID
	edit, owner := bearer(secrets[store.RoleEdit]), bearer(secrets[store.RoleOwner])
	send := func(status int, method, path string, body []byte, auth string) {
		t.Helper()
		if rec := doReq(t, s, method, path, body, auth); rec.Code != status {
			t.Errorf("%s %s: %d, want %d: %s", method, path, rec.Code, status, rec.Body)
		}
	}

	wantMoved(t, s, map[string]int64{"kanished_events_total": 1, requests("api", "2xx"): 2}, func() {
		body := eventBody(t, roomID, eventIDA)
		send(201, "POST", path+"/events", body, edit)
		send(200, "POST", path+"/events", body, edit) // the same again is no new event
	})
	wantMoved(t, s, map[string]int64{"kanished_events_total": 1, requests("api", "2xx"): 1}, func() {
		batch := fmt.Sprintf(`{"events":[%s,%s]}`, eventBody(t, roomID, eventIDA), eventBody(t, roomID, eventIDB))
		send(201, "POST", path+"/events/batch", []byte(batch), edit)
	})
	wantMoved(t, s, map[string]int64{requests("api", "4xx"): 2, requests("static", "2xx"): 1, requests("other", "4xx"): 1}, func() {
		send(401, "GET", path, nil, "")
		send(404, "GET", "/api/v1/nope", nil, "")
		send(200, "GET", "/", nil, "")
		send(404, "GET", "/wp-login.php", nil, "")
	})

	s.cfg.MaxTokensPerRoom = 1
	mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	wantMoved(t, s, map[string]int64{refusals("tokens"): 1, requests("api", "4xx"): 1}, func() {
		postToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	})
	s.cfg.MaxRooms = 1
	wantMoved(t, s, map[string]int64{refusals("rooms"): 1, requests("api", "4xx"): 1}, func() { postRoom(t, s) })
	s.cfg.MaxRooms = 3
	was := s.cfg.MaxTotalStorage
	fillStorage(s, clock)
	wantMoved(t, s, map[string]int64{refusals("storage"): 3, requests("api", "5xx"): 3}, func() {
		postRoom(t, s)
		send(507, "POST", path+"/events", eventBody(t, roomID, "GGGGGGGGGGGGGGGGGGGGGA"), edit)
		s.cfg.MaxTokensPerRoom = 5
		postToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	})
	s.cfg.MaxTotalStorage = was
	st := s.writer
	s.writer = fullWriter{}
	wantMoved(t, s, map[string]int64{refusals("storage"): 1, requests("api", "5xx"): 1}, func() { postRoom(t, s) })
	wantMoved(t, s, map[string]int64{refusals("storage"): 1, requests("api", "5xx"): 1}, func() {
		send(507, "PATCH", path, []byte(`{"inactivityDays":7}`), owner)
	})
	s.writer = &errWriter{err: store.ErrRoomFull}
	wantMoved(t, s, map[string]int64{refusals("room_size"): 1, requests("api", "5xx"): 1}, func() {
		send(507, "POST", path+"/events", eventBody(t, roomID, "GGGGGGGGGGGGGGGGGGGGGA"), edit)
	})
	s.writer = st

	wantMoved(t, s, map[string]int64{"kanished_rooms": -1, "kanished_rooms_deleted_total{reason=\"burn\"}": 1,
		requests("api", "2xx"): 1, requests("api", "4xx"): 1}, func() {
		send(204, "DELETE", path, nil, owner)
		send(404, "DELETE", path, nil, owner)
	})
}

// TestMetricsRateLimited: every 429 counts, whoever wrote it, and so does a tool call that is refused inside
// a 200.
func TestMetricsRateLimited(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimitToken = config.RateLimit{N: 3, Per: time.Minute} })
	b := newWebBoard(t, s, "read")
	one, two := connectApp(t, s, b), connectApp(t, s, b)
	s.daily = limits.NewDailyCounter(1, 24*time.Hour, s.now)
	postRoom(t, s)
	wantMoved(t, s, map[string]int64{"kanished_rate_limited_total": 1, refusals("rooms_per_ip"): 1, requests("api", "4xx"): 1}, func() {
		postRoom(t, s)
	})
	for range 2 {
		toolText(t, one.send(boardCall))
	}
	toolText(t, two.send(boardCall))
	wantMoved(t, s, map[string]int64{"kanished_rate_limited_total": 1, requests("mcp", "2xx"): 1}, func() { two.send(boardCall) })
	for range listBoardsRate.N {
		s.rl.lists.Allow("ai:" + two.id)
	}
	wantMoved(t, s, map[string]int64{"kanished_rate_limited_total": 1, requests("mcp", "2xx"): 1}, func() {
		if text, failed := toolText(t, two.send(listCall)); !failed || !strings.HasPrefix(text, "Rate limit reached.") {
			t.Errorf("list_boards: %q", text)
		}
	})
	one.send(toolsList)
	wantMoved(t, s, map[string]int64{"kanished_rate_limited_total": 1, requests("mcp", "4xx"): 1}, func() { want429(t, one.send(toolsList)) })
}

// TestMetricsToolRefusals: a change of an AI app that a limit refuses counts, although its answer is a 200.
func TestMetricsToolRefusals(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	for err, limit := range map[error]string{store.ErrRoomFull: "room_size", store.ErrStorageFull: "storage"} {
		wantMoved(t, s, map[string]int64{refusals(limit): 1}, func() { _ = s.boardError(t.Context(), "", err, errBoardFailed) })
	}
}

// TestMetricsRecordRefused: a list of boards that does not fit any more counts like a room.
func TestMetricsRecordRefused(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	fillStorage(s, clock)
	auth, _ := newAuth(t)
	wantMoved(t, s, map[string]int64{refusals("storage"): 1, requests("api", "5xx"): 1}, func() {
		wantError(t, "new list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleOwner])), 507, "storage_full")
	})
}

func TestBurnReasonCounted(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	burned, expired := "kanished_rooms_deleted_total{reason=\"burn\"}", "kanished_rooms_deleted_total{reason=\"expired\"}"
	roomID, secrets := newTestRoom(t, s)
	newTestRoom(t, s)
	wantMoved(t, s, map[string]int64{burned: 1, "kanished_rooms": -1, requests("api", "2xx"): 1}, func() {
		doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleOwner]))
	})
	clock.add(200 * 24 * time.Hour)
	s.clockDoubt.Store(false)
	wantMoved(t, s, map[string]int64{expired: 1, "kanished_rooms": -1}, func() {
		if _, n, err := s.newSweeper().SweepOnce(t.Context()); n != 1 || err != nil {
			t.Fatalf("sweep: %d, %v", n, err)
		}
	})
}

func TestMetricsOpenStreams(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp, _ := openStreamCtx(t, ts, roomID, secrets[store.RoleView], "", ctx)
	defer resp.Body.Close()
	waitFor(t, 5*time.Second, func() bool { return numbers(t, s)["kanished_open_streams"] == 1 }, "the open stream is not shown")
	if n := numbers(t, s)[requests("stream", "2xx")]; n != 0 {
		t.Errorf("%d finished streams while it is open", n)
	}
	cancel()
	waitFor(t, 5*time.Second, func() bool {
		n := numbers(t, s)
		return n["kanished_open_streams"] == 0 && n[requests("stream", "2xx")] == 1
	}, "the end of the stream is not counted")
}

// metricLine is every line that the metrics may have: fixed names, and labels from fixed lists.
var metricLine = regexp.MustCompile(`^(# HELP kanished_[a-z_]+ [A-Za-z0-9 ,;.]+|# TYPE kanished_[a-z_]+ (gauge|counter)|` +
	`kanished_[a-z_]+(\{((route|class|limit|reason)="[a-z2-5_]+",?)+\})? [0-9]+)$`)

// TestMetricsNoIdentifiers: nothing of rooms, tokens, clients or paths is in the metrics.
func TestMetricsNoIdentifiers(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	s.metrics = metrics.New(s.now) // with the clock of the test
	var never []string
	for range 3 {
		b := newWebBoard(t, s, "edit")
		connection := connectApp(t, s, b)
		connection.send(boardCall)
		tokenID, secret := mustToken(t, s, b.entry.RoomID, b.secrets[store.RoleEdit], "local", "read")
		doReq(t, s, "GET", "/api/v1/rooms/"+b.entry.RoomID+"/events", nil, bearer(secret))
		doReq(t, s, "GET", "/r/"+b.entry.RoomID, nil, "")
		never = append(never, b.entry.RoomID, b.entry.TokenID, tokenID, bearer(secret), crypto.HashSecret(secret), b.entry.Name)
		for _, link := range b.secrets {
			never = append(never, bearer(link))
		}
	}
	reqFrom(s, "GET", "/api/v1/never-this-path", "203.0.113.77:4711", "", "X-Forwarded-For: 198.51.100.23")
	text := scrape(t, s)
	never = append(never, "never-this-path", "203.0.113", "198.51.100", "192.0.2.1", "127.0.0.1", "/", s.cfg.DataDir)
	for _, id := range never {
		if strings.Contains(text, id) {
			t.Errorf("the metrics contain %q", id)
		}
	}
	for line := range strings.Lines(text) {
		if !metricLine.MatchString(strings.TrimSuffix(line, "\n")) {
			t.Errorf("unexpected line %q", line)
		}
	}
}

// TestMetricsUnreadable: a number that cannot be read is missing, the others are there, and the log says why,
// once.
func TestMetricsUnreadable(t *testing.T) {
	log := &syncBuffer{}
	s := newTestServerWithWriter(t, log)
	if err := os.Rename(filepath.Join(s.cfg.DataDir, "rooms"), filepath.Join(s.cfg.DataDir, "away")); err != nil {
		t.Fatal(err)
	}
	// A scraper that gave up says nothing about the data, and leaves the warning of the hour to the others.
	const warning = "metrics: a number cannot be read"
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	s.metricsServer().Handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", metricsPath, nil).WithContext(gone))
	if strings.Contains(log.String(), warning) {
		t.Errorf("a scrape that was given up is in the log: %s", log.String())
	}
	for range 3 {
		text := scrape(t, s)
		if !strings.Contains(text, "\n# error reading kanished_rooms\n") || strings.Contains(text, "\nkanished_rooms ") || !strings.Contains(text, "\nkanished_events_total 0\n") {
			t.Fatalf("metrics:\n%s", text)
		}
	}
	if n := strings.Count(log.String(), warning); n != 1 {
		t.Errorf("%d lines in the log, want 1: %s", n, log.String())
	}
}

// metricsRun runs a server whose two listeners get free ports and returns their addresses. setup can change
// the server before.
func metricsRun(t *testing.T, setup func(*Server)) (s *Server, public, private string, stop func() error) {
	t.Helper()
	s = newTestServerWithLog(t, &bytes.Buffer{})
	s.log = slog.New(slog.DiscardHandler)
	s.cfg.Addr, s.cfg.MetricsAddr = "127.0.0.1:0", "localhost:0"
	bound := make(chan string, 2)
	s.runListener = func(network, addr string) (net.Listener, error) {
		ln, err := net.Listen(network, addr)
		if err == nil {
			bound <- ln.Addr().String()
		}
		return ln, err
	}
	if setup != nil {
		setup(s)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	stop = sync.OnceValue(func() error {
		cancel()
		return <-done
	})
	t.Cleanup(func() { _ = stop() })
	for _, addr := range []*string{&public, &private} {
		select {
		case *addr = <-bound:
		case <-time.After(5 * time.Second):
			t.Fatal("Run did not open both listeners")
		}
	}
	return s, public, private, stop
}

func TestMetricsListener(t *testing.T) {
	_, public, private, stop := metricsRun(t, nil)
	get := func(addr, path string) (int, string) {
		t.Helper()
		resp, err := http.Get("http://" + addr + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(body)
	}
	if status, body := get(private, "/metrics"); status != 200 || !strings.Contains(body, "\nkanished_rooms 0\n") {
		t.Errorf("metrics: %d %s", status, body)
	}
	for _, path := range []string{"/", "/healthz", "/api/v1/rooms", "/metrics/x"} {
		if status, _ := get(private, path); status != 404 {
			t.Errorf("%s at the address of the metrics: %d, want 404", path, status)
		}
	}
	if status, _ := get(public, "/metrics"); status != 404 {
		t.Errorf("metrics at the public address: %d, want 404", status)
	}
	if status, _ := get(public, "/healthz"); status != 200 {
		t.Errorf("healthz: %d", status)
	}
	if err := stop(); err != nil {
		t.Errorf("Run = %v", err)
	}
	for _, addr := range []string{public, private} {
		if c, err := net.Dial("tcp", addr); err == nil {
			_ = c.Close()
			t.Errorf("%s still answers after the end of Run", addr)
		}
	}
}

// TestMetricsListenerLimits: the listener has the limits of the public one, and connections that do nothing
// do not keep a scrape out.
func TestMetricsListenerLimits(t *testing.T) {
	s, _, addr, _ := metricsRun(t, nil)
	a, b := s.metricsServer(), s.httpServer()
	if a.ReadHeaderTimeout != b.ReadHeaderTimeout || a.ReadTimeout != b.ReadTimeout || a.IdleTimeout != b.IdleTimeout ||
		a.MaxHeaderBytes != b.MaxHeaderBytes || a.WriteTimeout != 30*time.Second {
		t.Errorf("limits %v %v %v %v %d", a.ReadHeaderTimeout, a.ReadTimeout, a.IdleTimeout, a.WriteTimeout, a.MaxHeaderBytes)
	}
	ln, err := s.listenMetrics(net.Listen)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if l, ok := ln.(*limitListener); !ok || cap(l.slots) != 16 {
		t.Errorf("the listener takes any number of connections: %T", ln)
	}
	for range maxMetricsConnections {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
	}
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(c, "GET /metrics HTTP/1.1\r\nHost: x\r\nX-Long: %s\r\n\r\n", strings.Repeat("x", 32<<10))
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Errorf("32 KiB of headers: %d, want 431", resp.StatusCode)
	}
}

// TestMetricsKeepAlive: scrapers that keep their connection after an answer do not keep another one out.
func TestMetricsKeepAlive(t *testing.T) {
	_, _, addr, _ := metricsRun(t, nil)
	for i := range maxMetricsConnections + 1 {
		c := rawRequest(t, addr, "GET /metrics HTTP/1.1\r\nHost: x\r\n\r\n")
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil {
			t.Fatalf("scrape %d: %v", i+1, err)
		}
		if _, err := io.Copy(io.Discard, resp.Body); err != nil || resp.StatusCode != 200 || resp.Close {
			t.Fatalf("scrape %d: %d, closed %v, %v", i+1, resp.StatusCode, resp.Close, err)
		}
	}
}

// TestMetricsUnreadBody: a body that never arrives holds up neither the answer nor the end of the server.
func TestMetricsUnreadBody(t *testing.T) {
	reading := make(chan struct{}, 1)
	_, _, addr, stop := metricsRun(t, func(s *Server) {
		s.storage = newStorageCache(storageCacheTTL, s.now, func(context.Context) (int64, error) {
			reading <- struct{}{}
			return 0, nil
		}, nil, nil)
	})
	send := func(method string) func() {
		c := rawRequest(t, addr, method+" /metrics HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n")
		return func() {
			t.Helper()
			_ = c.SetReadDeadline(time.Now().Add(8 * time.Second)) // without a limit of its own it is the read timeout, 30 s
			resp, err := http.ReadResponse(bufio.NewReader(c), nil)
			if err != nil {
				t.Fatalf("%s: %v", method, err)
			}
			_ = resp.Body.Close()
			if want := map[string]int{"GET": 200, "POST": 405}[method]; resp.StatusCode != want {
				t.Errorf("%s: %d, want %d", method, resp.StatusCode, want)
			}
		}
	}
	send("POST")()
	answered := send("GET")
	<-reading
	if err := stop(); err != nil {
		t.Errorf("Run = %v", err)
	}
	answered()
}

// brokenListener opens and then fails, as when the system takes the network away.
type brokenListener struct{ net.Listener }

func (brokenListener) Accept() (net.Conn, error) { return nil, errors.New("broken") }

// breakListener makes the listener of Run at addr a broken one.
func breakListener(s *Server, addr string) {
	listen := s.runListener
	s.runListener = func(network, a string) (net.Listener, error) {
		ln, err := listen(network, a)
		if err == nil && a == addr {
			ln = brokenListener{ln}
		}
		return ln, err
	}
}

// TestMetricsFailLater: the boards go on without the metrics, and the log says that they are gone. Without the
// boards the metrics end too.
func TestMetricsFailLater(t *testing.T) {
	log := &syncBuffer{}
	_, public, _, stop := metricsRun(t, func(s *Server) {
		s.log = slog.New(slog.NewTextHandler(log, nil))
		breakListener(s, s.cfg.MetricsAddr)
	})
	const line = "the metrics are not available any more"
	waitFor(t, 5*time.Second, func() bool { return strings.Contains(log.String(), line) }, "nothing in the log")
	resp, err := http.Get("http://" + public + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if n := strings.Count(log.String(), line); resp.StatusCode != 200 || n != 1 {
		t.Errorf("healthz: %d, %d lines in the log", resp.StatusCode, n)
	}
	if err := stop(); err != nil {
		t.Errorf("Run = %v", err)
	}

	_, _, private, _ := metricsRun(t, func(s *Server) { breakListener(s, s.cfg.Addr) })
	waitFor(t, 5*time.Second, func() bool {
		c, err := net.Dial("tcp", private)
		if err == nil {
			_ = c.Close()
		}
		return err != nil
	}, "the metrics stay after the end of the public address")
}

// TestMetricsShutdownWaits: a scrape that is on its way when the server stops gets its answer, and until then
// its connection counts as one that the server works for.
func TestMetricsShutdownWaits(t *testing.T) {
	reading, finish := make(chan bool, 1), make(chan struct{})
	_, _, private, stop := metricsRun(t, func(s *Server) {
		s.storage = newStorageCache(storageCacheTTL, s.now, func(ctx context.Context) (int64, error) {
			conn, _ := ctx.Value(connKey{}).(*limitedConn)
			reading <- conn != nil && conn.since.Load() == 0
			<-finish
			return 4711, nil
		}, nil, nil)
	})
	got := make(chan string, 1)
	go func() {
		resp, err := http.Get("http://" + private + "/metrics")
		if err != nil {
			got <- err.Error()
			return
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		got <- fmt.Sprint(string(body), err)
	}()
	if busy := <-reading; !busy {
		t.Error("the connection of a running scrape counts as waiting: a new one can take its place")
	}
	ended := make(chan error, 1)
	go func() { ended <- stop() }()
	waitFor(t, 5*time.Second, func() bool {
		c, err := net.Dial("tcp", private)
		if err == nil {
			_ = c.Close()
		}
		return err != nil
	}, "the listener stays open")
	close(finish)
	if text := <-got; !strings.Contains(text, "\nkanished_storage_bytes 4711\n") {
		t.Errorf("the running scrape got %q", text)
	}
	if err := <-ended; err != nil {
		t.Errorf("Run = %v", err)
	}
}

// TestMetricsAddrInUse: the server does not start without the metrics that it should have, and says which
// setting is wrong. The public address is free again.
func TestMetricsAddrInUse(t *testing.T) {
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.cfg.Addr, s.cfg.MetricsAddr = "127.0.0.1:0", taken.Addr().String()
	var public net.Listener
	s.runListener = func(network, addr string) (net.Listener, error) {
		ln, err := net.Listen(network, addr)
		if public == nil {
			public = ln
		}
		return ln, err
	}
	if err := s.Run(t.Context()); err == nil || !strings.HasPrefix(err.Error(), "KANISHED_METRICS_ADDR: ") {
		t.Errorf("Run = %v, want an error that names KANISHED_METRICS_ADDR", err)
	}
	if err := public.Close(); !errors.Is(err, net.ErrClosed) {
		t.Errorf("the public listener is still open: %v", err)
	}
}

// TestMetricsOff: without the setting there is one listener.
func TestMetricsOff(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	ln, err := s.listenMetrics(func(string, string) (net.Listener, error) {
		t.Error("a listener was opened")
		return nil, errors.New("no")
	})
	if ln != nil || err != nil {
		t.Errorf("%v, %v", ln, err)
	}
}
