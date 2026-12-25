package server

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// The tests here hold every place for a board, so that calls of /mcp wait, and look at what other people
// notice of it. The wait is far longer than a request of these people may take: a slow machine changes
// nothing, and a request that has to wait for a call fails.
const (
	callsWait = time.Minute
	othersMax = 20 * time.Second
)

// holdBoards takes every place for a board and returns the function that gives them back.
func holdBoards(t *testing.T, s *Server) (giveBack func()) {
	t.Helper()
	s.memoryWait = callsWait
	for i := range maxOpenBoards {
		if !s.boards.TryAcquire(fmt.Sprint("holder ", i), 1) {
			t.Fatal("a place is taken already")
		}
	}
	giveBack = sync.OnceFunc(func() {
		for i := range maxOpenBoards {
			s.boards.Release(fmt.Sprint("holder ", i), 1)
		}
	})
	t.Cleanup(giveBack)
	return giveBack
}

// answersOf reads the answers of the calls on these connections in the background.
func answersOf(calls []net.Conn) <-chan string {
	out := make(chan string, len(calls))
	for _, c := range calls {
		go func() {
			res, err := http.ReadResponse(bufio.NewReader(c), nil)
			if err != nil {
				out <- "no answer: " + err.Error()
				return
			}
			body, err := io.ReadAll(res.Body)
			if err != nil {
				out <- "no whole answer: " + err.Error()
				return
			}
			out <- string(body)
		}()
	}
	return out
}

// ask sends a request of another person over a new connection and returns the status.
func ask(t *testing.T, addr, what, text string) int {
	t.Helper()
	c := rawRequest(t, addr, text)
	defer func() { _ = c.Close() }()
	if err := c.SetReadDeadline(time.Now().Add(othersMax)); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatalf("%s got no answer while calls of AI apps wait: %v", what, err)
	}
	return res.StatusCode
}

// TestWaitingCallsLeaveConnections: many AI apps call at once while every place for a board is taken. Only
// some of the calls wait, the others hear at once that the server is busy, and the connections that they
// all would have taken are there for other people. As many are left beside the streams as in the real
// server.
func TestWaitingCallsLeaveConnections(t *testing.T) {
	const streams, apps, callsEach = 20, 26, 5
	s, _ := newRecordServer(t, io.Discard, nil)
	s.maxConns = maxConnections - maxStreams + streams
	if apps*callsEach <= maxConnections-maxStreams {
		t.Fatal("the calls could not take all connections")
	}
	s.records.address = limits.NewDailyCounter(apps, recordWindow, s.now)
	b := newWebBoard(t, s, "read")
	other, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	var all []*aiApp
	for range apps {
		all = append(all, connectApp(t, s, b))
	}
	giveBack := holdBoards(t, s)
	addr := runServer(t, s)
	for range streams {
		rawRequest(t, addr, "GET /api/v1/rooms/"+other+"/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+view+"\r\n\r\n")
	}
	waitFor(t, othersMax, func() bool { return s.streams.Load() == streams }, "the streams are not open")

	var calls []net.Conn
	for range callsEach {
		for _, app := range all {
			calls = append(calls, rawRequest(t, addr, app.raw(boardCall)))
		}
	}
	answers := answersOf(calls)
	// These people come after all the calls, so the server takes their connections after those.
	for range 5 {
		if got := ask(t, addr, "the health check", "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n"); got != 200 {
			t.Errorf("health check: %d", got)
		}
		if got := ask(t, addr, "a visitor", "GET /api/v1/rooms/"+other+" HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+view+"\r\n\r\n"); got != 200 {
			t.Errorf("room: %d", got)
		}
	}
	const refused = apps*callsEach - maxWaitingCalls
	for i := range refused {
		select {
		case text := <-answers:
			if !strings.Contains(text, errServerBusy.Error()) {
				t.Errorf("a call too many: %q", text)
			}
		case <-time.After(othersMax):
			t.Fatalf("only %d of %d calls too many were refused", i, refused)
		}
	}
	if n := s.waiting.Used(); n != maxWaitingCalls {
		t.Errorf("%d calls wait, want %d: the others did not come while they waited", n, maxWaitingCalls)
	}

	// The calls that waited get their board.
	giveBack()
	for range maxWaitingCalls {
		if text := <-answers; !strings.Contains(text, webName) {
			t.Errorf("a call that waited: %q", text)
		}
	}
	waitFor(t, othersMax, func() bool { return s.boards.Used() == 0 && s.turns.Used() == 0 }, "a place is still taken")
	free(t, s)
}

// TestWaitingCallsLeaveUploadMemory: calls with large bodies wait for a board, more than all other requests
// together have memory for. Their bodies stay within their own share, and a change of somebody else is
// stored at once.
func TestWaitingCallsLeaveUploadMemory(t *testing.T) {
	const (
		one   = bodyCost * (mcpBodyLimit - smallBody) // what the largest body needs
		fit   = mcpBodyMemory / one
		calls = apiBodyMemory/one + 2
	)
	s, _ := newRecordServer(t, io.Discard, func(cfg *config.Config) {
		cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	})
	b := newWebBoard(t, s, "read")
	apps := []*aiApp{connectApp(t, s, b), connectApp(t, s, b)} // enough that no limit on waiting calls refuses one
	roomID, secrets := newTestRoom(t, s)
	giveBack := holdBoards(t, s)
	addr := runServer(t, s)
	from := func(request, address string) string {
		return strings.Replace(request, "Host: x\r\n", "Host: x\r\nX-Forwarded-For: "+address+"\r\n", 1)
	}
	body := boardCall + strings.Repeat(" ", mcpBodyLimit-len(boardCall))
	var conns []net.Conn
	for i := range calls {
		c := rawRequest(t, addr, "")
		conns = append(conns, c)
		// The server does not read all of them, so sending can wait.
		go func() { _, _ = io.WriteString(c, from(apps[i%2].raw(body), fmt.Sprintf("198.51.100.%d", i/2))) }()
		if i < fit {
			waitFor(t, othersMax, func() bool { return s.waiting.Used() == int64(i+1) }, "a call does not wait")
		}
	}
	time.Sleep(200 * time.Millisecond) // the others take what they get

	for range 5 {
		event := `{"id":"` + newEventID(t) + `","blob":"` + testBlobOf(60_000) + `"}`
		head := uploadHead("POST", "/api/v1/rooms/"+roomID+"/events", bearer(secrets[store.RoleEdit]), len(event))
		if got := ask(t, addr, "a change", from(head, "203.0.113.5")+event); got != 201 {
			t.Errorf("a change of 60 KB: %d, want 201", got)
		}
	}
	if n, used := s.waiting.Used(), s.mcpBodies.budget.Used(); n < fit || used > mcpBodyMemory {
		t.Errorf("%d calls wait with %d bytes, want %d or more within %d bytes", n, used, fit, mcpBodyMemory)
	}

	giveBack()
	answers := answersOf(conns)
	boards := 0
	for range calls {
		switch text := <-answers; {
		case strings.Contains(text, webName):
			boards++
		case !strings.Contains(text, "The server is busy"): // no memory for its body
			t.Errorf("a call with a large body: %.200q", text)
		}
	}
	if boards < fit {
		t.Errorf("%d calls got their board, want %d or more", boards, fit)
	}
	waitFor(t, othersMax, func() bool { return s.mcpBodies.budget.Used() == 0 }, "the memory for bodies is still taken")
}

// TestParallelCallsOfOneApp: an AI app that sends some calls at the same time gets an answer to each of
// them, also when it has to wait and beside others that do the same.
func TestParallelCallsOfOneApp(t *testing.T) {
	for _, c := range []struct{ apps, atOnce int }{{1, 16}, {3, 8}} {
		t.Run(fmt.Sprintf("%d with %d", c.apps, c.atOnce), func(t *testing.T) {
			s, _ := newRecordServer(t, io.Discard, nil)
			b := newWebBoard(t, s, "read")
			b.cards(t, 1, 20, 2000)
			var all []*aiApp
			for range c.apps {
				all = append(all, connectApp(t, s, b))
			}
			giveBack := holdBoards(t, s)
			addr := runServer(t, s)
			for round := range 4 {
				var calls []net.Conn
				for _, app := range all {
					for range c.atOnce {
						calls = append(calls, rawRequest(t, addr, app.raw(boardCall)))
					}
				}
				answers := answersOf(calls)
				if round == 0 { // later the places are free, and the calls wait for each other
					waitFor(t, othersMax, func() bool { return s.waiting.Used() == int64(len(calls)) }, "not every call waits")
					giveBack()
				}
				for range calls {
					if text := <-answers; !strings.Contains(text, webName) {
						t.Errorf("round %d, a parallel call: %.200q", round, text)
					}
				}
			}
		})
	}
}

// TestWaitingCallsLimits: how many calls may wait, of one AI connection and of all. The next one is refused
// without a wait, and a place gets free when a call has its board or gives up.
func TestWaitingCallsLimits(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	giveBack := holdBoards(t, s)
	place := func(id string) error {
		release, err := s.takeBoardPlace(t.Context(), id)
		if err == nil {
			release()
		}
		return err
	}
	var waiters sync.WaitGroup
	wait := func(id string, n int) {
		before := s.waiting.Used()
		for range n {
			waiters.Go(func() {
				if err := place(id); err != nil {
					t.Errorf("a call that waits: %v", err)
				}
			})
		}
		waitFor(t, othersMax, func() bool { return s.waiting.Used() == before+int64(n) }, "the calls do not wait")
	}
	busy := func(what, id string) {
		t.Helper()
		if err := place(id); err != errServerBusy {
			t.Errorf("%s: %v, want %v", what, err, errServerBusy)
		}
	}
	if left := maxConnections - maxStreams; maxWaitingCalls > left/2 {
		t.Errorf("%d calls may wait, but streams leave only %d connections", maxWaitingCalls, left)
	}
	if maxWaitingCallsPerConnection > maxWaitingCalls/2 {
		t.Errorf("one connection may have %d of the %d calls that wait", maxWaitingCallsPerConnection, maxWaitingCalls)
	}
	if firstWaitingCalls <= recordsPerAddress {
		t.Errorf("one address can make %d connections in a day, enough for all %d first places", recordsPerAddress, firstWaitingCalls)
	}
	wait("a", maxWaitingCallsPerConnection)
	busy("one too many of a connection", "a")
	// Another one gets what is left for more than a first call, and then only first calls wait.
	wait("b", maxWaitingCalls-firstWaitingCalls-(maxWaitingCallsPerConnection-1)+1)
	busy("one too many beside a busy connection", "b")
	for i := 2; i < firstWaitingCalls; i++ {
		wait(fmt.Sprint("single ", i), 1)
	}
	if n := s.waiting.Used(); n != maxWaitingCalls {
		t.Errorf("%d calls wait, want %d", n, maxWaitingCalls)
	}
	busy("one too many of all", "somebody")

	giveBack()
	waiters.Wait()
	if err := place("a"); err != nil {
		t.Errorf("afterwards: %v", err)
	}
	free(t, s)

	// A call that gives up does not count any more.
	holdBoards(t, s)
	s.memoryWait = time.Millisecond
	for range 2 * maxWaitingCallsPerConnection {
		busy("no place in time", "a")
	}
	if n := s.waiting.Used(); n != 0 {
		t.Errorf("%d calls still count as waiting", n)
	}
}

// TestSingleCallBesideBusyApps: some AI apps send as many calls as they can. An app that sends a single one
// is not told that the server is busy: its call waits and gets its board.
func TestSingleCallBesideBusyApps(t *testing.T) {
	const busyApps = 4
	s := newMCPServer(t, io.Discard)
	giveBack := holdBoards(t, s)
	var calls sync.WaitGroup
	call := func(id string, done func(error)) {
		calls.Go(func() {
			release, err := s.takeBoardPlace(t.Context(), id)
			if err == nil {
				release()
			}
			done(err)
		})
	}
	refused := make(chan struct{}, busyApps*maxWaitingCallsPerConnection)
	for i := range busyApps {
		for range maxWaitingCallsPerConnection {
			call(fmt.Sprint("busy ", i), func(err error) {
				if err != nil {
					refused <- struct{}{}
				}
			})
		}
	}
	// Then every call either waits or was refused.
	waitFor(t, othersMax, func() bool {
		return s.waiting.Used()+int64(len(refused)) == busyApps*maxWaitingCallsPerConnection
	}, "the busy apps are not done")
	if len(refused) == 0 {
		t.Fatal("the busy apps do not take what they can")
	}

	before := s.waiting.Used()
	single := make(chan error, 1)
	call("single", func(err error) { single <- err })
	waitFor(t, othersMax, func() bool { return s.waiting.Used() == before+1 || len(single) == 1 }, "the single call got lost")
	giveBack()
	if err := <-single; err != nil {
		t.Errorf("a single call beside %d busy apps: %v", busyApps, err)
	}
	calls.Wait()
	free(t, s)
}
