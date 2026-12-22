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
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/limits"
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

// editor returns the credential of the room's edit link, as a request with it gets it.
func editor(t *testing.T, s *Server, roomID string, secrets map[store.Role][]byte) store.Credential {
	t.Helper()
	cred, err := s.st.Authenticate(t.Context(), roomID, crypto.HashSecret(secrets[store.RoleEdit]))
	if err != nil {
		t.Fatal(err)
	}
	return cred
}

// fillRoom stores n events with blobs of size characters.
func fillRoom(t *testing.T, s *Server, roomID string, secrets map[store.Role][]byte, n, size int) {
	t.Helper()
	cred := editor(t, s, roomID, secrets)
	blob := testBlobOf(size)
	for range n {
		if _, _, _, err := s.st.AppendEvent(t.Context(), roomID, newEventID(t), cred, blob, 1); err != nil {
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
	fillRoom(t, s, roomID, secrets, n, eventBlobLimit)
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

// TestListEventsCount reads pages that end by their number of events, over several chunks.
func TestListEventsCount(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 2*eventChunk+50, 40)
	for _, tc := range []struct{ after, limit, want int }{
		{0, 1000, 2*eventChunk + 50}, {0, eventChunk + 1, eventChunk + 1}, {0, eventChunk, eventChunk}, {2 * eventChunk, 7, 7}, {2*eventChunk + 50, 7, 0},
	} {
		rec := doReq(t, s, "GET", fmt.Sprintf("/api/v1/rooms/%s/events?limit=%d&after=%d", roomID, tc.limit, tc.after), nil, bearer(secrets[store.RoleView]))
		var page listEventsResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Events) != tc.want || page.LastSeq != 2*eventChunk+50 {
			t.Errorf("after %d limit %d: %d events, lastSeq %d; want %d", tc.after, tc.limit, len(page.Events), page.LastSeq, tc.want)
		}
		for i, env := range page.Events {
			if env.Seq != int64(tc.after+i+1) {
				t.Fatalf("after %d limit %d: event %d has seq %d", tc.after, tc.limit, i, env.Seq)
			}
		}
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
	fillRoom(t, s, roomID, secrets, 3, 40)
	envs, lastSeq, err := s.st.Events(t.Context(), roomID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if got := get("/events"); got != want(listEventsResponse{Events: envs, LastSeq: lastSeq}) {
		t.Errorf("events: %s", got)
	}
	blob := "AQ" + strings.Repeat("0123456789abc", 100_000) // no two pieces are the same
	if _, err := s.st.PutSnapshot(t.Context(), roomID, editor(t, s, roomID, secrets), 2, blob, 1, 1); err != nil {
		t.Fatal(err)
	}
	snapshot := want(snapshotResponse{UpToSeq: 2, Blob: &blob, FormatVersion: 1})
	if got := get("/snapshot"); got != snapshot {
		t.Errorf("snapshot in large pieces: %.80s", got)
	}
	s.pieces = limits.NewBudget(0, 0)
	if got := get("/snapshot"); got != snapshot {
		t.Errorf("snapshot in small pieces: %.80s", got)
	}
}

// getStatus reads path with a deadline and returns the status.
func getStatus(t *testing.T, addr, path, auth string) int {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+addr+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+auth)
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer func() { _ = res.Body.Close() }()
	if _, err := io.Copy(io.Discard, res.Body); err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	return res.StatusCode
}

// TestStalledReadersMemory opens many reads of a large room from one address and never reads the
// answers. They hold little, and the next client still gets the room.
func TestStalledReadersMemory(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.memoryWait = 100 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 200, eventBlobLimit)
	if _, err := s.st.PutSnapshot(t.Context(), roomID, editor(t, s, roomID, secrets), 1, testBlobOf(4<<20), 1, 1); err != nil {
		t.Fatal(err)
	}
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
		for _, path := range []string{"/events?limit=1000", "/stream?after=0", "/snapshot"} {
			rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+path+" HTTP/1.1\r\n"+auth)
		}
	}
	waitFor(t, 5*time.Second, func() bool { return s.streams.Load() == 40 && s.pieces.Used() == pieceMemoryPerClient }, "the readers did not start")
	time.Sleep(500 * time.Millisecond) // every request has what it can hold
	if grown := heap() - before; grown > 24<<20 {
		t.Errorf("120 stalled readers hold %d MiB, want at most 24", grown>>20)
	}
	for _, path := range []string{"/events", "/snapshot"} {
		if got := getStatus(t, addr, "/api/v1/rooms/"+roomID+path, bearer(secrets[store.RoleView])); got != http.StatusOK {
			t.Errorf("GET %s beside stalled readers: %d, want 200", path, got)
		}
	}
}

// TestStalledResponseEnds requests a snapshot and never reads it: the write deadline ends the
// request and frees its memory. A stream is not affected by the same timeout while it is idle.
func TestStalledResponseEnds(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.writeTimeout = 200 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 16, eventBlobLimit)
	if _, err := s.st.PutSnapshot(t.Context(), roomID, editor(t, s, roomID, secrets), 1, testBlobOf(1<<20), 1, 1); err != nil {
		t.Fatal(err)
	}
	addr := runServer(t, s)
	auth := "Host: x\r\nAuthorization: Bearer " + bearer(secrets[store.RoleView]) + "\r\n\r\n"

	stream := rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream?after=16 HTTP/1.1\r\n"+auth)
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not open")
	rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/snapshot HTTP/1.1\r\n"+auth)
	waitFor(t, 2*time.Second, func() bool { return s.pieces.Used() > 0 }, "the read did not start")
	waitFor(t, 5*time.Second, func() bool { return s.pieces.Used() == 0 }, "the unread response was not ended")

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

// answerOf reads the response on a raw connection.
func answerOf(t *testing.T, c net.Conn) *http.Response {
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

// uploadHead returns the headers of a JSON request with a body of size bytes.
func uploadHead(method, path, auth string, size int) string {
	return fmt.Sprintf("%s %s HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n", method, path, auth, size)
}

// TestUnfinishedUploadsBlockNobody leaves uploads of full size unfinished: reading the room and
// changing it work as before, for the same address too, and announced bytes take no memory.
func TestUnfinishedUploadsBlockNobody(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.memoryWait = 100 * time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 1, 40)
	addr := runServer(t, s)
	edit, view := bearer(secrets[store.RoleEdit]), bearer(secrets[store.RoleView])
	snapshot := uploadHead("PUT", "/api/v1/rooms/"+roomID+"/snapshot", edit, snapshotBodyLimit)
	for range 20 {
		rawRequest(t, addr, snapshot+"{")
		rawRequest(t, addr, uploadHead("POST", "/api/v1/rooms", "", apiBodyLimit)+"{")
	}
	c := rawRequest(t, addr, snapshot+`{"upToSeq":1,"blob":"`)
	if _, err := io.WriteString(c, strings.Repeat("A", 7<<20)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 5*time.Second, func() bool { return s.snapshotBodies.budget.Used() > 20<<20 }, "the upload did not arrive")
	for _, path := range []string{"/events", "/snapshot"} {
		if got := getStatus(t, addr, "/api/v1/rooms/"+roomID+path, view); got != http.StatusOK {
			t.Errorf("GET %s beside unfinished uploads: %d, want 200", path, got)
		}
	}
	event, _ := json.Marshal(map[string]string{"id": newEventID(t), "blob": testBlobOf(60_000)})
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", event, edit); rec.Code != http.StatusCreated {
		t.Errorf("a large change beside unfinished uploads: %d, want 201", rec.Code)
	}
}

// TestLateUploadEnds fills the memory for snapshots with an upload that stops in the middle: an
// upload that needs the memory gets it once the first one is late, and the first one gets 429.
func TestLateUploadEnds(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const size = 150_000
	s.snapshotBodies = newUploads(bodyCost*size, bodyCost*size)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 1, 40)
	addr := runServer(t, s)
	path := "/api/v1/rooms/" + roomID + "/snapshot"
	head := `{"upToSeq":1,"formatVersion":1,"blob":"`
	body := head + testBlobOf(size-len(head)-2-size%4) + `"}`
	stalled := rawRequest(t, addr, uploadHead("PUT", path, bearer(secrets[store.RoleEdit]), len(body))+body[:len(body)-1])
	waitFor(t, 2*time.Second, func() bool { return s.snapshotBodies.budget.Used() > bodyCost*size/2 }, "the upload did not arrive")
	next := rawRequest(t, addr, uploadHead("PUT", path, bearer(secrets[store.RoleEdit]), len(body))+body)
	if res := answerOf(t, next); res.StatusCode != http.StatusNoContent {
		t.Errorf("upload beside a late one: %d, want 204", res.StatusCode)
	}
	if res := answerOf(t, stalled); res.StatusCode != http.StatusTooManyRequests || res.Header.Get("Retry-After") != "5" {
		t.Errorf("late upload: %d Retry-After %q, want 429 with 5", res.StatusCode, res.Header.Get("Retry-After"))
	}
	waitFor(t, 2*time.Second, func() bool { return s.snapshotBodies.budget.Used() == 0 }, "the uploads kept their memory")
}

// TestUploadsInTime checks which uploads end when memory is needed, and that a new one is refused
// when none does.
func TestUploadsInTime(t *testing.T) {
	now := time.Now()
	us := newUploads(100, 100)
	add := func(got, held int64, age time.Duration) (u *upload, stopped *bool) {
		stopped = new(bool)
		u = &upload{from: us, ctx: t.Context(), got: got, held: held, began: now.Add(-age), stop: func() { *stopped = true }}
		us.start(u)
		return u, stopped
	}
	_, fresh := add(1, 50, 900*time.Millisecond)
	_, inTime := add(10*uploadRate, 50, 10*time.Second)
	_, small := add(1, 0, 25*time.Second) // holds nothing: ending it frees nothing
	late, lateEnded := add(10*uploadRate, 50, 12*time.Second)
	if !us.budget.TryAcquire("", 100) {
		t.Fatal("budget not free")
	}
	asks, _ := add(0, 0, 0)
	us.makeRoom(asks, 50, now)
	us.budget.Release("", 100)
	if *fresh || *inTime || *small || !*lateEnded {
		t.Errorf("ended: fresh %v, in time %v, small %v, late %v; want only the late one", *fresh, *inTime, *small, *lateEnded)
	}
	if !late.arrived() {
		t.Error("the late upload is not refused")
	}

	if !us.budget.TryAcquire("", 100) {
		t.Fatal("budget not free")
	}
	next, _ := add(0, 0, 0)
	next.src, next.wait = strings.NewReader(strings.Repeat("A", smallBody+1)), 120*time.Millisecond
	buf := make([]byte, 2*smallBody)
	if _, err := next.Read(buf); !errors.Is(err, errBusy) || !next.arrived() {
		t.Errorf("read without free memory: %v, want errBusy", err)
	}
	if waited := time.Since(next.began); waited > 60*time.Millisecond+time.Since(now)-120*time.Millisecond {
		t.Errorf("the wait for memory counts as %s of the client's time", waited)
	}
}

// TestRefusedBodyIsNotAwaited sends requests that are refused before their body arrived: the
// answer comes soon, not when the ReadTimeout ends the connection.
func TestRefusedBodyIsNotAwaited(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	addr := runServer(t, s)
	for path, want := range map[string]int{
		"/api/v1/rooms/AAAAAAAAAAAAAAAAAAAAAA/events": http.StatusNotFound,
		"/unknown": http.StatusNotFound,
	} {
		start := time.Now()
		if res := answerOf(t, rawRequest(t, addr, uploadHead("POST", path, bearer(make([]byte, 32)), 100)+"{")); res.StatusCode != want {
			t.Errorf("POST %s: %d, want %d", path, res.StatusCode, want)
		}
		if took := time.Since(start); took > 3*time.Second {
			t.Errorf("POST %s: refused after %s", path, took)
		}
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

// TestStalledConnectionsMakeRoom takes every slot with clients that leave the server waiting. A new
// client is served all the same, and an open stream keeps its connection.
func TestStalledConnectionsMakeRoom(t *testing.T) {
	requests := map[string]func(roomID, auth string) string{
		"nothing sent":         func(string, string) string { return "" },
		"unfinished headers":   func(string, string) string { return "GET / HTTP/1.1\r\nHost: x\r\n" },
		"unfinished body":      func(string, string) string { return uploadHead("POST", "/api/v1/rooms", "", 100) + "{" },
		"idle after an answer": func(string, string) string { return "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n" },
		"answer not read": func(roomID, auth string) string {
			return "GET /api/v1/rooms/" + roomID + "/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + auth + "\r\n\r\n"
		},
	}
	for name, request := range requests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newTestServerWithLog(t, &bytes.Buffer{})
			s.maxConns = 4
			roomID, secrets := newTestRoom(t, s)
			fillRoom(t, s, roomID, secrets, 16, eventBlobLimit)
			addr := runServer(t, s)
			auth := bearer(secrets[store.RoleView])
			stream := rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream?after=16 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+auth+"\r\n\r\n")
			waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not open")
			for range 9 { // more than there are slots: some wait in the queue before the visitor
				rawRequest(t, addr, request(roomID, auth))
			}
			start := time.Now()
			visitor := rawRequest(t, addr, "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
			if res := answerOf(t, visitor); res.StatusCode != http.StatusOK {
				t.Errorf("visitor: %d, want 200", res.StatusCode)
			}
			t.Logf("answered after %s", time.Since(start))
			s.hub.Publish(roomID, room.Message{Event: "presence", Data: []byte(`{"still":true}`)})
			if err := stream.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
				t.Fatal(err)
			}
			var got strings.Builder
			buf := make([]byte, 1024)
			for !strings.Contains(got.String(), `{"still":true}`) {
				n, err := stream.Read(buf)
				got.Write(buf[:n])
				if err != nil {
					t.Fatalf("the open stream lost its connection: %v", err)
				}
			}
		})
	}
}

// TestStalledLimit lets more clients stall in the middle of a request than allowed: the ones that
// take longest lose their connection, a quiet stream does not count and stays open.
func TestStalledLimit(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.maxStalled = 2
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 16, eventBlobLimit)
	addr := runServer(t, s)
	auth := " HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + bearer(secrets[store.RoleView]) + "\r\n\r\n"
	stream := rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream?after=16"+auth)
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream not open")

	var stalled []net.Conn
	for range 2 {
		stalled = append(stalled, rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/events"+auth))
		time.Sleep(50 * time.Millisecond)
		stalled = append(stalled, rawRequest(t, addr, uploadHead("POST", "/api/v1/rooms", "", 100)+"{"))
		time.Sleep(50 * time.Millisecond)
	}
	open := func(c net.Conn) bool {
		if err := c.SetReadDeadline(time.Now().Add(300 * time.Millisecond)); err != nil {
			t.Fatal(err)
		}
		_, err := c.Read(make([]byte, 1))
		return err == nil || errors.Is(err, os.ErrDeadlineExceeded)
	}
	if open(stalled[1]) {
		t.Error("the unfinished upload that waited longest kept its connection")
	}
	if !open(stalled[3]) || !open(stream) {
		t.Error("the newest upload or the quiet stream lost its connection")
	}
	// What the system already received can still be read; the rest never comes.
	if err := stalled[0].SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if n, err := io.Copy(io.Discard, stalled[0]); errors.Is(err, os.ErrDeadlineExceeded) || n >= eventsPageBytes {
		t.Errorf("the read that waited longest kept its connection: %d bytes, %v", n, err)
	}
	if got := getStatus(t, addr, "/api/v1/rooms/"+roomID+"/events", bearer(secrets[store.RoleView])); got != http.StatusOK {
		t.Errorf("a reader beside them: %d, want 200", got)
	}
}

// TestStreamReadBuffer sends data on an open stream, where nothing is expected: the system does
// not store much of it.
func TestStreamReadBuffer(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	addr := runServer(t, s)
	c := rawRequest(t, addr, "GET /api/v1/rooms/"+roomID+"/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+bearer(secrets[store.RoleView])+"\r\n\r\n")
	waitFor(t, 2*time.Second, func() bool { return s.streams.Load() == 1 }, "stream not open")
	time.Sleep(50 * time.Millisecond)
	if err := errors.Join(c.(*net.TCPConn).SetWriteBuffer(4096), c.SetWriteDeadline(time.Now().Add(500*time.Millisecond))); err != nil {
		t.Fatal(err)
	}
	n, err := 0, error(nil)
	for part := make([]byte, 1024); err == nil && n < 1<<20; {
		var m int
		m, err = c.Write(part)
		n += m
	}
	t.Logf("%d bytes taken, %v", n, err)
	if err == nil || n > 64<<10 {
		t.Errorf("the system took %d bytes on an open stream (%v), want at most 64 KiB", n, err)
	}
}

// TestSocketBuffers checks how much the system holds for a connection whose other end does not
// read: that memory counts against the container's limit.
func TestSocketBuffers(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := newLimitListener(inner, 1, 1)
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
