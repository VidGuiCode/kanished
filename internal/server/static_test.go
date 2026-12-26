package server

import (
	"compress/gzip"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/store"
)

// wantHeaders are the security headers every response must carry.
var wantHeaders = map[string]string{
	"Content-Security-Policy":      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"X-Content-Type-Options":       "nosniff",
	"Referrer-Policy":              "no-referrer",
	"X-Frame-Options":              "DENY",
	"Permissions-Policy":           "camera=(), microphone=(), geolocation=()",
	"Cross-Origin-Opener-Policy":   "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
}

func checkHeaders(t *testing.T, res *http.Response) {
	t.Helper()
	for k, v := range wantHeaders {
		if got := res.Header.Get(k); got != v {
			t.Errorf("header %s = %q, want %q", k, got, v)
		}
	}
}

func TestServesIndexAtRoot(t *testing.T) {
	s := testServer(t, t.TempDir())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("Content-Type = %q, want text/html", ct)
	}
	if cc := res.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	if rec.Body.String() != "<!doctype html><title>Kanished</title>" {
		t.Errorf("body = %q", rec.Body.String())
	}
	checkHeaders(t, res)
}

func TestServesAsset(t *testing.T) {
	s := testServer(t, t.TempDir())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/app.js", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "text/javascript; charset=utf-8" {
		t.Errorf("Content-Type = %q, want text/javascript", ct)
	}
	if cc := res.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache (asset names are not content-hashed)", cc)
	}
	checkHeaders(t, res)
}

func TestServesSvgFavicon(t *testing.T) {
	s := testServer(t, t.TempDir())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/favicon.svg", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "image/svg+xml" {
		t.Errorf("Content-Type = %q, want image/svg+xml", ct)
	}
	if cc := res.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	checkHeaders(t, res)
}

func TestExtensionlessRouteServesIndex(t *testing.T) {
	s := testServer(t, t.TempDir())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/some/route", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("Content-Type = %q, want text/html", ct)
	}
}

func TestMissingBuildIs503(t *testing.T) {
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	st, err := store.Open(cfg.DataDir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, slog.New(slog.DiscardHandler), fstest.MapFS{}, st)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", res.StatusCode)
	}
	want := `{"error":{"code":"web_not_built","message":"web app is not built into this binary"}}` + "\n"
	if rec.Body.String() != want {
		t.Errorf("body = %q, want %q", rec.Body.String(), want)
	}
	checkHeaders(t, res)
}

func TestHeadersOnHealthzAnd404(t *testing.T) {
	s := testServer(t, t.TempDir())
	for _, path := range []string{"/healthz", "/nope"} {
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		res := rec.Result()
		checkHeaders(t, res)
		_ = res.Body.Close()
	}
}

func TestPathTraversalRejected(t *testing.T) {
	s := testServer(t, t.TempDir())
	// ServeMux cleans "..", so this arrives as /etc/passwd-shaped path; fs.ValidPath guards the rest.
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/%2e%2e/go.mod", nil))
	res := rec.Result()
	defer res.Body.Close()
	if res.StatusCode == http.StatusOK {
		t.Errorf("status = 200 for a traversal path, want 404/503")
	}
}

// TestStaticRevalidate asks for a file again with the ETag of the first answer: 304 without a body
// while the file is the same, in the plain and the compressed form.
func TestStaticRevalidate(t *testing.T) {
	big := []byte(strings.Repeat("console.log('kanished');\n", 500))
	webFS := testWebFS()
	webFS["dist/app.js"] = &fstest.MapFile{Data: big}
	st, err := store.Open(t.TempDir(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(config.Default(), slog.New(slog.DiscardHandler), webFS, st)
	get := func(headers ...string) *httptest.ResponseRecorder {
		return reqFrom(s, "GET", "/app.js", "198.51.100.9:4000", "", headers...)
	}

	plain := get()
	if plain.Body.String() != string(big) || plain.Header().Get("Content-Encoding") != "" || plain.Header().Get("Content-Length") != strconv.Itoa(len(big)) {
		t.Fatalf("plain: %d bytes, headers %v", plain.Body.Len(), plain.Header())
	}
	zipped := get("Accept-Encoding: br, gzip")
	if zipped.Header().Get("Content-Encoding") != "gzip" || zipped.Header().Get("Vary") != "Accept-Encoding" ||
		zipped.Header().Get("Content-Length") != strconv.Itoa(zipped.Body.Len()) || zipped.Body.Len() > len(big)/2 {
		t.Fatalf("compressed: %d bytes, headers %v", zipped.Body.Len(), zipped.Header())
	}
	zr, err := gzip.NewReader(zipped.Body)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := io.ReadAll(zr); err != nil || string(got) != string(big) {
		t.Fatalf("the compressed file has %d bytes after unpacking, %v", len(got), err)
	}
	if rec := get("Accept-Encoding: gzip;q=0, br"); rec.Header().Get("Content-Encoding") != "" {
		t.Error("compressed although the client refused gzip")
	}

	tag, zipTag := plain.Header().Get("ETag"), zipped.Header().Get("ETag")
	if tag == "" || tag == zipTag {
		t.Fatalf("ETags %q and %q, want two different ones", tag, zipTag)
	}
	for _, header := range []string{tag, zipTag, "W/" + zipTag, `"other", ` + tag, "*"} {
		rec := get("Accept-Encoding: gzip", "If-None-Match: "+header)
		if rec.Code != http.StatusNotModified || rec.Body.Len() != 0 || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Errorf("If-None-Match %s: %d with %d bytes, want 304", header, rec.Code, rec.Body.Len())
		}
	}
	if rec := get(`If-None-Match: "other"`); rec.Code != http.StatusOK {
		t.Errorf("another ETag: %d, want 200", rec.Code)
	}
}
