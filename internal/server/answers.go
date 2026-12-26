package server

import (
	"bytes"
	"context"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/limits"
)

// An answer of /mcp is the text of a board: some hundred KB, all in memory, and its client decides how
// long it takes to send. So answers share an amount of their own (D-030). An AI connection gets a part of
// it, and an answer that is sent too slowly ends when its memory is needed.
const (
	answerMemory              = 4 << 20
	answerMemoryPerConnection = 2 << 20 // more than the largest answer has, whatever its text is
	// smallAnswer is the size up to which an answer needs no share, like a chunk of a page of events.
	smallAnswer = 64 << 10
	// answerGrace is how long an answer may take before it can lose its memory to another one.
	answerGrace = time.Second
)

// answers shares memory between the answers of /mcp while they are sent.
type answers struct {
	budget *limits.Budget
	mu     sync.Mutex
	open   map[*sending]struct{}
}

// sending is an answer that holds memory.
type sending struct {
	connectionID string
	conn         *limitedConn
	began        time.Time
	ended        bool // its connection was closed; its memory comes back in a moment
}

func newAnswers(total, perConnection int64) *answers {
	return &answers{budget: limits.NewBudget(total, perConnection), open: map[*sending]struct{}{}}
}

// take reserves the memory for an answer of size bytes that goes to conn, and waits for it until ctx
// ends. The caller calls release when the answer is sent.
func (a *answers) take(ctx context.Context, connectionID string, size int64, conn *limitedConn) (release func(), ok bool) {
	if size <= smallAnswer {
		return func() {}, true
	}
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for !a.budget.TryAcquire(connectionID, size) {
		a.endSlowest(connectionID, size, time.Now())
		select {
		case <-ctx.Done():
			return nil, false
		case <-tick.C:
		}
	}
	x := &sending{connectionID: connectionID, conn: conn, began: time.Now()}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.open[x] = struct{}{}
	return sync.OnceFunc(func() {
		a.mu.Lock()
		delete(a.open, x)
		a.mu.Unlock()
		a.budget.Release(connectionID, size)
	}), true
}

// endSlowest closes the connection of the answer that takes longest, when size bytes are not free for
// an AI connection. When that one has used up its own part, only its own answers count.
func (a *answers) endSlowest(connectionID string, size int64, now time.Time) {
	missing, own := a.budget.Missing(connectionID, size)
	if missing <= 0 {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	var slowest *sending
	for x := range a.open {
		if x.ended || x.conn == nil || own && x.connectionID != connectionID || now.Sub(x.began) < answerGrace {
			continue
		}
		if slowest == nil || x.began.Before(slowest.began) {
			slowest = x
		}
	}
	if slowest != nil {
		slowest.ended = true
		slowest.conn.giveUp()
	}
}

// answer holds what the MCP library writes, so that nothing of a call waits for the client.
type answer struct {
	header http.Header
	status int
	body   bytes.Buffer
}

// Header implements http.ResponseWriter.
func (a *answer) Header() http.Header { return a.header }

// WriteHeader implements http.ResponseWriter.
func (a *answer) WriteHeader(status int) {
	if a.status == 0 {
		a.status = status
	}
}

// Write implements http.ResponseWriter.
func (a *answer) Write(b []byte) (int, error) {
	a.WriteHeader(http.StatusOK)
	return a.body.Write(b)
}

// Flush implements http.Flusher. The answer goes out in one piece.
func (a *answer) Flush() {}

// send writes the answer to the client.
func (a *answer) send(w http.ResponseWriter) {
	for name, values := range a.header {
		w.Header()[name] = values
	}
	w.Header().Set("Cache-Control", "no-store") // the library says only "no-cache"
	if a.body.Len() > 0 {
		w.Header().Set("Content-Length", strconv.Itoa(a.body.Len()))
	}
	a.WriteHeader(http.StatusOK) // when the library wrote nothing
	w.WriteHeader(a.status)
	_, _ = w.Write(a.body.Bytes()) // an error means that the client is gone
}
