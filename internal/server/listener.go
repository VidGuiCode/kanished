package server

import (
	"net"
	"sync"
)

// maxConnections is how many connections the server holds at once (D-030). It is above the number
// of open streams, so streams alone cannot use all of them.
const maxConnections = 450

// socketBuffer is the size of a connection's receive buffer and of its send buffer. Linux lets
// both grow to several MB by itself, and that memory counts against the container too: whole
// responses, or request bodies nobody reads yet, would then wait in the kernel, out of reach of
// the memory budget and of the write deadline. The reverse proxy is near, so small buffers do not
// slow it down.
const socketBuffer = 32 << 10

// limitListener accepts a connection only while fewer than cap(slots) are open; further clients
// wait in the system's queue.
type limitListener struct {
	net.Listener
	slots     chan struct{}
	closed    chan struct{}
	closeOnce sync.Once
}

// newLimitListener returns ln limited to n open connections.
func newLimitListener(ln net.Listener, n int) *limitListener {
	return &limitListener{Listener: ln, slots: make(chan struct{}, n), closed: make(chan struct{})}
}

// Accept waits for a free slot, then for a connection.
func (l *limitListener) Accept() (net.Conn, error) {
	select {
	case l.slots <- struct{}{}:
	case <-l.closed:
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
	return &limitedConn{Conn: c, release: sync.OnceFunc(func() { <-l.slots })}, nil
}

// Close closes the listener and ends an Accept that waits for a slot.
func (l *limitListener) Close() error {
	l.closeOnce.Do(func() { close(l.closed) })
	return l.Listener.Close()
}

// limitedConn gives its slot back when it is closed.
type limitedConn struct {
	net.Conn
	release func()
}

// Close closes the connection and frees its slot; later calls free nothing more.
func (c *limitedConn) Close() error {
	defer c.release()
	return c.Conn.Close()
}
