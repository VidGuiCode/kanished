package server

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
	"weak"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/store"
)

// largeCard gives the board a card whose text is longer than an answer may be, and returns the call that
// reads it.
func (b *webBoard) largeCard(t *testing.T) (call string) {
	t.Helper()
	b.cards(t, 1, 1, 10)
	for i := range 60 {
		b.post(t, events.TypeCommentAdded, fmt.Sprintf(`{"cardId":"card0000001","commentId":"comm%07d","text":%q}`, i, strings.Repeat("c", 5000)))
	}
	return `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_card","arguments":{"cardId":"card0000001"}}}`
}

// raw is a request of the AI app as it goes over the connection.
func (a *aiApp) raw(body string) string {
	return fmt.Sprintf("POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nAccept: application/json, text/event-stream\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", a.token, len(body), body)
}

// TestMCPSlowReader: while a client does not read its answer, the call is over: its board place is free,
// its list is gone, and the answer has its memory from the share for answers. An answer that is sent too
// slowly ends when another one needs that memory.
func TestMCPSlowReader(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "read")
	call := b.largeCard(t)
	app := connectApp(t, s, b)
	calls := make(chan weak.Pointer[mcpCall], 10)
	s.mcpDone = func(c *mcpCall) { calls <- weak.Make(c) }
	s.answers = newAnswers(answerMemory, 400<<10)
	addr := runServer(t, s)

	rawRequest(t, addr, app.raw(call+strings.Repeat(" ", 100<<10))) // nobody reads the answer
	over := <-calls
	waitFor(t, 5*time.Second, func() bool { runtime.GC(); return over.Value() == nil }, "the call is still in memory")
	waitFor(t, 5*time.Second, func() bool { return s.boards.Used() == 0 && s.turns.Used() == 0 }, "the place is still taken")
	waitFor(t, 5*time.Second, func() bool { return s.mcpBodies.budget.Used() == 0 }, "the memory for the body is still taken")
	size := s.answers.budget.Used()
	if size < 200<<10 || size > 300<<10 {
		t.Fatalf("the answer holds %d bytes", size)
	}
	if status, body := postTo(t, "http://"+addr, app, boardCall); status != 200 || !strings.Contains(body, webName) {
		t.Errorf("another call meanwhile: %d %q", status, body)
	}

	// Its memory is all that the connection may have. The next answer takes it.
	start := time.Now()
	if status, body := postTo(t, "http://"+addr, app, call); status != 200 || !strings.Contains(body, "Card 1") {
		t.Errorf("the next large answer: %d, %d bytes", status, len(body))
	}
	if d := time.Since(start); d > 4*time.Second {
		t.Errorf("it waited %v", d)
	}
	waitFor(t, 5*time.Second, func() bool { return s.answers.budget.Used() == 0 }, "the memory for answers is still taken")
	free(t, s)
}

// TestAnswers: who gets the memory for answers, and which answer ends for it.
func TestAnswers(t *testing.T) {
	const part = 100 << 10
	a := newAnswers(3*part, 2*part)
	take := func(id string, wait time.Duration) (func(), bool) {
		ctx, cancel := context.WithTimeout(t.Context(), wait)
		defer cancel()
		return a.take(ctx, id, part, nil)
	}
	if release, ok := a.take(t.Context(), "one", smallAnswer, nil); !ok || a.budget.Used() != 0 {
		t.Error("a small answer needs memory")
	} else {
		release()
	}
	first, _ := take("one", time.Second)
	_, _ = take("one", time.Second)
	if _, ok := take("one", 30*time.Millisecond); ok {
		t.Error("an AI connection got more than its part")
	}
	second, ok := take("two", time.Second)
	if !ok {
		t.Fatal("another connection got nothing")
	}
	if _, ok := take("three", 30*time.Millisecond); ok {
		t.Error("there is more memory than the total")
	}
	time.AfterFunc(50*time.Millisecond, func() { second(); second() })
	if _, ok := take("three", 5*time.Second); !ok || a.budget.Used() != 3*part {
		t.Errorf("after the wait: %v, %d bytes", ok, a.budget.Used())
	}
	first()

	// Only what helps ends, the one that began first, and none that has just begun.
	ends := func(a *answers, id string) string {
		t.Helper()
		a.endSlowest(id, part, time.Now())
		var out []string
		for x := range a.open {
			if x.ended {
				out = append(out, x.connectionID)
				x.ended = false
			}
		}
		return strings.Join(out, " ")
	}
	fill := func(ages map[string]time.Duration) *answers {
		a := newAnswers(3*part, 2*part)
		for name, age := range ages {
			id, _, _ := strings.Cut(name, " ")
			if !a.budget.TryAcquire(id, part) {
				t.Fatal("no memory")
			}
			_, client := net.Pipe()
			l := newLimitListener(nil, 1, 1)
			a.open[&sending{connectionID: id, began: time.Now().Add(-age), conn: &limitedConn{Conn: client, l: l, release: func() {}}}] = struct{}{}
		}
		return a
	}
	for _, c := range []struct {
		ages map[string]time.Duration
		id   string
		want string
	}{
		{map[string]time.Duration{"a": 5 * time.Second, "b": 9 * time.Second, "c": 3 * time.Second}, "d", "b"},
		{map[string]time.Duration{"a": 5 * time.Second, "a 2": 3 * time.Second, "b": 9 * time.Second}, "a", "a"},
		{map[string]time.Duration{"a": 0, "b": 0, "c": 0}, "d", ""},
		{map[string]time.Duration{"a": 5 * time.Second, "b": 9 * time.Second}, "d", ""}, // enough is free
	} {
		if got := ends(fill(c.ages), c.id); got != c.want {
			t.Errorf("%v: for %s the answer of %q ends, want %q", c.ages, c.id, got, c.want)
		}
	}
}

// TestMCPNoMemoryForAnswer: the answer says so, and nothing stays taken.
func TestMCPNoMemoryForAnswer(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "read")
	call := b.largeCard(t)
	app := connectApp(t, s, b)
	s.memoryWait = 50 * time.Millisecond
	release, ok := s.answers.take(t.Context(), "other", answerMemoryPerConnection, nil)
	release2, ok2 := s.answers.take(t.Context(), "third", answerMemoryPerConnection, nil)
	if !ok || !ok2 {
		t.Fatal("the memory is not free")
	}
	if msg := wantError(t, "a large answer", app.send(call), 429, "rate_limited"); !strings.Contains(msg, "The server is busy") {
		t.Errorf("a large answer: %q", msg)
	}
	if text, failed := toolText(t, app.send(boardCall)); failed {
		t.Errorf("a small answer: %q", text)
	}
	release()
	release2()
	if text, failed := toolText(t, app.send(call)); failed || !strings.Contains(text, "older comments._") || len(text) > 300<<10 {
		t.Errorf("with memory: %v, %d bytes", failed, len(text))
	}
	free(t, s)
}

// heldBody runs meanwhile before its text arrives.
type heldBody struct {
	io.Reader
	meanwhile func()
}

func (b *heldBody) Read(p []byte) (int, error) {
	if b.meanwhile != nil {
		b.meanwhile()
		b.meanwhile = nil
	}
	return b.Reader.Read(p)
}

// TestMCPChangedWhileBodyArrives: a request that began before a change and holds back its body gains
// nothing by that.
func TestMCPChangedWhileBodyArrives(t *testing.T) {
	const create = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_card","arguments":{"title":"Late","column":"To do"}}}`
	setup := func(t *testing.T) (*webBoard, *aiApp) {
		t.Helper()
		s, _ := newRecordServer(t, io.Discard, nil)
		s.rl.mcp = limits.NewLimiter(config.RateLimit{N: 1, Per: time.Hour}, limits.DefaultMaxKeys, s.now)
		b := newWebBoard(t, s, "edit")
		return b, connectApp(t, s, b)
	}
	sendWith := func(a *aiApp, token string, meanwhile func()) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", mcpPath, &heldBody{strings.NewReader(create), meanwhile})
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		rec := httptest.NewRecorder()
		a.s.Handler().ServeHTTP(rec, req)
		return rec
	}
	send := func(a *aiApp, meanwhile func()) *httptest.ResponseRecorder {
		return sendWith(a, a.token.String(), meanwhile)
	}
	unchanged := func(t *testing.T, b *webBoard) {
		t.Helper()
		if payloads, _ := b.stored(t); len(payloads) != 1 {
			t.Errorf("%d events are stored, want 1", len(payloads))
		}
		free(t, b.s)
	}

	t.Run("a new token", func(t *testing.T) {
		b, app := setup(t)
		for range 3 { // no attempt with a wrong token, so it is not charged as one
			rec := send(app, func() {
				next := *app
				var err error
				if next.token, err = crypto.NewAIToken(); err != nil {
					t.Fatal(err)
				}
				rec := sendJSON(t, b.s, "POST", aiPath+"/token", app.auth, fields{"ifVersion": app.version, "tokenHash": next.token.Hash(),
					"wrapped": next.wrapped(t), "mine": sealed(t, 32), "list": app.sealList(t, b)})
				app.version++
				wantVersion(t, "new token", rec, 200, app.version)
				app.token = next.token
			})
			if msg := wantError(t, "the old token", rec, 401, "unauthorized"); !strings.Contains(msg, "not valid any more") {
				t.Errorf("the old token: %q", msg)
			}
			if rec.Header().Get("WWW-Authenticate") != signIn {
				t.Errorf("WWW-Authenticate = %q", rec.Header().Get("WWW-Authenticate"))
			}
		}
		unchanged(t, b)
	})
	t.Run("disconnected", func(t *testing.T) {
		b, app := setup(t)
		wantError(t, "after disconnecting", send(app, func() {
			if rec := sendJSON(t, b.s, "DELETE", aiPath, app.auth, nil); rec.Code != 204 {
				t.Errorf("disconnect: %d", rec.Code)
			}
		}), 401, "unauthorized")
		unchanged(t, b)
	})
	t.Run("the board left the list", func(t *testing.T) {
		b, app := setup(t)
		if text, failed := toolText(t, send(app, func() { app.setBoards(t) })); !failed || !strings.HasPrefix(text, "No board is open") {
			t.Errorf("%v %q", failed, text)
		}
		unchanged(t, b)
	})
	t.Run("no instance.db any more", func(t *testing.T) {
		b, app := setup(t)
		wantError(t, "closed", send(app, func() {
			if err := b.s.instance.Close(); err != nil {
				t.Error(err)
			}
		}), 503, "storage_unavailable")
		unchanged(t, b)
	})

	// The same with the access token of an app that signed in.
	for name, c := range map[string]struct {
		meanwhile     func(t *testing.T, a *signedInApp, clock *fakeClock)
		message, used string
	}{
		"signed in again":        {func(t *testing.T, a *signedInApp, _ *fakeClock) { a.signIn(t) }, mcpEndedSignIn, "2026-12-23"},
		"a new token, signed in": {func(t *testing.T, a *signedInApp, _ *fakeClock) { a.newToken(t) }, mcpEndedSignIn, "2026-12-23"},
		"disconnected, signed in": {func(t *testing.T, a *signedInApp, _ *fakeClock) {
			if rec := sendJSON(t, a.s, "DELETE", aiPath, a.auth, nil); rec.Code != 204 {
				t.Errorf("disconnect: %d", rec.Code)
			}
		}, mcpEndedSignIn, ""},
		"the token expired": {func(_ *testing.T, _ *signedInApp, clock *fakeClock) { clock.add(time.Hour) }, mcpExpiredToken, "2026-12-23"},
	} {
		t.Run(name, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			b := newWebBoard(t, s, "edit")
			app := newSignedInApp(t, s, b)
			clock.add(11*time.Hour + 30*time.Minute) // half an hour before midnight
			p := app.signIn(t)
			// Room for one wrong token of the address and for two calls of the connection.
			s.rl.mcp = limits.NewLimiter(config.RateLimit{N: 1, Per: 1000 * time.Hour}, limits.DefaultMaxKeys, s.now)
			s.rl.token = limits.NewLimiter(config.RateLimit{N: 2, Per: 1000 * time.Hour}, limits.DefaultMaxKeys, s.now)
			rec := sendWith(app.aiApp, p.AccessToken, func() {
				clock.add(45 * time.Minute)
				c.meanwhile(t, app, clock)
			})
			if msg := wantError(t, name, rec, 401, "unauthorized"); msg != c.message || rec.Header().Get("WWW-Authenticate") != signInAgain {
				t.Errorf("%q %q", msg, rec.Header().Get("WWW-Authenticate"))
			}
			if day := app.lastUsed(t); day != c.used {
				t.Errorf("last used %q, but the call after midnight was refused", day)
			}
			// The first look at the token was charged to the connection, the second to nobody.
			if ok, _ := s.rl.mcp.Allow(s.clientKey(httptest.NewRequest("POST", mcpPath, nil))); !ok {
				t.Error("the address paid for a token that was good when the request began")
			}
			if ok, _ := s.rl.token.Allow("ai:" + app.id); !ok {
				t.Error("the connection paid twice")
			}
			if ok, _ := s.rl.token.Allow("ai:" + app.id); ok {
				t.Error("the connection paid nothing")
			}
			unchanged(t, b)
		})
	}
}

// TestMCPHidesTheToken: neither the library with the tools nor the request that waits for its client has
// the token.
func TestMCPHidesTheToken(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	req := httptest.NewRequest("POST", mcpPath, strings.NewReader(boardCall))
	req.Header.Set("Authorization", "Bearer "+app.token.String())
	req.Header.Set("Accept", "application/json")
	called := false
	rec := httptest.NewRecorder()
	s.handleMCP(rec, req, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		for name, values := range r.Header {
			if name == "Authorization" || strings.Contains(strings.Join(values, " "), "kan_") {
				t.Errorf("the library gets the header %s", name)
			}
		}
		if r.Header.Get("Accept") != "application/json" {
			t.Error("the library does not get the other headers")
		}
		w.Header().Set("X-Test", "1")
		_, _ = io.WriteString(w, "answer")
		if rec.Body.Len() != 0 {
			t.Error("the answer goes to the client before the call is over")
		}
	}))
	if !called || rec.Code != 200 || rec.Body.String() != "answer" || rec.Header().Get("X-Test") != "1" {
		t.Errorf("called %v, answer %d %q %v", called, rec.Code, rec.Body.String(), rec.Header())
	}
	if len(req.Header.Values("Authorization")) != 0 {
		t.Error("the request still has the token")
	}
}

// TestMCPOneCallWaits: of the calls of one connection only one waits for a place of the server.
func TestMCPOneCallWaits(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	s.memoryWait = time.Minute
	b := newWebBoard(t, s, "read")
	_, doneA := b.open(t, connection)
	_, doneB := b.open(t, otherConn)
	const many = maxWaitingCallsPerConnection
	order := make(chan string, many+1)
	open := func(id string) {
		_, done, err := s.openBoard(t.Context(), id, &b.entry, b.check)
		if err != nil {
			t.Errorf("open: %v", err)
			return
		}
		done() // first: the end of the test looks at the places
		order <- id
	}
	for range many {
		go open(thirdConn)
	}
	waitFor(t, 5*time.Second, func() bool { return s.turns.Used() == 3 }, "no call waits")
	time.Sleep(50 * time.Millisecond)
	if n := s.turns.Used(); n != 3 {
		t.Errorf("%d calls have a place or are the next, want 3", n)
	}
	doneA()
	doneB()
	for range many {
		<-order
	}
	free(t, s)
}

// stuckWriter stores some events, and then each one takes until its call ends.
type stuckWriter struct {
	roomWriter
	left  int
	stuck chan struct{} // closed at the first one that does
}

func (w *stuckWriter) AppendEvent(ctx context.Context, roomID, eventID string, by store.Credential, blob string, now int64) (int64, int64, bool, error) {
	if w.left--; w.left >= 0 {
		return w.roomWriter.AppendEvent(ctx, roomID, eventID, by, blob, now)
	}
	if w.left == -1 {
		close(w.stuck)
	}
	<-ctx.Done()
	return 0, 0, false, ctx.Err()
}

const labelsCall = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_card","arguments":{"title":"Whole","column":"To do","labels":["one","two"]}}}`

// TestMCPCallTime: a call that takes too long ends, says what it saved and gives its place back.
func TestMCPCallTime(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	s.writer = &stuckWriter{roomWriter: s.st, left: 2, stuck: make(chan struct{})} // the member and the card
	s.callTime = 300 * time.Millisecond
	text, failed := toolText(t, app.send(labelsCall))
	if !strings.Contains(text, errCallTooLong.Error()) || !failed || !strings.Contains(text, "Created card") {
		t.Errorf("%v %q", failed, text)
	}
	if payloads, _ := b.stored(t); len(payloads) != 3 {
		t.Errorf("%d events are stored, want 3", len(payloads))
	}
	free(t, s)

	// It ends between two events, too.
	w, done := b.open(t, app.id)
	<-w.until.Done()
	if _, err := w.Load(t.Context()); err == nil || err.Error() != errCallTooLong.Error() {
		t.Errorf("Load after the time is over: %v", err)
	}
	done()
}

// TestMCPServerStops: a call that waits ends at once when the server stops, and one that has its board
// gets a moment to finish.
func TestMCPServerStops(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	s.memoryWait = time.Minute
	s.callTime = time.Minute
	s.stopGrace = 700 * time.Millisecond
	stuck := &stuckWriter{roomWriter: s.st, left: 2, stuck: make(chan struct{})}
	s.writer = stuck
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.runListener = func(string, string) (net.Listener, error) { return ln, nil }
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	over := make(chan error, 1)
	go func() { over <- s.Run(ctx) }()
	type result struct {
		text string
		at   time.Time
	}
	call := func(message string) chan result {
		out := make(chan result, 1)
		go func() {
			c, err := net.Dial("tcp", ln.Addr().String())
			if err != nil {
				out <- result{text: err.Error()}
				return
			}
			defer func() { _ = c.Close() }()
			_, _ = io.WriteString(c, app.raw(message))
			res, err := http.ReadResponse(bufio.NewReader(c), nil)
			if err != nil {
				out <- result{text: err.Error()}
				return
			}
			body, _ := io.ReadAll(res.Body)
			out <- result{string(body), time.Now()}
		}()
		return out
	}
	works := call(labelsCall)
	<-stuck.stuck
	waits := call(boardCall)
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	stop()
	for name, c := range map[string]struct {
		got      result
		min, max time.Duration
	}{
		"the call that waits": {<-waits, 0, 500 * time.Millisecond},
		"the call that works": {<-works, 700 * time.Millisecond, 5 * time.Second},
	} {
		if d := c.got.at.Sub(start); !strings.Contains(c.got.text, errServerStops.Error()) || d < c.min || d > c.max {
			t.Errorf("%s ended after %v: %q", name, d, c.got.text)
		}
	}
	if err := <-over; err != nil {
		t.Errorf("Run: %v", err)
	}
	free(t, s)
}

// TestWebRoomSnapshotShare: making a snapshot takes memory from the share for snapshot uploads, and
// without any the change is saved and the snapshot comes later.
func TestWebRoomSnapshotShare(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	b.fill(t, mcp.SnapshotEvery)
	budget := s.snapshotBodies.budget
	if !budget.TryAcquire("", snapshotBodyMemory) {
		t.Fatal("the memory is not free")
	}
	w, done := b.open(t, connection)
	if _, err := w.Append(t.Context(), b.comment("card0000001", "hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.SnapshotInfo(t.Context(), b.entry.RoomID, 0); err == nil {
		t.Error("a snapshot was made without memory")
	}
	budget.Release("", snapshotBodyMemory)
	done()

	var during int64
	s.writer = snapshotSpy{s.st, func(blob string) { during = budget.Used() - bodyCost*int64(len(blob)) }}
	w, done = b.open(t, connection)
	if _, err := w.Append(t.Context(), b.comment("card9999999", "again")); err != nil {
		t.Fatal(err)
	}
	done()
	if _, err := s.st.SnapshotInfo(t.Context(), b.entry.RoomID, 0); err != nil || during != 0 {
		t.Errorf("with memory: %v, %d bytes too many were taken", err, during)
	}
	if strings.Contains(log.String(), "snapshot not written") {
		t.Error("the log complains about a snapshot")
	}
	free(t, s)

	// An upload that waits gets the memory when the snapshot is stored.
	release, ok := webSnapshots{w}.ReserveSnapshot(8 << 20)
	if !ok || budget.Used() != snapshotBodyMemory {
		t.Fatalf("%v, %d bytes", ok, budget.Used())
	}
	time.AfterFunc(100*time.Millisecond, release)
	body := fmt.Sprintf(`{"upToSeq":%d,"blob":%q,"formatVersion":%d}`, mcp.SnapshotEvery+2, sealTestBlob(t, b.entry.RoomID)+strings.Repeat("A", 40_000), s.formatVersion)
	rec := doReq(t, s, "PUT", "/api/v1/rooms/"+b.entry.RoomID+"/snapshot", []byte(body), bearer(b.secrets[store.RoleOwner]))
	if rec.Code != http.StatusNoContent && rec.Code != http.StatusConflict {
		t.Errorf("an upload that waits: %d %s", rec.Code, rec.Body.String())
	}
	free(t, s)
}

// snapshotSpy looks at the server while a snapshot is stored.
type snapshotSpy struct {
	roomWriter
	look func(blob string)
}

func (w snapshotSpy) PutSnapshot(ctx context.Context, roomID string, by store.Credential, upToSeq int64, blob string, formatVersion int, now int64) (bool, error) {
	w.look(blob)
	return w.roomWriter.PutSnapshot(ctx, roomID, by, upToSeq, blob, formatVersion, now)
}
