package server

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/store"
)

// testWebFS is a small built web app for tests.
func testWebFS() fstest.MapFS {
	return fstest.MapFS{
		"dist/index.html":  &fstest.MapFile{Data: []byte("<!doctype html><title>Kanished</title>")},
		"dist/app.js":      &fstest.MapFile{Data: []byte("console.log('kanished')")},
		"dist/app.css":     &fstest.MapFile{Data: []byte("body{}")},
		"dist/favicon.svg": &fstest.MapFile{Data: []byte("<svg xmlns='http://www.w3.org/2000/svg'/>")},
	}
}

// testServer builds a Server with a temp data dir, a logger that discards output and the test web FS.
func testServer(t *testing.T, dataDir string) *Server {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = dataDir
	log := slog.New(slog.DiscardHandler)
	st, err := store.Open(dataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return New(cfg, log, testWebFS(), st)
}

func TestHealthzOK(t *testing.T) {
	s := testServer(t, t.TempDir())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", res.StatusCode, rec.Body.String())
	}
	if rec.Body.String() != "{\"status\":\"ok\"}\n" {
		t.Errorf("body = %q, want %q", rec.Body.String(), "{\"status\":\"ok\"}\n")
	}
}

func TestHealthzStorageUnavailable(t *testing.T) {
	// A data dir that cannot exist: its parent is a regular file, so creating the probe file
	// fails on every platform.
	parent := filepath.Join(t.TempDir(), "afile")
	if err := os.WriteFile(parent, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// The store opens on a writable dir; cfg.DataDir points at the broken path that healthz probes.
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = filepath.Join(parent, "data")
	log := slog.New(slog.DiscardHandler)
	st, err := store.Open(t.TempDir(), log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, log, testWebFS(), st)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body %s", res.StatusCode, rec.Body.String())
	}
	want := `{"error":{"code":"storage_unavailable","message":"data directory is not writable"}}` + "\n"
	if rec.Body.String() != want {
		t.Errorf("body = %q, want %q", rec.Body.String(), want)
	}
}

func TestHealthzReadOnlyDir(t *testing.T) {
	dir := t.TempDir()
	// The store creates its folders when it opens, so the directory turns read-only afterwards.
	s := testServer(t, dir)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Skipf("cannot chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
	if rec.Result().StatusCode == http.StatusOK {
		t.Skip("cannot make the directory non-writable on this platform (running as admin?)")
	}
	if rec.Result().StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Result().StatusCode)
	}
}

// TestHealthzLooksOnceASecond: however many requests come, the data directory is looked at once a second.
// The ones in between get the last result.
func TestHealthzLooksOnceASecond(t *testing.T) {
	var log syncBuffer
	s, clock := newRecordServer(t, &log, nil)
	dir := filepath.Join(t.TempDir(), "data")
	s.cfg.DataDir = dir
	ask := func(what string, status, looks int) {
		t.Helper()
		var all sync.WaitGroup
		for range 20 {
			all.Go(func() {
				if rec := doReq(t, s, "GET", "/healthz", nil, ""); rec.Code != status {
					t.Errorf("%s: %d, want %d", what, rec.Code, status)
				}
			})
		}
		all.Wait()
		// A look that fails is in the log.
		if n := strings.Count(log.String(), "data directory not writable"); n != looks {
			t.Errorf("%s: %d looks failed, want %d", what, n, looks)
		}
	}
	ask("no directory", 503, 1)
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	clock.add(healthEvery - time.Millisecond)
	ask("within the same second", 503, 1)
	clock.add(time.Millisecond)
	ask("a second later", 200, 1)
	if left, err := os.ReadDir(dir); err != nil || len(left) != 0 {
		t.Errorf("left in the directory: %v, %v", left, err)
	}
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	ask("the last look was good", 200, 1)
	clock.add(-time.Hour) // the clock was set right
	ask("an earlier time", 503, 2)
}

func TestUnknownAssetPath404(t *testing.T) {
	// Extension-less paths serve the app shell (client routing, P0-02); a missing asset or another
	// method for a path of the web app gets the JSON 404.
	s := testServer(t, t.TempDir())
	for _, tc := range []struct {
		method, path string
	}{
		{"GET", "/missing.js"},
		{"POST", "/a/b/c"},
		{"GET", "/a/b/c.txt"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			s.Handler().ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			res := rec.Result()
			defer res.Body.Close()
			if res.StatusCode != http.StatusNotFound {
				t.Fatalf("status = %d, want 404", res.StatusCode)
			}
			if ct := res.Header.Get("Content-Type"); ct != "application/json" {
				t.Errorf("Content-Type = %q, want application/json", ct)
			}
			want := `{"error":{"code":"not_found","message":"not found"}}` + "\n"
			if rec.Body.String() != want {
				t.Errorf("body = %q, want %q", rec.Body.String(), want)
			}
		})
	}
}

func TestPanicBecomes500AndServerKeepsServing(t *testing.T) {
	s := testServer(t, t.TempDir())
	boom := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { panic("boom") })
	h := s.requestLog(s.recover(boom))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/panic", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", res.StatusCode)
	}
	want := `{"error":{"code":"internal","message":"internal server error"}}` + "\n"
	if rec.Body.String() != want {
		t.Errorf("body = %q, want %q", rec.Body.String(), want)
	}

	// The real handler still serves after the panic.
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, httptest.NewRequest("GET", "/healthz", nil))
	if rec2.Result().StatusCode != http.StatusOK {
		t.Errorf("after panic: /healthz status = %d, want 200", rec2.Result().StatusCode)
	}
}

func TestPanicValueNeverLogged(t *testing.T) {
	var buf bytes.Buffer
	log := logging.New(&buf, "error")
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	st, err := store.Open(cfg.DataDir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, log, testWebFS(), st)

	boom := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("secret panic text kan_web_zzz999 and a card title")
	})
	rec := httptest.NewRecorder()
	s.requestLog(s.recover(boom)).ServeHTTP(rec, httptest.NewRequest("GET", "/panic", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	out := buf.String()
	for _, leak := range []string{"secret panic text", "kan_web_zzz999", "card title"} {
		if strings.Contains(out, leak) {
			t.Errorf("panic log line contains %q: %s", leak, out)
		}
	}
	if !strings.Contains(out, "panic recovered") || !strings.Contains(out, `"type":"string"`) {
		t.Errorf("panic log line missing fixed text/type: %s", out)
	}
}

func TestPanicAfterStatusKeepsResponse(t *testing.T) {
	s := testServer(t, t.TempDir())
	h := s.requestLog(s.recover(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial"))
		panic("boom")
	})))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/x", nil))
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200 (already sent)", rec.Code)
	}
	if rec.Body.String() != "partial" {
		t.Errorf("body = %q, want %q (no error appended after a sent status)", rec.Body.String(), "partial")
	}
}

func TestStatusWriterUnwrapAndFlush(t *testing.T) {
	rec := httptest.NewRecorder()
	w := &statusWriter{ResponseWriter: rec}
	if w.Unwrap() != http.ResponseWriter(rec) {
		t.Errorf("Unwrap() did not return the wrapped writer")
	}
	rc := http.NewResponseController(w)
	if err := rc.Flush(); err != nil {
		t.Fatalf("ResponseController.Flush through statusWriter: %v", err)
	}
	if !rec.Flushed {
		t.Errorf("inner writer was not flushed")
	}
	if w.status != http.StatusOK {
		t.Errorf("status after Flush = %d, want 200", w.status)
	}
}

func TestRequestLogOmitsQueryString(t *testing.T) {
	var buf strings.Builder
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, log, testWebFS(), st)

	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/healthz?token=kan_web_secret123", nil))
	out := buf.String()
	if strings.Contains(out, "kan_web_secret123") || strings.Contains(out, "token=") {
		t.Errorf("request log contains the query string: %s", out)
	}
	if !strings.Contains(out, `"path":"/healthz"`) {
		t.Errorf("request log missing path: %s", out)
	}
}

// TestRequestLogPath asks for a room link whose "#" was escaped on the way, and for a long path of
// control bytes, and sends a long word as the method: neither the secrets nor more than a short line
// reaches the log, also after a panic.
func TestRequestLogPath(t *testing.T) {
	const key, secret = "JGvIb4N0YQX6W_9bklgSBxEUSFvrfoF6HSqXOGkvPSY", "MSxlppeGbLdOm9atvzjX0WQtqrezI-rkRbNdQBqwpio"
	var buf bytes.Buffer
	s := newTestServerWithLog(t, &buf)
	boom := s.requestLog(s.recover(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("x") })))
	for _, h := range []http.Handler{s.Handler(), boom} {
		for _, p := range []string{
			"/r/oLSpip8r6fTKfm0qWD_4LQ%23k=" + key + "&t=" + secret,
			"/" + strings.Repeat("%01", 5000),
		} {
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", p, nil))
		}
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(strings.Repeat("A", 15000), "/", nil))
	}
	if out := buf.String(); strings.Contains(out, key) || strings.Contains(out, secret) || !strings.Contains(out, "/r/oLSpip8r6fTKfm0qWD_4LQ#[redacted]") {
		t.Errorf("request log: %s", out)
	}
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 9 { // six requests and three panics
		t.Errorf("%d log lines, want 9", len(lines))
	}
	for _, line := range lines {
		if len(line) > 1024 {
			t.Errorf("a log line has %d bytes, want at most 1 KB", len(line))
		}
	}
}

func TestRunShutdown(t *testing.T) {
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	cfg.Addr = "127.0.0.1:0"
	st, err := store.Open(t.TempDir(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, slog.New(slog.DiscardHandler), testWebFS(), st)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()

	// Give the listener a moment, then shut down.
	time.Sleep(100 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run returned error on clean shutdown: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after context cancel")
	}
}
