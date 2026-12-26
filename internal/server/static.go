package server

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"io/fs"
	"net/http"
	"path"
	"strconv"
	"strings"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
)

// contentTypes maps file extensions to Content-Type values for the static assets.
var contentTypes = map[string]string{
	".html":  "text/html; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".json":  "application/json",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".ico":   "image/x-icon",
	".woff2": "font/woff2",
}

// registerStatic wires the embedded web app into the mux: GET / and asset paths serve files from
// the web FS, extension-less paths serve index.html (client-side routing later), anything else is
// the JSON 404, or 405 for the wrong method (routes.go). The web FS is injected (cmd passes web.Dist, tests pass an fstest.MapFS). mcp answers
// /mcp for the methods that have no route of their own. The addresses of handleOAuth are taken out here
// by the same path that the rate limit looks at; as routes for every method they would conflict with
// "GET /".
func (s *Server) registerStatic(mux *http.ServeMux, mcp http.HandlerFunc) {
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if isOAuthPath(r.URL.Path) {
			s.handleOAuth(w, r)
			return
		}
		s.serveWeb(w, r)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == mcpPath:
			mcp(w, r)
		case isOAuthPath(r.URL.Path):
			s.handleOAuth(w, r)
		case r.URL.Path == "/" || s.assets["dist"+r.URL.Path] != nil:
			writeMethodNotAllowed(w, []string{http.MethodGet, http.MethodHead})
		default:
			s.api.refuse(w, r)
		}
	})
}

// serveWeb serves one GET request from the embedded web FS.
func (s *Server) serveWeb(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/")
	if hasDotSegment(p) { // written as %2e%2e
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if p == "" || !strings.Contains(path.Base(p), ".") {
		// "/" and client-side routes (no file extension) get the app shell.
		s.serveFile(w, r, "dist/index.html", "text/html; charset=utf-8", "no-cache")
		return
	}
	if !fs.ValidPath(p) {
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	ext := path.Ext(p)
	ct, ok := contentTypes[ext]
	if !ok {
		ct = "application/octet-stream"
	}
	// Asset names are not content-hashed, so they must not be cached: after a redeploy a browser
	// could otherwise run a stale bundle for up to an hour while index.html is no-cache. The browser
	// asks every time and gets 304 while the file is the same.
	s.serveFile(w, r, "dist/"+p, ct, "no-cache")
}

// asset is one file of the web app, prepared when the server starts.
type asset struct {
	data, gzipped []byte // gzipped is nil when it saves nothing
	tag           string // hash of data; the ETag of the gzipped form ends in "-gz"
}

// loadAssets reads the web app's files, hashes them for the ETag and compresses them once. A file
// that cannot be read is left out and answers 404.
func loadAssets(webFS fs.FS) map[string]*asset {
	out := map[string]*asset{}
	// The callback never returns an error, so WalkDir does not either.
	_ = fs.WalkDir(webFS, "dist", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		data, err := fs.ReadFile(webFS, name)
		if err != nil {
			return nil
		}
		sum := sha256.Sum256(data)
		out[name] = &asset{data: data, gzipped: compress(data), tag: crypto.B64U(sum[:16])}
		return nil
	})
	return out
}

// compress returns data as gzip, or nil when that is not at least a tenth smaller.
func compress(data []byte) []byte {
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil
	}
	if _, err := zw.Write(data); err != nil {
		return nil
	}
	if err := zw.Close(); err != nil || buf.Len() > len(data)*9/10 {
		return nil
	}
	return bytes.Clone(buf.Bytes())
}

// acceptsGzip reports whether the request names gzip in Accept-Encoding without refusing it (q=0).
func acceptsGzip(r *http.Request) bool {
	for _, v := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		name, params, _ := strings.Cut(v, ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		q, found := strings.CutPrefix(strings.ReplaceAll(strings.ToLower(params), " ", ""), "q=")
		if !found {
			return true
		}
		f, err := strconv.ParseFloat(q, 64)
		return err == nil && f > 0
	}
	return false
}

// hasTag reports whether If-None-Match names the file's hash, in either form. A proxy that
// compresses by itself makes the tag weak (W/), which is still the same file.
func hasTag(r *http.Request, tag string) bool {
	for _, v := range strings.Split(strings.Join(r.Header.Values("If-None-Match"), ","), ",") {
		v = strings.Trim(strings.TrimPrefix(strings.TrimSpace(v), "W/"), `"`)
		if v == "*" || strings.TrimSuffix(v, "-gz") == tag {
			return true
		}
	}
	return false
}

// serveFile answers with one file of the web app: 304 when the browser has it already, else the
// file, compressed when the browser accepts that. A missing index.html means the web app was not
// built into this binary → 503 web_not_built; any other missing file is a plain 404.
func (s *Server) serveFile(w http.ResponseWriter, r *http.Request, name, contentType, cacheControl string) {
	a, ok := s.assets[name]
	if !ok {
		if name == "dist/index.html" {
			httpx.WriteError(w, http.StatusServiceUnavailable, "web_not_built", "web app is not built into this binary")
			return
		}
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	h := w.Header()
	h.Set("Cache-Control", cacheControl)
	body, tag := a.data, a.tag
	if a.gzipped != nil {
		h.Set("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			body, tag = a.gzipped, a.tag+"-gz"
		}
	}
	h.Set("ETag", `"`+tag+`"`)
	if hasTag(r, a.tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	if tag != a.tag {
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Type", contentType)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	// A short write means the client went away mid-response; the header is already sent.
	_, _ = w.Write(body)
}
