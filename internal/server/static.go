package server

import (
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"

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
// the JSON 404. The web FS is injected (cmd passes web.Dist, tests pass an fstest.MapFS).
func (s *Server) registerStatic(mux *http.ServeMux) {
	mux.HandleFunc("GET /", s.serveWeb)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
	})
}

// serveWeb serves one GET request from the embedded web FS.
func (s *Server) serveWeb(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/")
	if p == "" || !strings.Contains(path.Base(p), ".") {
		// "/" and client-side routes (no file extension) get the app shell.
		s.serveFile(w, "dist/index.html", "text/html; charset=utf-8", "no-cache")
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
	// could otherwise run a stale bundle for up to an hour while index.html is no-cache.
	s.serveFile(w, "dist/"+p, ct, "no-cache")
}

// serveFile writes one file from the web FS. A missing index.html means the web app was not built
// into this binary → 503 web_not_built; any other missing file is a plain 404.
func (s *Server) serveFile(w http.ResponseWriter, name, contentType, cacheControl string) {
	f, err := s.webFS.Open(name)
	if err != nil {
		if name == "dist/index.html" {
			httpx.WriteError(w, http.StatusServiceUnavailable, "web_not_built", "web app is not built into this binary")
			return
		}
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", cacheControl)
	w.WriteHeader(http.StatusOK)
	// A short copy means the client went away mid-response; the header is already sent.
	_, _ = io.Copy(w, f)
}
