package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// listEventsResponse is the body of GET /api/v1/rooms/{id}/events.
type listEventsResponse struct {
	Events  []events.Envelope `json:"events"`
	LastSeq int64             `json:"lastSeq"`
}

// snapshotResponse is the body of GET …/snapshot.
type snapshotResponse struct {
	UpToSeq       int64   `json:"upToSeq"`
	Blob          *string `json:"blob"`
	FormatVersion int     `json:"formatVersion"`
}

// testBlobOf returns a valid blob of n characters.
func testBlobOf(n int) string { return "AQ" + strings.Repeat("A", n-2) }

// fillRoom stores n events with blobs of size characters.
func fillRoom(t *testing.T, s *Server, roomID string, n, size int) {
	t.Helper()
	blob := testBlobOf(size)
	for range n {
		if _, _, _, err := s.st.AppendEvent(t.Context(), roomID, newEventID(t), "link:edit", blob, 1); err != nil {
			t.Fatal(err)
		}
	}
}

// runServer serves s with Run, as the program does, and returns its address.
func runServer(t *testing.T, s *Server) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.runListener = func(string, string) (net.Listener, error) { return ln, nil }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return ln.Addr().String()
}

// rawRequest opens a connection with a small receive buffer and sends text; the caller decides
// whether to read.
func rawRequest(t *testing.T, addr, text string) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if err := c.(*net.TCPConn).SetReadBuffer(4096); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(c, text); err != nil {
		t.Fatal(err)
	}
	return c
}

// TestListEventsBytes reads a room of large events: every page is bounded by bytes, and following
// lastSeq as the web app and the bridge do returns every event once.
func TestListEventsBytes(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	const n = 40
	fillRoom(t, s, roomID, n, eventBlobLimit)
	after, pages := int64(0), 0
	for {
		rec := doReq(t, s, "GET", fmt.Sprintf("/api/v1/rooms/%s/events?limit=1000&after=%d", roomID, after), nil, bearer(secrets[store.RoleView]))
		if rec.Code != http.StatusOK || rec.Body.Len() > eventsPageBytes+(64<<10) {
			t.Fatalf("page after %d: %d with %d bytes, want 200 with about 1 MiB", after, rec.Code, rec.Body.Len())
		}
		var page listEventsResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		pages++
		for _, env := range page.Events {
			if env.Seq != after+1 || len(env.Blob) != eventBlobLimit {
				t.Fatalf("seq %d with %d characters after %d", env.Seq, len(env.Blob), after)
			}
			after = env.Seq
		}
		if len(page.Events) == 0 || after >= page.LastSeq {
			break
		}
	}
	if after != n || pages != 3 {
		t.Errorf("read %d events in %d pages, want %d in 3", after, pages, n)
	}
}

// TestReadBodiesUnchanged compares the bodies that are written piece by piece with the encoding of
// the whole value.
func TestReadBodiesUnchanged(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	get := func(path string) string {
		return doReq(t, s, "GET", "/api/v1/rooms/"+roomID+path, nil, bearer(secrets[store.RoleView])).Body.String()
	}
	want := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return string(b) + "\n"
	}
	if got := get("/events"); got != `{"events":[],"lastSeq":0}`+"\n" {
		t.Errorf("empty room: %s", got)
	}
	if got := get("/snapshot"); got != `{"upToSeq":0,"blob":null,"formatVersion":0}`+"\n" {
		t.Errorf("no snapshot: %s", got)
	}
	fillRoom(t, s, roomID, 3, 40)
	envs, lastSeq, err := s.st.Events(t.Context(), roomID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if got := get("/events"); got != want(listEventsResponse{Events: envs, LastSeq: lastSeq}) {
		t.Errorf("events: %s", got)
	}
	blob := testBlobOf(100_000)
	if err := s.st.PutSnapshot(t.Context(), roomID, 2, blob, 1, 1); err != nil {
		t.Fatal(err)
	}
	if got := get("/snapshot"); got != want(snapshotResponse{UpToSeq: 2, Blob: &blob, FormatVersion: 1}) {
		t.Errorf("snapshot: %.80s", got)
	}
}

// TestStalledReadersMemory opens many reads of a large room from one address and never reads the
// answers. Before pages were bounded, a few of them held several hundred megabytes.
func TestStalledReadersMemory(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.memoryWait = 100 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, 200, eventBlobLimit)
	addr := runServer(t, s)
	heap := func() int64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := heap()
	auth := "Host: x\r\nAuthorization: Bearer " + bearer(secrets[store.RoleView]) + "\r\n\r\n"
	for range 40 {
		rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/events?limit=1000 HTTP/1.1\r\n"+auth)
		rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream?after=0 HTTP/1.1\r\n"+auth)
	}
	waitFor(t, 5*time.Second, func() bool { return s.memory.Used() > memoryPerClient/2 }, "the readers did not start")
	time.Sleep(500 * time.Millisecond) // every request has its page or was refused
	if used := s.memory.Used(); used > memoryPerClient {
		t.Errorf("one address holds %d bytes of the budget, want at most %d", used, int64(memoryPerClient))
	}
	if grown := heap() - before; grown > 40<<20 {
		t.Errorf("80 stalled readers hold %d MiB, want at most 40", grown>>20)
	}
}

// TestStalledResponseEnds requests a page and never reads it: the write deadline ends the request
// and frees its memory. A stream is not affected by the same timeout while it is idle.
func TestStalledResponseEnds(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.writeTimeout = 200 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, 16, eventBlobLimit)
	addr := runServer(t, s)
	auth := "Host: x\r\nAuthorization: Bearer " + bearer(secrets[store.RoleView]) + "\r\n\r\n"

	stream := rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream?after=16 HTTP/1.1\r\n"+auth)
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not open")
	rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/events HTTP/1.1\r\n"+auth)
	waitFor(t, 2*time.Second, func() bool { return s.memory.Used() > 0 }, "the read did not start")
	waitFor(t, 5*time.Second, func() bool { return s.memory.Used() == 0 }, "the unread response was not ended")

	s.hub.Publish(roomID, room.Message{Event: "presence", Data: []byte(`{"late":true}`)})
	if err := stream.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var got strings.Builder
	buf := make([]byte, 1024)
	for !strings.Contains(got.String(), `{"late":true}`) {
		n, err := stream.Read(buf)
		got.Write(buf[:n])
		if err != nil {
			t.Fatalf("the idle stream ended with the write timeout: %v", err)
		}
	}
}

// TestSnapshotUploadsShareMemory holds one full-size upload open: the next one is refused before
// its body is read, a small request still works, and once the first is stored there is room again.
func TestSnapshotUploadsShareMemory(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.memoryWait = 100 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, 1, 40)
	addr := runServer(t, s)
	body := `{"upToSeq":1,"formatVersion":1,"blob":"` + testBlobOf(snapshotBodyLimit-100) + `"}`
	head := fmt.Sprintf("PUT /api/v1/rooms/%s/snapshot HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n", roomID, bearer(secrets[store.RoleEdit]), len(body))
	answer := func(c net.Conn) *http.Response {
		t.Helper()
		if err := c.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
			t.Fatal(err)
		}
		res, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	first := rawRequest(t, addr, head+body[:1000])
	waitFor(t, 2*time.Second, func() bool { return s.memory.Used() > 0 }, "the upload did not start")
	second := rawRequest(t, addr, head) // sends no body at all
	if res := answer(second); res.StatusCode != http.StatusTooManyRequests || res.Header.Get("Retry-After") != "5" {
		t.Fatalf("second upload: %d Retry-After %q, want 429 with 5", res.StatusCode, res.Header.Get("Retry-After"))
	}
	event, _ := json.Marshal(map[string]string{"id": newEventID(t), "blob": sealTestBlob(t, roomID)})
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", event, bearer(secrets[store.RoleEdit])); rec.Code != http.StatusCreated {
		t.Errorf("a small change during the upload: %d, want 201", rec.Code)
	}
	if _, err := io.WriteString(first, body[1000:]); err != nil {
		t.Fatal(err)
	}
	if res := answer(first); res.StatusCode != http.StatusNoContent {
		t.Fatalf("first upload: %d, want 204", res.StatusCode)
	}
	waitFor(t, 2*time.Second, func() bool { return s.memory.Used() == 0 }, "the upload kept its share")
	if res := answer(rawRequest(t, addr, head+body)); res.StatusCode != http.StatusNoContent {
		t.Errorf("upload afterwards: %d, want 204", res.StatusCode)
	}
}

// TestRequestHeaderLimit sends headers over the limit and normal ones.
func TestRequestHeaderLimit(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	addr := runServer(t, s)
	for size, want := range map[int]int{64 << 10: http.StatusRequestHeaderFieldsTooLarge, 8 << 10: http.StatusOK} {
		c := rawRequest(t, addr, "GET /healthz HTTP/1.1\r\nHost: x\r\nX-Pad: "+strings.Repeat("a", size)+"\r\n\r\n")
		res, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil || res.StatusCode != want {
			t.Errorf("%d bytes of headers: %v %v, want %d", size, res, err, want)
		}
	}
}

// TestConnectionLimit fills the connection slots: the next client waits until one is free, and a
// full server still shuts down.
func TestConnectionLimit(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.maxConns = 2
	addr := runServer(t, s)
	const get = "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n"
	read := func(c net.Conn, d time.Duration) error {
		if err := c.SetReadDeadline(time.Now().Add(d)); err != nil {
			t.Fatal(err)
		}
		_, err := http.ReadResponse(bufio.NewReader(c), nil)
		return err
	}
	a, b := rawRequest(t, addr, get), rawRequest(t, addr, get)
	if err := errors.Join(read(a, 2*time.Second), read(b, 2*time.Second)); err != nil {
		t.Fatal(err)
	}
	third := rawRequest(t, addr, get)
	if err := read(third, 200*time.Millisecond); err == nil {
		t.Fatal("a third connection was served with two slots")
	}
	_ = a.Close()
	if err := read(third, 2*time.Second); err != nil {
		t.Fatalf("no answer after a slot got free: %v", err)
	}
}

// TestSocketBuffers checks how much the system holds for a connection whose other end does not
// read: that memory counts against the container's limit.
func TestSocketBuffers(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := newLimitListener(inner, 1)
	t.Cleanup(func() { _ = ln.Close() })
	client, err := net.Dial("tcp", inner.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	served, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = served.Close() })
	tc := client.(*net.TCPConn)
	if err := errors.Join(tc.SetReadBuffer(4096), tc.SetWriteBuffer(4096)); err != nil {
		t.Fatal(err)
	}
	const most = 128 << 10
	for name, c := range map[string]net.Conn{"request": client, "response": served} {
		if err := c.SetWriteDeadline(time.Now().Add(200 * time.Millisecond)); err != nil {
			t.Fatal(err)
		}
		n, err := c.Write(make([]byte, 8<<20))
		if err == nil || n > most {
			t.Errorf("%s: the system took %d bytes nobody read (%v), want at most %d", name, n, err, most)
		}
	}
}

// TestCheckBlobFormat covers blobs over the part size of the check.
func TestCheckBlobFormat(t *testing.T) {
	long := testBlobOf(10_000)
	cases := map[string]struct {
		blob string
		ok   bool
	}{
		"shortest":             {testBlobOf(39), true},
		"too short":            {testBlobOf(38), false},
		"empty":                {"", false},
		"other version":        {"Ag" + long[2:], false},
		"long":                 {long, true},
		"long, whole parts":    {testBlobOf(8192), true},
		"bad character late":   {long[:9000] + "=" + long[9001:], false},
		"line break late":      {long[:9000] + "\n" + long[9001:], false},
		"one character over":   {testBlobOf(8193), false},
		"unused bits not zero": {testBlobOf(8193) + "B", false},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			raw, err := crypto.DecodeB64U(tc.blob)
			if whole := err == nil && len(raw) >= 29 && raw[0] == 1; whole != tc.ok {
				t.Fatalf("decoding the whole blob says %v", whole)
			}
			if got := checkBlobFormat(tc.blob) == nil; got != tc.ok {
				t.Errorf("valid = %v, want %v", got, tc.ok)
			}
		})
	}
}
