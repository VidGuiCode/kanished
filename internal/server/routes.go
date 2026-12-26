package server

import (
	"net/http"
	"slices"
	"strings"

	"github.com/VidGuiCode/kanished/internal/httpx"
)

// apiRoutes registers the routes of the API and knows the methods of each path. The mux cannot tell a wrong
// method from an unknown path, because "GET /" and "/" take every path.
type apiRoutes struct {
	mux     *http.ServeMux
	paths   *http.ServeMux      // the same paths for every method
	methods map[string][]string // by path pattern
}

func newAPIRoutes(mux *http.ServeMux) *apiRoutes {
	return &apiRoutes{mux: mux, paths: http.NewServeMux(), methods: map[string][]string{}}
}

// HandleFunc registers a handler for a pattern of a method and a path.
func (a *apiRoutes) HandleFunc(pattern string, h func(http.ResponseWriter, *http.Request)) {
	a.mux.HandleFunc(pattern, h)
	method, path, _ := strings.Cut(pattern, " ")
	if a.methods[path] == nil {
		a.paths.HandleFunc(path, h)
	}
	a.methods[path] = append(a.methods[path], method)
	if method == http.MethodGet && path != streamPath { // the mux gives HEAD to a GET route too
		a.methods[path] = append(a.methods[path], http.MethodHead)
	}
	slices.Sort(a.methods[path])
}

// allowed returns the methods of the request's path, nil when the API has no such path.
func (a *apiRoutes) allowed(r *http.Request) []string {
	_, path := a.paths.Handler(r)
	return a.methods[path]
}

// refuse answers a request that no route takes: 405 for a known path, else 404.
func (a *apiRoutes) refuse(w http.ResponseWriter, r *http.Request) {
	if methods := a.allowed(r); methods != nil {
		writeMethodNotAllowed(w, methods)
		return
	}
	httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
}

func writeMethodNotAllowed(w http.ResponseWriter, methods []string) {
	w.Header().Set("Allow", strings.Join(methods, ", "))
	httpx.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "This address does not take this kind of request.")
}

// refuseDotSegments answers 404 to a path with "." or ".." as a segment. No client of ours sends one, and
// the mux would redirect to the cleaned path.
func refuseDotSegments(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasDotSegment(r.URL.EscapedPath()) {
			httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func hasDotSegment(path string) bool {
	for segment := range strings.SplitSeq(path, "/") {
		if segment == "." || segment == ".." {
			return true
		}
	}
	return false
}

// compressedBody is what a client reads that sends a compressed body.
const compressedBody = "Compressed request bodies are not supported."

// isCompressed reports whether the client says that its body is compressed. The server never unpacks one: a
// few bytes can become any amount of memory. Every reader of a body asks this first.
func isCompressed(r *http.Request) bool {
	for _, v := range r.Header.Values("Content-Encoding") {
		for name := range strings.SplitSeq(v, ",") {
			if name = strings.TrimSpace(name); name != "" && !strings.EqualFold(name, "identity") {
				return true
			}
		}
	}
	return false
}
