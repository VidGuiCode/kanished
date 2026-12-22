package server

import (
	"context"
	"io"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// maxConnections is how many connections the server holds at once (D-030). It is above the number
// of open streams, so streams alone cannot use all of them.
const maxConnections = 450

// waitGrace is how long a connection may keep the server waiting before it can lose its slot to a
// new one.
const waitGrace = time.Second

// maxStalled is how many connections may wait for their client in the middle of a request: for more
// of its body, or to take more of the answer. Each holds a piece of data and full socket buffers,
// about 250 KB together. A client in good order stalls for moments only.
const maxStalled = 150

// socketBuffer is the size of a connection's receive buffer and of its send buffer. Linux lets
// both grow to several MB by itself, and that memory counts against the container too: whole
// responses, or request bodies nobody reads yet, would then wait in the kernel, out of reach of
// the write deadline. The reverse proxy is near, so small buffers do not slow it down.
const socketBuffer = 32 << 10

// streamReadBuffer is the receive buffer of a connection with an open stream. Nothing more is
// expected from its client, so what it sends should not fill memory.
const streamReadBuffer = 4 << 10

// limitListener accepts a connection only while fewer than cap(slots) are open. When all slots are
// taken it closes the connection the server has waited for longest: an idle one, or one whose
// client does not finish its request or does not read its answer. So clients that do nothing
// cannot keep others out, however many addresses they have. A connection whose request the server
// works on, or an open stream, is never closed for this.
type limitListener struct {
	net.Listener
	slots     chan struct{}
	closed    chan struct{}
	closeOnce sync.Once
	mu        sync.Mutex
	conns     map[*limitedConn]struct{}
	stalled   atomic.Int64 // connections that wait in the middle of a request
	most      int64        // the most of them; one more ends the longest
}

// newLimitListener returns ln limited to n open connections, of which most may stall.
func newLimitListener(ln net.Listener, n int, most int64) *limitListener {
	return &limitListener{
		Listener: ln,
		slots:    make(chan struct{}, n),
		closed:   make(chan struct{}),
		conns:    map[*limitedConn]struct{}{},
		most:     most,
	}
}

// Accept waits for a free slot, then for a connection.
func (l *limitListener) Accept() (net.Conn, error) {
	if !l.takeSlot() {
		return nil, net.ErrClosed
	}
	c, err := l.Listener.Accept()
	if err != nil {
		<-l.slots
		return nil, err
	}
	if tc, ok := c.(*net.TCPConn); ok {
		// An error leaves the system's size, which works too.
		_ = tc.SetReadBuffer(socketBuffer)
		_ = tc.SetWriteBuffer(socketBuffer)
	}
	lc := &limitedConn{Conn: c, l: l}
	lc.release = sync.OnceFunc(func() {
		l.mu.Lock()
		delete(l.conns, lc)
		l.mu.Unlock()
		lc.setStalled(false)
		<-l.slots
	})
	lc.waiting(time.Now())
	l.mu.Lock()
	l.conns[lc] = struct{}{}
	l.mu.Unlock()
	return lc, nil
}

// takeSlot takes a slot, and makes one free when there is none. It returns false when the listener
// was closed.
func (l *limitListener) takeSlot() bool {
	select {
	case l.slots <- struct{}{}:
		return true
	default:
	}
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		if c := l.longestWaiting(time.Now().Add(-waitGrace), false); c != nil {
			c.giveUp()
		}
		select {
		case l.slots <- struct{}{}:
			return true
		case <-l.closed:
			return false
		case <-tick.C:
		}
	}
}

// longestWaiting returns the connection the server has waited for longest, if that is since before
// limit; with stalled only one in the middle of a request.
func (l *limitListener) longestWaiting(limit time.Time, stalled bool) *limitedConn {
	l.mu.Lock()
	defer l.mu.Unlock()
	var found *limitedConn
	oldest := limit.UnixNano()
	for c := range l.conns {
		if since := c.since.Load(); since != 0 && since < oldest && (!stalled || c.stalled.Load()) {
			found, oldest = c, since
		}
	}
	return found
}

// Close closes the listener and ends an Accept that waits for a slot.
func (l *limitListener) Close() error {
	l.closeOnce.Do(func() { close(l.closed) })
	return l.Listener.Close()
}

// limitedConn gives its slot back when it is closed. Its methods accept nil: a handler that runs
// without a limitListener (tests) has no limitedConn.
type limitedConn struct {
	net.Conn
	l       *limitListener
	release func()
	stalled atomic.Bool  // the server waits in the middle of a request
	since   atomic.Int64 // when the server began to wait for the client, in ns; 0: it does not
}

// Close closes the connection and frees its slot; later calls free nothing more.
func (c *limitedConn) Close() error {
	defer c.release()
	return c.Conn.Close()
}

// giveUp closes the connection to make room for others. Its handler sees an error.
func (c *limitedConn) giveUp() {
	if tc, ok := c.Conn.(*net.TCPConn); ok && c.stalled.Load() {
		// Otherwise the system keeps the part of the answer that the client does not take.
		_ = tc.SetLinger(0)
	}
	_ = c.Close()
}

// waiting notes that the server has been waiting for this client's next request since t.
func (c *limitedConn) waiting(t time.Time) {
	if c != nil {
		c.setStalled(false)
		c.since.Store(t.UnixNano())
	}
}

// stall notes that the server has been waiting for this client in the middle of a request since t.
// When there are too many of these, the one that takes longest loses its connection.
func (c *limitedConn) stall(t time.Time) {
	if c == nil {
		return
	}
	c.since.Store(t.UnixNano())
	if c.setStalled(true) > c.l.most {
		if longest := c.l.longestWaiting(time.Now(), true); longest != nil {
			longest.giveUp()
		}
	}
}

// setStalled changes the mark and returns how many connections have it.
func (c *limitedConn) setStalled(on bool) int64 {
	if c.stalled.Swap(on) == on {
		return c.l.stalled.Load()
	}
	if on {
		return c.l.stalled.Add(1)
	}
	return c.l.stalled.Add(-1)
}

// busy notes that the server works for this client.
func (c *limitedConn) busy() {
	if c != nil {
		c.setStalled(false)
		c.since.Store(0)
	}
}

// setReadBuffer sets how much the system stores of what the client sent and nobody read yet.
func (c *limitedConn) setReadBuffer(n int) {
	if c == nil {
		return
	}
	if tc, ok := c.Conn.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(n) // an error leaves the size as it is, which works too
	}
}

// connKey is the context key of the request's limitedConn.
type connKey struct{}

// connContext makes the connection available to its requests (http.Server.ConnContext).
func connContext(ctx context.Context, c net.Conn) context.Context {
	return context.WithValue(ctx, connKey{}, c)
}

// connOf returns the request's connection, or nil.
func connOf(r *http.Request) *limitedConn {
	c, _ := r.Context().Value(connKey{}).(*limitedConn)
	return c
}

// requestBody notes when the server waits for the rest of a request. A client that sends a byte
// now and then still counts as waited for since the request began.
type requestBody struct {
	io.ReadCloser
	conn  *limitedConn
	start time.Time
	done  bool // read to its end
}

// Read implements io.Reader.
func (b *requestBody) Read(p []byte) (int, error) {
	b.conn.stall(b.start)
	n, err := b.ReadCloser.Read(p)
	b.conn.busy()
	if err == io.EOF {
		b.done = true
	}
	return n, err
}
