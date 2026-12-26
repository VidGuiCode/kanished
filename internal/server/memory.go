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
	// Snapshots and batches of events are apart from the other requests: a late one costs nothing, a
	// late change of a person does.
	apiBodyMemory          = 8 << 20
	apiBodyMemoryPerClient = 2 << 20
	snapshotBodyMemory     = bodyCost * snapshotBodyLimit
	// mcpBodyMemory bounds the bodies of /mcp. They are apart from both: a call holds its body while it
	// waits for a board, and people's changes must not wait for that (P3-REVIEW).
	mcpBodyMemory          = 4 << 20
	mcpBodyMemoryPerClient = 2 << 20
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

// uploads shares memory between the request bodies of one kind. Every body holds the part that
// arrived and asks for more, so bodies that arrive together could wait for each other until all are
// refused. makeRoom decides which one ends instead, and never ends the last one.
type uploads struct {
	budget  *limits.Budget
	mu      sync.Mutex
	active  map[*upload]struct{} // bodies that hold memory, or will
	started int64                // number of uploads so far
	changed chan struct{}        // closed and replaced when memory gets free or an upload ends; nil without waiters
}

func newUploads(total, perClient int64) *uploads {
	return &uploads{budget: limits.NewBudget(total, perClient), active: map[*upload]struct{}{}}
}

// upload reads one request body and takes memory for it as its bytes arrive, so a client holds
// only what it really sent.
type upload struct {
	from *uploads
	src  io.Reader
	ctx  context.Context
	conn *limitedConn
	key  string
	size int64 // bytes the client announced, or the most it may send
	wait time.Duration
	stop func() // ends a Read that waits for the client

	// Guarded by from.mu:
	order int64     // its place among all uploads; a lower one is older
	began time.Time // when the body began to arrive, without the time it waited for memory
	got   int64     // bytes that arrived
	held  int64     // memory it holds
	since time.Time // since when it waits for memory; zero: it does not
	busy  bool      // refused for lack of memory
	done  bool      // the body is not read any more

	pace float64       // seconds per byte lately: over about as many bytes as are still to come
	last time.Duration // when the last ones arrived, as sending returns it
}

// errBusy ends an upload for which there is no memory.
var errBusy = errors.New("no memory for the request body")

// Read implements io.Reader.
func (u *upload) Read(p []byte) (int, error) {
	n, err := u.src.Read(p)
	u.from.mu.Lock()
	u.arrive(int64(n), time.Now())
	need := bodyCost*(u.got-smallBody) - u.held
	busy := u.busy
	u.from.mu.Unlock()
	if busy || need > 0 && !u.take(need) {
		return 0, errBusy
	}
	return n, err
}

// take reserves n more bytes and waits for them when they are not free.
func (u *upload) take(n int64) bool {
	ok, again := u.from.reserve(u, n)
	if again == nil {
		return ok
	}
	u.conn.stall(time.Now())
	defer u.conn.busy()
	tick := time.NewTicker(min(50*time.Millisecond, u.wait)) // an upload may be late meanwhile
	defer tick.Stop()
	for again != nil {
		select {
		case <-again:
		case <-tick.C:
		case <-u.ctx.Done():
		}
		ok, again = u.from.reserve(u, n)
	}
	return ok
}

// start adds an upload.
func (us *uploads) start(u *upload) {
	us.mu.Lock()
	defer us.mu.Unlock()
	us.started++
	u.order = us.started
	us.active[u] = struct{}{}
}

// reserve takes n more bytes for u. When they are not free, it makes room for them and returns a
// channel: u asks again when that is closed, or after a moment. Without a channel the answer is final.
func (us *uploads) reserve(u *upload, n int64) (ok bool, again <-chan struct{}) {
	us.mu.Lock()
	defer us.mu.Unlock()
	now := time.Now()
	if u.since.IsZero() {
		u.since = now
	}
	if !u.busy {
		if ok = us.budget.TryAcquire(u.key, n); ok {
			u.held += n
		} else if u.ctx.Err() != nil || now.Sub(u.since) >= u.wait {
			us.refuse(u)
		} else {
			us.makeRoom(u, n, now)
		}
	}
	if ok || u.busy {
		// The client is not late for the time it waited here.
		u.began = u.began.Add(now.Sub(u.since))
		u.since = time.Time{}
		return ok, nil
	}
	if us.changed == nil {
		us.changed = make(chan struct{})
	}
	return false, us.changed
}

// makeRoom ends as many uploads as it takes for u to get n more bytes, and none when what is
// already on its way back is enough. The caller holds us.mu.
func (us *uploads) makeRoom(u *upload, n int64, now time.Time) {
	missing, own := us.budget.Missing(u.key, n)
	for v := range us.active {
		if (v.busy || v.done) && (!own || v.key == u.key) {
			missing -= v.held
		}
	}
	for missing > 0 && !u.busy {
		v := us.giveWay(u, own, now)
		if v == nil {
			return
		}
		us.refuse(v)
		v.stop() // under the lock, so never after arrived
		missing -= v.held
	}
}

// giveWay returns the upload that has to end so that u gets memory, or nil when u has to wait. With
// own u's client has used up its own share, and only its own uploads count: ending one of
// another client would not help u.
//
// Late uploads go first, which can be u itself: of these the one that would still need the longest
// (left), so one that sent almost all and stalls goes too. Not the one that is furthest behind: of
// equally slow uploads that is the oldest, so each new one would end the one that is almost done. When
// all are in time, they may only wait for each other: then the newest that waits goes, if it is newer
// than u. While another one still arrives and may be done soon, that happens after half of u's wait
// only.
func (us *uploads) giveWay(u *upload, own bool, now time.Time) *upload {
	var slowest, newest *upload
	var longest float64
	arriving := false
	for v := range us.active {
		if v.held == 0 || v.busy || v.done || own && v.key != u.key {
			continue
		}
		if v.late(now) {
			if left := v.left(now); slowest == nil || left > longest {
				slowest, longest = v, left
			}
		}
		if v.since.IsZero() {
			arriving = true
		} else if v.order > u.order && (newest == nil || v.order > newest.order) {
			newest = v
		}
	}
	if slowest != nil {
		return slowest
	}
	if arriving && now.Sub(u.since) < u.wait/2 {
		return nil
	}
	return newest
}

// sending returns how long the client has been sending the body, without its waits for memory. The
// caller holds from.mu.
func (u *upload) sending(now time.Time) time.Duration {
	if !u.since.IsZero() {
		now = u.since
	}
	return now.Sub(u.began)
}

// late reports whether the upload is behind uploadRate. The caller holds from.mu.
func (u *upload) late(now time.Time) bool {
	return u.sending(now) > uploadGrace+time.Duration(u.got)*time.Second/uploadRate
}

// arrive counts n more bytes of the body. The caller holds from.mu.
func (u *upload) arrive(n int64, now time.Time) {
	if n == 0 {
		return
	}
	u.got += n
	sending := u.sending(now)
	part := min(1, float64(n)/float64(min(u.got, u.rest()))) // of the bytes that pace is about
	u.pace += part * ((sending-u.last).Seconds()/float64(n) - u.pace)
	u.last = sending
}

// rest returns the bytes that are still to come, but at least an eighth of the body: otherwise a client
// that sends all but a few bytes at once and then drips those ever more slowly would always seem almost
// done. The caller holds from.mu.
func (u *upload) rest() int64 {
	return max(u.size-u.got, u.size/8)
}

// left returns the seconds the rest of the body will take: as long as the last part of that length
// took, plus the silence since then. So a pause counts for its length and not for many times that. The
// caller holds from.mu.
func (u *upload) left(now time.Time) float64 {
	return float64(u.rest())*u.pace + (u.sending(now) - u.last).Seconds()
}

// refuse marks an upload as ended for lack of memory. The caller holds us.mu.
func (us *uploads) refuse(u *upload) {
	u.busy = true
	us.wake()
}

// wake lets the waiting uploads look again. The caller holds us.mu.
func (us *uploads) wake() {
	if us.changed != nil {
		close(us.changed)
		us.changed = nil
	}
}

// arrived notes that the body is not read any more and reports whether it was refused.
func (u *upload) arrived() (refused bool) {
	u.from.mu.Lock()
	defer u.from.mu.Unlock()
	u.done = true
	return u.busy
}

// release gives back the memory of an upload.
func (us *uploads) release(u *upload) {
	us.mu.Lock()
	defer us.mu.Unlock()
	u.done = true // it is already, unless the handler panicked
	delete(us.active, u)
	us.budget.Release(u.key, u.held)
	us.wake()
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
		m.upload.from.release(m.upload)
		m.upload = nil
	}
}

// giveBackBody gives back the memory of the request's body before the end of the request, when nothing
// uses the body any more.
func giveBackBody(r *http.Request) {
	if m, _ := r.Context().Value(memoryKey{}).(*requestMemory); m != nil {
		m.release()
	}
}

// limitBody returns the request's body cut off at limit bytes; reading it takes memory from the
// server's share for uploads. The caller calls arrived when it is done reading.
func limitBody(w http.ResponseWriter, r *http.Request, limit int64) *upload {
	u := &upload{
		src:   http.MaxBytesReader(w, r.Body, limit),
		ctx:   r.Context(),
		conn:  connOf(r),
		size:  limit,
		began: time.Now(),
		stop: func() {
			// Without support for deadlines (tests) the client ends the request.
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
		},
	}
	if r.ContentLength >= 0 {
		u.size = r.ContentLength
	}
	m, _ := r.Context().Value(memoryKey{}).(*requestMemory)
	if m == nil { // no middleware (a handler called directly)
		u.from = newUploads(bodyCost*limit, bodyCost*limit)
		return u
	}
	u.from, u.key, u.wait = m.s.apiBodies, m.key, m.s.memoryWait
	switch {
	case r.URL.Path == mcpPath:
		u.from = m.s.mcpBodies
	case limit > myBoardsBodyLimit: // a person's list is a change like any other: it does not wait behind a snapshot or a batch
		u.from = m.s.snapshotBodies
	}
	m.upload = u
	u.from.start(u)
	return u
}

// writeBusy answers 429 when the memory for a request did not get free in time.
func writeBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "5")
	httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited", "The server is busy. Try again in 5 seconds.")
}
