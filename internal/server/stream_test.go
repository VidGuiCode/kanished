package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// sseMsg is one parsed SSE message. A keep-alive comment has event "" and data ": keep-alive".
type sseMsg struct {
	event string
	data  string
}

// sseConn reads SSE messages from a live stream response on one goroutine, so reads can be
// selected with a timeout without racing.
type sseConn struct {
	msgs    chan sseMsg
	errs    chan error
	opening chan sseMsg // the one "room" message that every stream sends before the live ones
}

func newSSEConn(resp *http.Response) *sseConn {
	c := &sseConn{msgs: make(chan sseMsg, 64), errs: make(chan error, 1), opening: make(chan sseMsg, 1)}
	go func() {
		br := bufio.NewReader(resp.Body)
		opened := false
		for {
			m, err := readSSE(br)
			if err != nil {
				c.errs <- err
				return
			}
			if m.event == "room" && !opened {
				opened = true
				c.opening <- m
				continue
			}
			c.msgs <- m
		}
	}()
	return c
}

// readSSE reads one SSE message (a block ended by an empty line); comment lines are returned as
// one message with an empty event.
func readSSE(br *bufio.Reader) (sseMsg, error) {
	var m sseMsg
	var data []string
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return m, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if m.event != "" || len(data) > 0 {
				m.data = strings.Join(data, "\n")
				return m, nil
			}
			continue
		}
		switch {
		case strings.HasPrefix(line, ":"):
			return sseMsg{data: line}, nil
		case strings.HasPrefix(line, "event: "):
			m.event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data = append(data, strings.TrimPrefix(line, "data: "))
		}
	}
}

// next returns the next message (comments included) within the timeout.
func (c *sseConn) next(t *testing.T, timeout time.Duration) sseMsg {
	t.Helper()
	select {
	case m := <-c.msgs:
		return m
	case err := <-c.errs:
		t.Fatalf("stream read: %v", err)
	case <-time.After(timeout):
		t.Fatal("timed out waiting for an SSE message")
	}
	return sseMsg{}
}

// nextEvent returns the next non-comment message within the timeout.
func (c *sseConn) nextEvent(t *testing.T, timeout time.Duration) sseMsg {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			t.Fatal("timed out waiting for an SSE event")
		}
		if m := c.next(t, remaining); m.event != "" {
			return m
		}
	}
}

// expectNone asserts that no message at all arrives within d.
func (c *sseConn) expectNone(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case m := <-c.msgs:
		t.Fatalf("unexpected SSE message: %+v", m)
	case err := <-c.errs:
		t.Fatalf("stream read: %v", err)
	case <-time.After(d):
	}
}

// envOf parses an event message's data as an envelope.
func envOf(t *testing.T, m sseMsg) events.Envelope {
	t.Helper()
	var env events.Envelope
	if err := json.Unmarshal([]byte(m.data), &env); err != nil {
		t.Fatalf("event data is not an envelope: %q: %v", m.data, err)
	}
	return env
}

// openStream opens the SSE stream of a room over a live test server and checks for 200. The
// stream is ended by a cleanup: cancel first (so the handler returns and the test server can
// close), then Body.Close — closing an unread infinite SSE body would block while draining.
func openStream(t *testing.T, ts *httptest.Server, roomID string, secret []byte, after string) (*http.Response, *sseConn) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	resp, c := openStreamCtx(t, ts, roomID, secret, after, ctx)
	t.Cleanup(func() { _ = resp.Body.Close() }) // registered first → runs after cancel
	t.Cleanup(cancel)
	return resp, c
}

func openStreamCtx(t *testing.T, ts *httptest.Server, roomID string, secret []byte, after string, ctx context.Context) (*http.Response, *sseConn) {
	t.Helper()
	u := ts.URL + "/api/v1/rooms/" + roomID + "/stream"
	if after != "" {
		u += "?after=" + after
	}
	var req *http.Request
	var err error
	if ctx != nil {
		req, err = http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	} else {
		req, err = http.NewRequest(http.MethodGet, u, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer(secret))
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("stream: status %d, body %s", resp.StatusCode, b)
	}
	c := newSSEConn(resp)
	// Every stream starts with a comment, so a browser that waits for the first body byte sees the
	// open stream at once (PROTOCOL.md §7).
	if m := c.next(t, 2*time.Second); m != (sseMsg{data: ": ok"}) {
		t.Fatalf("first message = %+v, want the comment \": ok\"", m)
	}
	return resp, c
}

// postEvent posts one event over HTTP and returns (status, seq).
func postEvent(t *testing.T, ts *httptest.Server, roomID string, secret []byte, id, blob string) (int, int64) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"id": id, "blob": blob})
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/rooms/"+roomID+"/events", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+bearer(secret))
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("post event: status %d, body %s", resp.StatusCode, b)
	}
	var pr postEventResponse
	if err := json.NewDecoder(resp.Body).Decode(&pr); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, pr.Seq
}

// newEventID returns a fresh event id.
func newEventID(t *testing.T) string {
	t.Helper()
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// readErr reads an error response body and returns (status, code, message).
func readErr(t *testing.T, resp *http.Response) (int, string, string) {
	t.Helper()
	var e struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &e); err != nil {
		t.Fatalf("error body is not JSON: %q", b)
	}
	return resp.StatusCode, e.Error.Code, e.Error.Message
}

// getStream performs a plain GET of the stream endpoint (for error cases) and returns the response.
func getStream(t *testing.T, ts *httptest.Server, roomID, auth, query string) *http.Response {
	t.Helper()
	u := ts.URL + "/api/v1/rooms/" + roomID + "/stream"
	if query != "" {
		u += "?" + query
	}
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		t.Fatal(err)
	}
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

// waitFor polls cond until it is true or the timeout passes.
func waitFor(t *testing.T, d time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s: %s", d, msg)
}

// newStreamTestServer builds a server with a long keep-alive (so tests only see real messages)
// and a live test server around s.Handler().
func newStreamTestServer(t *testing.T) (*Server, *httptest.Server, string, map[store.Role][]byte) {
	t.Helper()
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.keepAlive = 10 * time.Second
	roomID, secrets := newTestRoom(t, s)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	return s, ts, roomID, secrets
}

func TestStreamHeaders(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)

	// Raw TCP so the exact response headers are visible.
	conn, err := net.Dial("tcp", ts.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	fmt.Fprintf(conn, "GET /api/v1/rooms/%s/stream?after=0 HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\n\r\n",
		roomID, ts.Listener.Addr().String(), bearer(secrets[store.RoleView]))
	br := bufio.NewReader(conn)
	req, _ := http.NewRequest(http.MethodGet, "/", nil)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Errorf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	if xa := resp.Header.Get("X-Accel-Buffering"); xa != "no" {
		t.Errorf("X-Accel-Buffering = %q, want no", xa)
	}
}

func TestStreamCatchUpThenLive(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	edit := secrets[store.RoleEdit]
	for i := 0; i < 3; i++ {
		postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	}
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "1")

	// Catch-up sends the stored events with seq > 1.
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 2 {
		t.Errorf("first catch-up event seq = %d, want 2", env.Seq)
	}
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 3 {
		t.Errorf("second catch-up event seq = %d, want 3", env.Seq)
	}
	// A new post arrives live.
	status, seq := postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	if status != http.StatusCreated || seq != 4 {
		t.Fatalf("post: status %d seq %d, want 201/4", status, seq)
	}
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 4 {
		t.Errorf("live event seq = %d, want 4", env.Seq)
	}
}

func TestStreamAfterParam(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	edit := secrets[store.RoleEdit]
	postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))

	// Missing after → from seq 1.
	ctx, cancel := context.WithCancel(context.Background())
	resp, c := openStreamCtx(t, ts, roomID, secrets[store.RoleView], "", ctx)
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 1 {
		t.Errorf("first event seq = %d, want 1", env.Seq)
	}
	cancel()
	_ = resp.Body.Close()

	// Invalid after values → 400 bad_request.
	for _, q := range []string{"after=-1", "after=abc", "after=1.5", "after=99999999999999999999"} {
		resp := getStream(t, ts, roomID, bearer(secrets[store.RoleView]), q)
		status, code, _ := readErr(t, resp)
		if status != http.StatusBadRequest || code != "bad_request" {
			t.Errorf("%s: status %d code %q, want 400 bad_request", q, status, code)
		}
	}
}

func TestStreamAuth(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)

	// No header → 401.
	resp := getStream(t, ts, roomID, "", "")
	if status, code, _ := readErr(t, resp); status != http.StatusUnauthorized || code != "unauthorized" {
		t.Errorf("no header: status %d code %q, want 401 unauthorized", status, code)
	}
	// Wrong secret → 401.
	wrong, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	resp = getStream(t, ts, roomID, bearer(wrong), "")
	if status, code, _ := readErr(t, resp); status != http.StatusUnauthorized || code != "unauthorized" {
		t.Errorf("wrong secret: status %d code %q, want 401 unauthorized", status, code)
	}
	// Unknown room → 404 room_not_found.
	unknown, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	resp = getStream(t, ts, unknown, bearer(secrets[store.RoleView]), "")
	if status, code, _ := readErr(t, resp); status != http.StatusNotFound || code != "room_not_found" {
		t.Errorf("unknown room: status %d code %q, want 404 room_not_found", status, code)
	}
	// View secret → 200.
	openStream(t, ts, roomID, secrets[store.RoleView], "")
}

func TestStreamKeepAlive(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.keepAlive = 50 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close) // registered before openStream's cleanups, so it runs last

	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")
	m := c.next(t, 200*time.Millisecond)
	if m != (sseMsg{data: ": keep-alive"}) {
		t.Fatalf("message after the first comment = %+v, want a keep-alive comment", m)
	}
}

func TestStreamNoDuplicateDuringCatchUp(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	edit := secrets[store.RoleEdit]
	for i := 0; i < 3; i++ {
		postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	}
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "1")
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 2 {
		t.Fatalf("catch-up seq = %d, want 2", env.Seq)
	}
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 3 {
		t.Fatalf("catch-up seq = %d, want 3", env.Seq)
	}
	// A live message with a seq already sent during catch-up is skipped.
	s.hub.Publish(roomID, room.Message{Event: "event", Seq: 2, Data: []byte(`{"seq":2,"dup":true}`)})
	// The next real event is seq 4.
	postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	env := envOf(t, c.nextEvent(t, 2*time.Second))
	if env.Seq != 4 {
		t.Fatalf("next event seq = %d, want 4 (the duplicate seq 2 must be skipped)", env.Seq)
	}
}

func TestStreamOrderUnderConcurrentPosts(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	edit := secrets[store.RoleEdit]
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")

	const n = 20
	var wg sync.WaitGroup
	seqs := make(chan int64, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, seq := postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
			seqs <- seq
		}()
	}
	wg.Wait()
	close(seqs)
	got := map[int64]bool{}
	for seq := range seqs {
		got[seq] = true
	}

	// The stream shows exactly the n new events, in strictly increasing order with no gap.
	prev := int64(0)
	for i := 0; i < n; i++ {
		env := envOf(t, c.nextEvent(t, 2*time.Second))
		if env.Seq != prev+1 {
			t.Fatalf("stream event %d: seq = %d, want %d (strictly increasing, no gaps)", i, env.Seq, prev+1)
		}
		prev = env.Seq
	}
	for seq := range got {
		if seq < 1 || seq > n {
			t.Errorf("posted seq %d outside 1..%d", seq, n)
		}
	}
	if prev != n {
		t.Errorf("last stream seq = %d, want %d", prev, n)
	}
}

func TestStreamRetriedPostNotPublished(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	edit := secrets[store.RoleEdit]
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")

	id := newEventID(t)
	if status, seq := postEvent(t, ts, roomID, edit, id, sealTestBlob(t, roomID)); status != 201 || seq != 1 {
		t.Fatalf("first post: status %d seq %d, want 201/1", status, seq)
	}
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 1 {
		t.Fatalf("stream seq = %d, want 1", env.Seq)
	}
	// Retrying the same id returns 200 but must not publish again.
	if status, seq := postEvent(t, ts, roomID, edit, id, sealTestBlob(t, roomID)); status != http.StatusOK || seq != 1 {
		t.Fatalf("retry: status %d seq %d, want 200/1", status, seq)
	}
	c.expectNone(t, 300*time.Millisecond)
	// A different id publishes normally.
	postEvent(t, ts, roomID, edit, newEventID(t), sealTestBlob(t, roomID))
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 2 {
		t.Fatalf("stream seq after retry = %d, want 2", env.Seq)
	}
}

// blockingWriter blocks in Write until block is closed — a client that stopped reading.
type blockingWriter struct {
	header http.Header
	block  chan struct{}
}

func (b *blockingWriter) Header() http.Header { return b.header }
func (b *blockingWriter) WriteHeader(int)     {}
func (b *blockingWriter) Write(p []byte) (int, error) {
	<-b.block
	return 0, errors.New("writer unblocked")
}
func (b *blockingWriter) Flush() {} // leaf writer: no Unwrap, so ResponseController stops here

func TestStreamSlowClientDisconnected(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.hub = room.NewHub(2) // tiny buffer: a client that stops reading is dropped fast
	s.keepAlive = 10 * time.Second
	roomID, secrets := newTestRoom(t, s)

	streamDone := make(chan struct{}, 1)
	var mu sync.Mutex
	var bw *blockingWriter
	var unblockOnce sync.Once
	unblock := func() {
		unblockOnce.Do(func() {
			mu.Lock()
			defer mu.Unlock()
			if bw != nil {
				close(bw.block)
			}
		})
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/stream") {
			mu.Lock()
			bw = &blockingWriter{header: http.Header{}, block: make(chan struct{})}
			mu.Unlock()
			s.Handler().ServeHTTP(bw, r)
			streamDone <- struct{}{}
			return
		}
		s.Handler().ServeHTTP(w, r)
	}))
	t.Cleanup(ts.Close) // runs last
	t.Cleanup(unblock)  // runs before ts.Close: lets a blocked handler return

	// Raw client: sends the stream request and then never reads.
	conn, err := net.Dial("tcp", ts.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	fmt.Fprintf(conn, "GET /api/v1/rooms/%s/stream?after=0 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\n\r\n",
		roomID, bearer(secrets[store.RoleView]))
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not subscribed")

	// 50 events with max-size blobs: the handler blocks in Write, the buffer (2) fills, the
	// subscriber is dropped.
	bigBlob := "AQ" + strings.Repeat("A", 64*1024-2)
	for i := 0; i < 50; i++ {
		postEvent(t, ts, roomID, secrets[store.RoleEdit], newEventID(t), bigBlob)
	}
	waitFor(t, 5*time.Second, func() bool { return s.hub.Subscribers(roomID) == 0 }, "slow subscriber not dropped")

	// Unblock the writer: the handler must notice the closed channel and end the response.
	unblock()
	select {
	case <-streamDone:
	case <-time.After(2 * time.Second):
		t.Fatal("stream handler did not return after the slow subscriber was dropped")
	}
}

// TestStreamStalledClientEnds proves that a real connection that stops reading cannot hold the
// handler: the write deadline ends it (P2-FIX-07).
func TestStreamStalledClientEnds(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.keepAlive = 10 * time.Second
	s.writeTimeout = 300 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close) // registered first, so conn.Close below runs before it

	// Raw client: sends the stream request, reads the response head, then never reads again.
	conn, err := net.Dial("tcp", ts.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/rooms/"+roomID+"/stream?after=0", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer(secrets[store.RoleView]))
	if err := req.Write(conn); err != nil {
		t.Fatalf("write request: %v", err)
	}
	br := bufio.NewReader(conn)
	if _, err := http.ReadResponse(br, req); err != nil {
		t.Fatalf("read response head: %v", err)
	}
	waitFor(t, 2*time.Second, func() bool { return s.streams.Load() == 1 }, "stream not open")

	// Fill the socket buffers: the handler blocks in Write, and the write deadline ends it.
	bigBlob := "AQ" + strings.Repeat("A", 64*1024-2)
	posted := 0
	for i := 0; i < 400 && s.streams.Load() != 0; i++ {
		postEvent(t, ts, roomID, secrets[store.RoleEdit], newEventID(t), bigBlob)
		posted++
	}
	waitFor(t, 5*time.Second, func() bool { return s.streams.Load() == 0 }, "stalled stream handler did not end")
	t.Logf("posted %d events before the stalled handler ended", posted)
}

func TestStreamSurvivesReadTimeout(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.keepAlive = 10 * time.Second
	roomID, secrets := newTestRoom(t, s)
	ts := httptest.NewUnstartedServer(s.Handler())
	ts.Config.ReadTimeout = 200 * time.Millisecond // would cancel the stream context at 200 ms
	ts.Start()
	t.Cleanup(ts.Close) // registered before openStream's cleanups, so it runs last

	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")

	time.Sleep(time.Second) // well past the ReadTimeout
	postEvent(t, ts, roomID, secrets[store.RoleEdit], newEventID(t), sealTestBlob(t, roomID))
	if env := envOf(t, c.nextEvent(t, 2*time.Second)); env.Seq != 1 {
		t.Fatalf("event after 1 s: seq = %d, want 1 (the stream must survive the read timeout)", env.Seq)
	}
}

func TestStreamClientCancelNoLeak(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)

	// Warm up pools, then take the goroutine baseline.
	doReq(t, s, http.MethodGet, "/healthz", nil, "")
	time.Sleep(100 * time.Millisecond)
	base := runtime.NumGoroutine()

	const n = 10
	resps := make([]*http.Response, 0, n)
	cancels := make([]context.CancelFunc, 0, n)
	for i := 0; i < n; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		resp, _ := openStreamCtx(t, ts, roomID, secrets[store.RoleView], "0", ctx)
		resps = append(resps, resp)
		cancels = append(cancels, cancel)
	}
	t.Cleanup(func() {
		for _, cancel := range cancels {
			cancel()
		}
	})
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == n }, "streams not subscribed")

	for _, cancel := range cancels {
		cancel()
	}
	waitFor(t, 2*time.Second, func() bool {
		return s.hub.Subscribers(roomID) == 0 && runtime.NumGoroutine() <= base+2
	}, "subscriptions or goroutines leaked after client cancel")
	waitFor(t, 2*time.Second, func() bool { return s.streams.Load() == 0 }, "stream handlers left open after client cancel")
	for _, resp := range resps {
		_ = resp.Body.Close()
	}
}

func TestShutdownClosesStreams(t *testing.T) {
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	st, err := store.Open(cfg.DataDir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, slog.New(slog.DiscardHandler), testWebFS(), st)
	s.keepAlive = 10 * time.Second
	roomID, secrets := newTestRoom(t, s)

	// Run on a listener whose address we know (runListener hook).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	s.runListener = func(network, a string) (net.Listener, error) { return ln, nil }

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			return false
		}
		_ = c.Close()
		return true
	}, "server did not start listening")

	resp, err := func() (*http.Response, error) {
		req, err := http.NewRequest(http.MethodGet, "http://"+addr+"/api/v1/rooms/"+roomID+"/stream?after=0", nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+bearer(secrets[store.RoleView]))
		return http.DefaultClient.Do(req)
	}()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream status = %d, want 200", resp.StatusCode)
	}
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not subscribed")

	start := time.Now()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run returned %v, want nil", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return within 2 s of the context cancel")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("shutdown took %s, want under 2 s", elapsed)
	}

	// The client body reaches EOF: the server closed the stream.
	readRes := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, resp.Body)
		readRes <- err
	}()
	select {
	case err := <-readRes:
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("body read after shutdown: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("client body did not reach EOF after shutdown")
	}
	_ = resp.Body.Close()
}

func TestWriteSSE(t *testing.T) {
	var buf bytes.Buffer
	if err := writeSSE(&buf, "event", []byte(`{"seq":1}`)); err != nil {
		t.Fatal(err)
	}
	if want := "event: event\ndata: {\"seq\":1}\n\n"; buf.String() != want {
		t.Errorf("writeSSE wrote %q, want %q", buf.String(), want)
	}
	buf.Reset()
	if err := writeSSE(&buf, "presence", []byte("a\nb")); err == nil {
		t.Error("writeSSE accepted data with a newline, want an error")
	}
	if err := writeSSE(&buf, "presence", []byte("a\rb")); err == nil {
		t.Error("writeSSE accepted data with a carriage return, want an error")
	}
}
