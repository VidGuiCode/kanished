package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
)

// The server runs in a container with 128 MB (docker-compose.yml). How long a request holds memory
// is up to its client, so what requests hold is bounded (D-030). Two rules keep a slow or silent
// client from taking the server away from others: reading a room never waits for memory that
// another client holds, and an upload that arrives too slowly ends when its memory is needed.
const (
	// apiBodyMemory and snapshotBodyMemory bound the memory of unfinished and running uploads.
	// Snapshots are apart from the other requests: a late one costs nothing, a late change does.
	apiBodyMemory          = 8 << 20
	apiBodyMemoryPerClient = 2 << 20
	snapshotBodyMemory     = bodyCost * snapshotBodyLimit
	// smallBody is the part of every body that needs no share.
	smallBody = 8 << 10
	// bodyCost is the memory one body byte needs: the decoder's buffer, the decoded string and
	// the copy that SQLite makes.
	bodyCost = 3
	// memoryWait is how long a request waits for memory before it is refused. It is below the
	// 15 s after which the web app gives up on a request.
	memoryWait = 5 * time.Second
	// uploadGrace and uploadRate say when an upload is late: a full snapshot needs this rate to
	// arrive within the server's ReadTimeout.
	uploadGrace = time.Second
	uploadRate  = 256 << 10 // bytes per second
)

// uploads shares memory between the request bodies of one kind.
type uploads struct {
	budget *limits.Budget
	mu     sync.Mutex
	active map[*upload]struct{} // bodies that are still arriving
}

func newUploads(total, perClient int64) *uploads {
	return &uploads{budget: limits.NewBudget(total, perClient), active: map[*upload]struct{}{}}
}

// upload reads one request body and takes memory for it as its bytes arrive, so a client holds
// only what it really sent.
type upload struct {
	from  *uploads
	src   io.Reader
	ctx   context.Context
	conn  *limitedConn
	key   string
	wait  time.Duration
	stop  func()    // ends a Read that waits for the client
	began time.Time // when the body began to arrive; guarded by from.mu
	got   int64     // bytes that arrived; guarded by from.mu
	held  int64     // memory it holds; guarded by from.mu
	busy  bool      // refused for lack of memory; guarded by from.mu
}

// errBusy ends an upload for which there is no memory.
var errBusy = errors.New("no memory for the request body")

// Read implements io.Reader.
func (u *upload) Read(p []byte) (int, error) {
	n, err := u.src.Read(p)
	u.from.mu.Lock()
	u.got += int64(n)
	need := bodyCost*(u.got-smallBody) - u.held
	busy := u.busy
	u.from.mu.Unlock()
	if busy || need > 0 && !u.take(need) {
		return 0, errBusy
	}
	return n, err
}

// take reserves n more bytes. When they are not free it ends the uploads that are late and waits.
func (u *upload) take(n int64) bool {
	if u.from.budget.TryAcquire(u.key, n) {
		u.add(n)
		return true
	}
	start := time.Now()
	u.conn.stall(start)
	defer u.conn.busy()
	for time.Since(start) < u.wait && u.ctx.Err() == nil {
		turn := time.Now()
		u.from.endLate(turn)
		ctx, cancel := context.WithTimeout(u.ctx, min(50*time.Millisecond, u.wait))
		ok := u.from.budget.Acquire(ctx, u.key, n)
		cancel()
		// The client is not late for the time it waited here.
		u.from.mu.Lock()
		u.began = u.began.Add(time.Since(turn))
		u.from.mu.Unlock()
		if ok {
			u.add(n)
			return true
		}
	}
	u.from.mu.Lock()
	u.busy = true
	u.from.mu.Unlock()
	return false
}

func (u *upload) add(n int64) {
	u.from.mu.Lock()
	u.held += n
	u.from.mu.Unlock()
}

// endLate ends every upload that holds memory and arrives more slowly than uploadRate.
func (us *uploads) endLate(now time.Time) {
	us.mu.Lock()
	defer us.mu.Unlock()
	for u := range us.active {
		due := uploadGrace + time.Duration(u.got)*time.Second/uploadRate
		if u.held > 0 && !u.busy && now.Sub(u.began) > due {
			u.busy = true
			u.stop() // under the lock, so never after arrived
		}
	}
}

// arrived notes that the body is not read any more and reports whether it was refused.
func (u *upload) arrived() (refused bool) {
	u.from.mu.Lock()
	defer u.from.mu.Unlock()
	delete(u.from.active, u)
	return u.busy
}

// requestMemory is what the server remembers about one request's memory.
type requestMemory struct {
	s      *Server
	key    string
	upload *upload
}

// memoryKey is the context key of the request's requestMemory.
type memoryKey struct{}

// shareMemory gives back at the end of a request what its body took.
func (s *Server) shareMemory(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m := &requestMemory{s: s, key: s.clientKey(r)}
		defer m.release()
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), memoryKey{}, m)))
	})
}

func (m *requestMemory) release() {
	if m.upload != nil {
		m.upload.arrived() // it is already, unless the handler panicked
		m.upload.from.budget.Release(m.upload.key, m.upload.held)
	}
}

// limitBody returns the request's body cut off at limit bytes; reading it takes memory from the
// server's share for uploads. The caller calls arrived when it is done reading.
func limitBody(w http.ResponseWriter, r *http.Request, limit int64) *upload {
	u := &upload{
		src:   http.MaxBytesReader(w, r.Body, limit),
		ctx:   r.Context(),
		conn:  connOf(r),
		began: time.Now(),
		stop: func() {
			// Without support for deadlines (tests) the client ends the request.
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
		},
	}
	m, _ := r.Context().Value(memoryKey{}).(*requestMemory)
	if m == nil { // no middleware (a handler called directly)
		u.from = newUploads(bodyCost*limit, bodyCost*limit)
		return u
	}
	u.from, u.key, u.wait = m.s.apiBodies, m.key, m.s.memoryWait
	if limit > apiBodyLimit {
		u.from = m.s.snapshotBodies
	}
	m.upload = u
	u.from.mu.Lock()
	u.from.active[u] = struct{}{}
	u.from.mu.Unlock()
	return u
}

// writeBusy answers 429 when the memory for a request did not get free in time.
func writeBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "5")
	httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited", "The server is busy. Try again in 5 seconds.")
}
