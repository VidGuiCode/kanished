package server

import (
	"context"
	"net/http"
	"time"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
)

// The server runs in a container with 128 MB (docker-compose.yml). A request may hold a large
// body or page for as long as its client is slow, so the bytes that requests hold at the same
// moment are bounded together and per client address (D-030).
const (
	memoryBudget    = 32 << 20
	memoryPerClient = 24 << 20
	// memoryWait is how long a request waits for its share before it is refused. It is below the
	// 15 s after which the web app gives up on a request.
	memoryWait = 5 * time.Second
	// smallBody is the largest request body that needs no share.
	smallBody = 8 << 10
	// bodyCost is the memory one body byte needs: the decoder's buffer, the decoded string and
	// the copy that SQLite makes.
	bodyCost = 3
	// readCost is the same for a stored blob while it is read: SQLite's copy and the string.
	readCost = 2
)

// memoryShare is what one request holds of the memory budget. Only the request's own goroutine
// uses it. A request asks for a share while it holds none, so two requests never wait for each
// other.
type memoryShare struct {
	budget *limits.Budget
	key    string
	wait   time.Duration
	held   int64
}

// shareKey is the context key of the request's memoryShare.
type shareKey struct{}

// shareMemory gives every request a memoryShare and returns what is left of it at the end.
func (s *Server) shareMemory(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m := &memoryShare{budget: s.memory, key: s.clientKey(r), wait: s.memoryWait}
		defer m.shrink(0)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), shareKey{}, m)))
	})
}

// shareOf returns the request's memoryShare.
func shareOf(r *http.Request) *memoryShare {
	m, _ := r.Context().Value(shareKey{}).(*memoryShare)
	return m
}

// take reserves n bytes, at most what one client may hold, and waits a moment for them. It
// returns false when they did not get free in time.
func (m *memoryShare) take(ctx context.Context, n int64) bool {
	if m == nil {
		return true // no middleware (a handler called directly)
	}
	ctx, cancel := context.WithTimeout(ctx, m.wait)
	defer cancel()
	if !m.budget.Acquire(ctx, m.key, n) {
		return false
	}
	m.held += n
	return true
}

// shrink gives back everything above n bytes, once the real size is known or the data was sent.
func (m *memoryShare) shrink(n int64) {
	if m == nil || n >= m.held {
		return
	}
	m.budget.Release(m.key, m.held-n)
	m.held = n
}

// writeBusy answers 429 when the memory for a request did not get free in time.
func writeBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "5")
	httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited", "The server is busy. Try again in 5 seconds.")
}
