package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/store"
)

const (
	webColumn  = "colTodo0001"
	webMember  = "memberAna01"
	webName    = "Quokka plans"
	connection = "Y29ubmVjdGlvbjEyMzQ1Ng"
	otherConn  = "Y29ubmVjdGlvbjY1NDMyMQ"
	thirdConn  = "Y29ubmVjdGlvbjk5OTk5OQ"
)

// webBoard is a room with real content and a web token, as an AI connection knows it.
type webBoard struct {
	s       *Server
	entry   ailist.Board
	secrets map[store.Role][]byte
}

func newWebBoard(t *testing.T, s *Server, rights string) *webBoard {
	t.Helper()
	roomID, secrets := newTestRoom(t, s)
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	tokenID, secret := mustToken(t, s, roomID, secrets[store.RoleOwner], "web", rights)
	b := &webBoard{s: s, secrets: secrets, entry: ailist.Board{RoomID: roomID, TokenID: tokenID, Secret: secret, Key: key, Name: webName}}
	b.post(t, events.TypeRoomCreated, `{"name":"`+webName+`","columns":[{"columnId":"`+webColumn+`","title":"To do","done":false}]}`)
	return b
}

// post stores one event as the owner does, through the HTTP API.
func (b *webBoard) post(t *testing.T, typ, data string) {
	t.Helper()
	blob, err := events.Encrypt(b.entry.Key, b.entry.RoomID, events.Payload{V: 1, Type: typ, By: webMember, At: 1, Data: json.RawMessage(data)})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(postEventRequest{ID: newEventID(t), Blob: blob})
	rec := doReq(t, b.s, "POST", "/api/v1/rooms/"+b.entry.RoomID+"/events", body, bearer(b.secrets[store.RoleOwner]))
	if rec.Code != http.StatusCreated {
		t.Fatalf("post %s: %d %s", typ, rec.Code, rec.Body.String())
	}
}

// cards stores cards number from to to, each with a description of size characters.
func (b *webBoard) cards(t *testing.T, from, to, size int) {
	t.Helper()
	for i := from; i <= to; i++ {
		b.post(t, events.TypeCardCreated, fmt.Sprintf(`{"cardId":"card%07d","columnId":%q,"title":"Card %d","after":null,"description":%q}`,
			i, webColumn, i, strings.Repeat("d", size)))
	}
}

// check authenticates the token of the board, as /mcp does for every call.
func (b *webBoard) check(ctx context.Context) (store.Credential, error) {
	return b.s.st.Authenticate(ctx, b.entry.RoomID, crypto.HashSecret(b.entry.Secret))
}

// open opens the board for one call; the call ends with the test at the latest.
func (b *webBoard) open(t *testing.T, connectionID string) (*webRoom, func()) {
	t.Helper()
	w, done, err := b.s.openBoard(t.Context(), connectionID, &b.entry, b.check)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(done)
	return w, done
}

// comment is a payload as a tool builds it for this board.
func (b *webBoard) comment(cardID, text string) events.Payload {
	return events.Payload{V: 1, Type: events.TypeCommentAdded, By: "tok_" + b.entry.TokenID, At: 2,
		Data: json.RawMessage(fmt.Sprintf(`{"cardId":%q,"commentId":"comment0001","text":%q}`, cardID, text))}
}

func newMCPServer(t *testing.T, w io.Writer) *Server {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	log := logging.New(w, "debug")
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return New(cfg, log, testWebFS(), st)
}

// free fails the test when a board place or memory of a call is still taken.
func free(t *testing.T, s *Server) {
	t.Helper()
	if n := s.boards.Used(); n != 0 {
		t.Errorf("%d board places are still taken", n)
	}
	if n := s.turns.Used(); n != 0 {
		t.Errorf("%d calls still count for their connection", n)
	}
	if n := s.waiting.Used(); n != 0 {
		t.Errorf("%d calls still count as waiting", n)
	}
	if n := s.loads.Used() + s.snapshotBodies.budget.Used(); n != 0 {
		t.Errorf("%d bytes of snapshot memory are still taken", n)
	}
	if n := s.answers.budget.Used(); n != 0 {
		t.Errorf("%d bytes of the memory for answers are still taken", n)
	}
}

func TestWebRoomReadsAndWrites(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 2, 10)
	sub := s.hub.Subscribe(b.entry.RoomID, "link:view")
	defer s.hub.Unsubscribe(sub)

	w, done := b.open(t, connection)
	if want := (mcp.Identity{RoomID: b.entry.RoomID, TokenID: b.entry.TokenID, Rights: "edit"}); w.identity() != want {
		t.Errorf("identity = %+v, want %+v", w.identity(), want)
	}
	st, err := w.Load(t.Context())
	if err != nil || st.Name != webName || len(st.Cards) != 2 || st.LastSeq != 3 {
		t.Fatalf("Load = %+v, %v", st, err)
	}
	if want := (events.Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20}); w.Limits() != want || st.Limits() != want {
		t.Errorf("limits = %+v, of the board %+v, want %+v", w.Limits(), st.Limits(), want)
	}
	if v, err := w.FormatVersion(t.Context()); err != nil || v != s.formatVersion {
		t.Errorf("FormatVersion = %d, %v; want %d", v, err, s.formatVersion)
	}
	if m, err := w.Info(t.Context()); err != nil || m.ID != b.entry.RoomID || m.LastSeq != 3 {
		t.Errorf("Info = %+v, %v", m, err)
	}

	seq, err := w.Append(t.Context(), b.comment("card0000001", "hello"))
	if err != nil || seq != 4 {
		t.Fatalf("Append = %d, %v; want 4", seq, err)
	}
	if applied, known := w.Applied(seq); !applied || !known {
		t.Errorf("Applied = %v, %v; want the comment on the board", applied, known)
	}
	// An event the reducer ignores is stored but has no effect.
	seq, err = w.Append(t.Context(), b.comment("card9999999", "nowhere"))
	if err != nil || seq != 5 {
		t.Fatalf("Append = %d, %v; want 5", seq, err)
	}
	if applied, known := w.Applied(seq); applied || !known {
		t.Errorf("Applied = %v, %v; want an event without effect", applied, known)
	}
	st, err = w.Load(t.Context())
	if err != nil || len(st.Cards["card0000001"].Comments) != 1 {
		t.Fatalf("Load after Append = %+v, %v", st, err)
	}
	done()
	free(t, s)

	// Open browsers got the event, and it reads like any other one.
	select {
	case m := <-sub.C():
		var env events.Envelope
		if err := json.Unmarshal(m.Data, &env); err != nil {
			t.Fatal(err)
		}
		p, err := events.Decrypt(b.entry.Key, b.entry.RoomID, env)
		if err != nil || m.Event != "event" || env.Seq != 4 || env.Actor != "token:"+b.entry.TokenID || p.By != "tok_"+b.entry.TokenID ||
			p.Type != events.TypeCommentAdded {
			t.Errorf("published event %s seq %d by %s / %s, %v", p.Type, env.Seq, env.Actor, p.By, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the event was not published")
	}
}

// TestOpenBoardIsActivity: opening a board counts for the room and for its token.
func TestOpenBoardIsActivity(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	clock := &fakeClock{t: time.UnixMilli(1_900_000_000_000)}
	s.now = clock.now
	b := newWebBoard(t, s, "read")
	clock.add(time.Hour)
	_, done := b.open(t, connection)
	done()
	m, err := s.st.Room(t.Context(), b.entry.RoomID)
	if err != nil || m.LastActivityAt != s.nowMillis() {
		t.Errorf("last activity %d, %v; want %d", m.LastActivityAt, err, s.nowMillis())
	}
	tokens, err := s.st.Tokens(t.Context(), b.entry.RoomID)
	if err != nil || len(tokens) != 1 || tokens[0].LastUsedAt != s.nowMillis() {
		t.Errorf("tokens %+v, %v; want a use at %d", tokens, err, s.nowMillis())
	}
}

func TestWebRoomReadsPages(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "read")
	b.cards(t, 1, 100, 19_000) // about 2.5 MB of blobs
	w, _ := b.open(t, connection)
	var after, last int64 = 0, 1
	pages := 0
	for ; after < last; pages++ {
		envs, lastSeq, err := w.Events(t.Context(), after, 1000)
		if err != nil || len(envs) == 0 {
			t.Fatalf("page after %d: %d events, %v", after, len(envs), err)
		}
		size := 0
		for _, env := range envs {
			size += len(env.Blob)
		}
		if size > eventsPageBytes {
			t.Errorf("page after %d has %d bytes, want at most %d", after, size, eventsPageBytes)
		}
		after, last = envs[len(envs)-1].Seq, lastSeq
	}
	if pages < 3 || last != 101 {
		t.Errorf("%d pages up to %d, want at least 3 up to 101", pages, last)
	}
	if st, err := w.Load(t.Context()); err != nil || len(st.Cards) != 100 {
		t.Fatalf("Load = %d cards, %v; want 100", len(st.Cards), err)
	}
}

// snapshot stores the present board as a snapshot, as a browser does, and returns its position.
func (b *webBoard) snapshot(t *testing.T) int64 {
	t.Helper()
	w, done := b.open(t, thirdConn)
	defer done()
	st, err := w.Load(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	plain, err := st.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(b.entry.Key, b.entry.RoomID, crypto.PurposeSnapshot, plain)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.s.storeSnapshot(t.Context(), b.entry.RoomID, editor(t, b.s, b.entry.RoomID, b.secrets), st.LastSeq, blob); err != nil {
		t.Fatal(err)
	}
	return st.LastSeq
}

func TestWebRoomSnapshotMemory(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "read")
	w, done := b.open(t, connection)
	if _, err := w.Snapshot(t.Context(), 0); !errors.Is(err, mcp.ErrNoSnapshot) {
		t.Fatalf("a room without a snapshot: %v, want mcp.ErrNoSnapshot", err)
	}
	b.cards(t, 1, 2, 10)
	first := b.snapshot(t)
	b.cards(t, 3, 4, 10)
	second := b.snapshot(t)
	b.cards(t, 5, 5, 10)

	for _, c := range []struct{ before, want int64 }{{0, second}, {second, first}} {
		snap, err := w.Snapshot(t.Context(), c.before)
		if err != nil || snap.UpToSeq != c.want || snap.FormatVersion != s.formatVersion || snap.Blob == "" {
			t.Errorf("Snapshot(%d) = up to %d, format %d, %v; want up to %d", c.before, snap.UpToSeq, snap.FormatVersion, err, c.want)
		}
	}
	if _, err := w.Snapshot(t.Context(), first); !errors.Is(err, mcp.ErrNoSnapshot) {
		t.Errorf("before the first snapshot: %v, want mcp.ErrNoSnapshot", err)
	}

	// Others read snapshots and hold the whole share: the call waits, then it says so.
	s.memoryWait = 50 * time.Millisecond
	if !s.loads.TryAcquire("", loadMemory) {
		t.Fatal("snapshot memory is still taken")
	}
	if _, err := w.Load(t.Context()); !errors.Is(err, errServerBusy) {
		t.Errorf("Load without memory: %v, want %v", err, errServerBusy)
	}
	s.memoryWait = 10 * time.Second
	time.AfterFunc(20*time.Millisecond, func() { s.loads.Release("", loadMemory) })
	st, err := w.Load(t.Context())
	if err != nil || len(st.Cards) != 5 {
		t.Fatalf("Load after the wait = %+v, %v; want 5 cards", st, err)
	}
	done()
	free(t, s)
}

// TestWebRoomSnapshotReplaced: a snapshot that was replaced between the two reads is read again.
func TestWebRoomSnapshotReplaced(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "read")
	gone := b.snapshot(t)
	w, _ := b.open(t, connection)
	info, err := s.st.SnapshotInfo(t.Context(), b.entry.RoomID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 3 { // only the three newest stay
		b.cards(t, i+1, i+1, 10)
		b.snapshot(t)
	}
	if _, err := w.loadSnapshot(t.Context(), info); !errors.Is(err, store.ErrNoSnapshot) {
		t.Errorf("read the snapshot up to %d: %v, want store.ErrNoSnapshot", gone, err)
	}
	if snap, err := w.Snapshot(t.Context(), 0); err != nil || snap.UpToSeq != gone+3 {
		t.Errorf("Snapshot = up to %d, %v; want up to %d", snap.UpToSeq, err, gone+3)
	}
	if n := s.loads.Used(); n != 0 {
		t.Errorf("%d bytes of snapshot memory are still taken", n)
	}
}

// fill renames the board until the room has n events, faster than over HTTP.
func (b *webBoard) fill(t *testing.T, n int64) {
	t.Helper()
	cred := editor(t, b.s, b.entry.RoomID, b.secrets)
	for {
		blob, err := events.Encrypt(b.entry.Key, b.entry.RoomID, events.Payload{V: 1, Type: events.TypeRoomRenamed, By: webMember, At: 1, Data: json.RawMessage(`{"name":"x"}`)})
		if err != nil {
			t.Fatal(err)
		}
		seq, _, _, err := b.s.st.AppendEvent(t.Context(), b.entry.RoomID, newEventID(t), cred, blob, 1)
		if err != nil {
			t.Fatal(err)
		}
		if seq >= n {
			return
		}
	}
}

func TestWebRoomWritesSnapshot(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	b.fill(t, mcp.SnapshotEvery-2)
	w, _ := b.open(t, connection)
	upTo := func() int64 {
		info, err := s.st.SnapshotInfo(t.Context(), b.entry.RoomID, 0)
		if err != nil && !errors.Is(err, store.ErrNoSnapshot) {
			t.Fatal(err)
		}
		return info.UpToSeq
	}
	for want := int64(mcp.SnapshotEvery - 1); want <= mcp.SnapshotEvery+1; want++ {
		p := b.comment("card0000001", "hello")
		p.Data = bytes.Replace(p.Data, []byte("comment0001"), fmt.Appendf(nil, "comment%04d", want), 1)
		if seq, err := w.Append(t.Context(), p); err != nil || seq != want {
			t.Fatalf("Append = %d, %v; want %d", seq, err, want)
		}
		snap := int64(0)
		if want >= mcp.SnapshotEvery {
			snap = mcp.SnapshotEvery // written once
		}
		if got := upTo(); got != snap {
			t.Fatalf("after event %d the snapshot is up to %d, want %d", want, got, snap)
		}
	}
	// A new call starts from that snapshot.
	next := b.s.newWebRoom(b.entry.RoomID, b.entry.Key, w.cred)
	defer next.close()
	if st, err := next.Load(t.Context()); err != nil || len(st.Cards["card0000001"].Comments) != 3 {
		t.Fatalf("Load from the snapshot = %+v, %v", st, err)
	}
	// Somebody else wrote a newer one: nothing to complain about.
	if err := (webSnapshots{w}).PutSnapshot(t.Context(), 5, sealTestBlob(t, b.entry.RoomID)); !errors.Is(err, mcp.ErrSnapshotConflict) {
		t.Errorf("an old snapshot: %v, want mcp.ErrSnapshotConflict", err)
	}
	if strings.Contains(log.String(), "snapshot not written") {
		t.Error("the log complains about a snapshot")
	}
}

// brokenWriter is a store whose writes of one kind fail.
type brokenWriter struct {
	roomWriter
	event, snapshot error
}

func (w brokenWriter) AppendEvents(ctx context.Context, roomID string, by store.Credential, evs []store.NewEvent, now int64) ([]store.AppendResult, error) {
	if w.event != nil {
		return nil, w.event
	}
	return w.roomWriter.AppendEvents(ctx, roomID, by, evs, now)
}

func (w brokenWriter) PutSnapshot(ctx context.Context, roomID string, by store.Credential, upToSeq int64, blob string, formatVersion int, now int64) (bool, error) {
	if w.snapshot != nil {
		return false, w.snapshot
	}
	return w.roomWriter.PutSnapshot(ctx, roomID, by, upToSeq, blob, formatVersion, now)
}

// TestWebRoomSnapshotFails: the change is saved, so the tool succeeds.
func TestWebRoomSnapshotFails(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	b.fill(t, mcp.SnapshotEvery)
	s.writer = brokenWriter{roomWriter: s.st, snapshot: store.ErrStorageFull}
	w, _ := b.open(t, connection)
	seq, err := w.Append(t.Context(), b.comment("card0000001", "hello"))
	if err != nil {
		t.Fatal(err)
	}
	if applied, known := w.Applied(seq); !applied || !known {
		t.Errorf("Applied = %v, %v; want the comment on the board", applied, known)
	}
	if !strings.Contains(log.String(), "snapshot not written") {
		t.Error("the failure is not in the log")
	}
}

// TestWebRoomToolErrors: every error is a sentence for a person who uses a web AI app.
func TestWebRoomToolErrors(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	w := s.newWebRoom(eventIDA, crypto.Key{}, store.Credential{})
	other := &mcp.ToolError{Msg: "Another sentence."}
	disk := errors.New("disk I/O error")
	cases := []struct {
		name string
		ctx  context.Context
		err  error
		want error
		logs bool
	}{
		{"key of another room", t.Context(), mcp.ErrWrongKey, errBoardUnread, false},
		{"newer format", t.Context(), mcp.ErrOutdated, errBoardNewer, false},
		{"sentence of the tools", t.Context(), fmt.Errorf("load: %w", other), other, false},
		{"room is gone", t.Context(), store.ErrRoomNotFound, mcp.ErrRoomNotFound, false},
		{"token was revoked", t.Context(), store.ErrUnauthorized, mcp.ErrTokenInvalid, false},
		{"rights were lowered", t.Context(), store.ErrForbidden, errReadOnlyNow, false},
		{"server stops", t.Context(), store.ErrClosed, errServerStops, false},
		{"no memory", t.Context(), errBusy, errServerBusy, false},
		{"no memory for a call that ended", ended, errBusy, errCallStopped, false},
		{"call ended", ended, fmt.Errorf("read events: %w", context.Canceled), errCallStopped, false},
		{"unexpected", t.Context(), disk, errBoardFailed, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			before := len(log.String())
			got := w.toolError(c.ctx, c.err, errBoardFailed)
			if !errors.Is(got, c.want) {
				t.Errorf("got %v, want %v", got, c.want)
			}
			if logged := len(log.String()) > before; logged != c.logs {
				t.Errorf("logged = %v, want %v", logged, c.logs)
			}
		})
	}
	for _, c := range []struct {
		err  error
		code string
	}{{store.ErrRoomFull, "room_full"}, {store.ErrStorageFull, "storage_full"}} {
		var ae *mcp.APIError
		if got := w.toolError(t.Context(), c.err, errBoardFailed); !errors.As(got, &ae) || ae.Code != c.code || ae.Status != http.StatusInsufficientStorage {
			t.Errorf("%v became %v, want 507 %s", c.err, got, c.code)
		}
	}
	for _, err := range []error{errServerBusy, errServerStops, errCallStopped, errCallTooLong, errBoardFailed, errBoardUnread, errBoardNewer, errReadOnlyNow, errTextTooLarge} {
		for _, word := range []string{"this computer", "token", "key", "encrypt", "decrypt"} {
			if strings.Contains(err.Error(), word) {
				t.Errorf("%q speaks of %q", err, word)
			}
		}
	}
}

// TestWebRoomRefusedWrites: what a write meets when the room changed since the call began.
func TestWebRoomRefusedWrites(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	owner := func(b *webBoard, method string, body []byte) {
		t.Helper()
		rec := doReq(t, s, method, "/api/v1/rooms/"+b.entry.RoomID+"/tokens/"+b.entry.TokenID, body, bearer(b.secrets[store.RoleOwner]))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%s token: %d %s", method, rec.Code, rec.Body.String())
		}
	}
	cases := []struct {
		name   string
		change func(b *webBoard)
		want   error
		code   string
	}{
		{"rights lowered", func(b *webBoard) { owner(b, "PATCH", []byte(`{"rights":"read"}`)) }, errReadOnlyNow, ""},
		{"token revoked", func(b *webBoard) { owner(b, "DELETE", nil) }, mcp.ErrTokenInvalid, ""},
		{"room gone", func(b *webBoard) {
			if err := s.lifecycle.Burn(t.Context(), b.entry.RoomID); err != nil {
				t.Fatal(err)
			}
		}, mcp.ErrRoomNotFound, ""},
		{"disk fails", func(*webBoard) { s.writer = brokenWriter{roomWriter: s.st, event: errors.New("disk I/O error")} }, mcp.ErrUnconfirmed, ""},
		{"room full", func(*webBoard) { s.writer = brokenWriter{roomWriter: s.st, event: store.ErrRoomFull} }, nil, "room_full"},
		{"server full", func(*webBoard) { s.writer = s.st; fillStorage(s, clock) }, nil, "storage_full"}, // last: the server stays full
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s.writer = s.st
			b := newWebBoard(t, s, "edit")
			b.cards(t, 1, 1, 10)
			w, done := b.open(t, connection)
			if _, err := w.Load(t.Context()); err != nil {
				t.Fatal(err)
			}
			c.change(b)
			seq, err := w.Append(t.Context(), b.comment("card0000001", "hello"))
			var ae *mcp.APIError
			if seq != 0 || c.want != nil && !errors.Is(err, c.want) || c.code != "" && (!errors.As(err, &ae) || ae.Code != c.code) {
				t.Errorf("Append = %d, %v; want %v %s", seq, err, c.want, c.code)
			}
			if m, err := s.st.Room(t.Context(), b.entry.RoomID); err == nil && m.LastSeq != 2 {
				t.Errorf("the room has %d events, want 2", m.LastSeq)
			}
			done()
			free(t, s)
		})
	}
}

func TestWebRoomTextTooLarge(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "edit")
	w, _ := b.open(t, connection)
	// A description may have 20 000 characters, and each of these takes four bytes.
	p := events.Payload{V: 1, Type: events.TypeCardCreated, By: "tok_" + b.entry.TokenID, At: 2, Data: json.RawMessage(
		`{"cardId":"card0000001","columnId":"` + webColumn + `","title":"Card 1","after":null,"description":"` + strings.Repeat("\U0001F43E", 20_000) + `"}`)}
	if _, err := w.Append(t.Context(), p); !errors.Is(err, errTextTooLarge) {
		t.Errorf("Append = %v, want %v", err, errTextTooLarge)
	}
	if m, err := s.st.Room(t.Context(), b.entry.RoomID); err != nil || m.LastSeq != 1 {
		t.Errorf("the room has %d events, %v; want 1", m.LastSeq, err)
	}
}

// TestWebRoomWiped: after the call neither the room nor its Loader holds the key or the board.
func TestWebRoomWiped(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "edit")
	w, done := b.open(t, connection)
	if _, err := w.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	loader := w.loader
	if w.key != b.entry.Key {
		t.Fatal("the room of the call has another key")
	}
	done()
	done() // a second one changes nothing
	if w.key != (crypto.Key{}) || w.loader != nil {
		t.Error("the room still has its key or its board")
	}
	if _, err := loader.Refresh(t.Context()); err == nil {
		t.Error("the Loader still reads the board")
	}
	if b.entry.Key == (crypto.Key{}) {
		t.Error("the entry of the list was wiped, too: other calls of the request need it")
	}
	if _, err := w.Load(t.Context()); !errors.Is(err, errBoardFailed) {
		t.Errorf("Load after the call: %v", err)
	}
	if _, err := w.Append(t.Context(), b.comment("card0000001", "late")); !errors.Is(err, errBoardFailed) {
		t.Errorf("Append after the call: %v", err)
	}
	if _, known := w.Applied(1); known {
		t.Error("Applied after the call still knows an event")
	}
	free(t, s)
}

// TestServerHoldsNoRoomSecrets: no field of Server can keep a key or a board between two calls. The one
// exception is the store of codes, which TestCodesAreWiped looks at.
func TestServerHoldsNoRoomSecrets(t *testing.T) {
	banned := []reflect.Type{reflect.TypeFor[crypto.Key](), reflect.TypeFor[events.State](), reflect.TypeFor[mcp.Loader](),
		reflect.TypeFor[webRoom](), reflect.TypeFor[ailist.Board](), reflect.TypeFor[ailist.List](),
		reflect.TypeFor[mcpCall](), reflect.TypeFor[crypto.AIToken](), reflect.TypeFor[mcpBearer](), reflect.TypeFor[crypto.OAuthToken](),
		reflect.TypeFor[store.SignIn](), reflect.TypeFor[pendingCode]()}
	seen := map[reflect.Type]bool{reflect.TypeFor[codeStore](): true}
	var look func(typ reflect.Type, path string)
	look = func(typ reflect.Type, path string) {
		if seen[typ] {
			return
		}
		seen[typ] = true
		for _, b := range banned {
			if typ == b {
				t.Errorf("%s can hold a %s", path, typ)
				return
			}
		}
		switch typ.Kind() {
		case reflect.Pointer, reflect.Slice, reflect.Array, reflect.Chan:
			look(typ.Elem(), path)
		case reflect.Map:
			look(typ.Key(), path)
			look(typ.Elem(), path)
		case reflect.Struct:
			for f := range typ.Fields() {
				look(f.Type, path+"."+f.Name)
			}
		}
	}
	look(reflect.TypeFor[Server](), "Server")
	if len(seen) < 50 {
		t.Errorf("only %d types were looked at", len(seen))
	}
}

func TestBoardPlaces(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	a, b, c := newWebBoard(t, s, "read"), newWebBoard(t, s, "read"), newWebBoard(t, s, "read")
	tryOpen := func(b *webBoard, connectionID string) error {
		_, done, err := s.openBoard(t.Context(), connectionID, &b.entry, b.check)
		if err == nil {
			done()
		} else if done != nil {
			t.Error("an error and something to close")
		}
		return err
	}
	s.memoryWait = 50 * time.Millisecond
	_, doneA := a.open(t, connection)
	if err := tryOpen(b, connection); !errors.Is(err, errServerBusy) || err.Error() != "The server is busy. Try again in a moment." {
		t.Errorf("a second board of one connection: %v, want busy", err)
	}
	_, doneB := b.open(t, otherConn)
	if err := tryOpen(c, thirdConn); !errors.Is(err, errServerBusy) {
		t.Errorf("a third board of the server: %v, want busy", err)
	}

	// A call that waits gets the place of the next one that ends, also of another connection.
	s.memoryWait = 10 * time.Second
	for _, step := range []struct {
		board *webBoard
		conn  string
		end   func()
	}{{c, thirdConn, doneA}, {b, otherConn, doneB}} {
		got := make(chan error, 1)
		go func() { got <- tryOpen(step.board, step.conn) }()
		select {
		case err := <-got:
			t.Fatalf("the call did not wait: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
		step.end()
		step.end() // giving a place back twice frees one place
		if err := <-got; err != nil {
			t.Errorf("after the wait: %v", err)
		}
		if step.board == c {
			if n := s.boards.Used(); n != 1 {
				t.Errorf("%d places are taken, want 1", n)
			}
			// Both places of the server are taken again for the second step.
			_, done := a.open(t, thirdConn)
			defer done()
		}
	}
}

// TestBoardPlaceGivenBack: whatever ends a call, its place is free afterwards.
func TestBoardPlaceGivenBack(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "edit")
	closed := mcp.ErrBoardClosed
	if w, done, err := s.openBoard(t.Context(), connection, &b.entry, func(context.Context) (store.Credential, error) {
		if s.boards.Used() != 1 {
			t.Error("the check runs without a place")
		}
		return store.Credential{}, closed
	}); !errors.Is(err, closed) || w != nil || done != nil {
		t.Errorf("a check that fails: %v, %v", w, err)
	}
	free(t, s)

	func() {
		defer func() {
			if recover() == nil {
				t.Error("the panic of the check did not get through")
			}
		}()
		_, _, _ = s.openBoard(t.Context(), connection, &b.entry, func(context.Context) (store.Credential, error) { panic("boom") })
	}()
	free(t, s)

	// Cancelled before it asks, and while it waits.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	never := func(context.Context) (store.Credential, error) {
		t.Error("a cancelled call opened a board")
		return store.Credential{}, closed
	}
	if _, _, err := s.openBoard(ctx, connection, &b.entry, never); !errors.Is(err, errCallStopped) {
		t.Errorf("a cancelled call: %v", err)
	}
	free(t, s)
	_, done := b.open(t, connection)
	ctx, cancel = context.WithCancel(t.Context())
	time.AfterFunc(20*time.Millisecond, cancel)
	start := time.Now()
	if _, _, err := s.openBoard(ctx, connection, &b.entry, never); !errors.Is(err, errCallStopped) {
		t.Errorf("a call that is cancelled while it waits: %v", err)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("it went on waiting for %v", d)
	}
	done()
	free(t, s)
}

// TestToolCallsGiveBackPlaces runs the tools of internal/mcp over real rooms: a good call, one that
// fails, one that panics in the store and one of a board with a wrong key.
func TestToolCallsGiveBackPlaces(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	list := &mcp.BoardList{
		Entries: []mcp.BoardEntry{{ID: b.entry.RoomID, Name: b.entry.Name}},
		Open: func(ctx context.Context, _ mcp.BoardEntry) (mcp.RoomClient, mcp.Identity, func(), error) {
			w, done, err := s.openBoard(ctx, connection, &b.entry, b.check)
			if err != nil {
				return nil, mcp.Identity{}, nil, err
			}
			return w, w.identity(), done, nil
		},
	}
	srv := mcp.NewBoardsServer(list, mcp.Options{Version: "test", Logger: s.log})
	serverSide, clientSide := mcpsdk.NewInMemoryTransports()
	ss, err := srv.Connect(t.Context(), serverSide, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ss.Close() }()
	cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(t.Context(), clientSide, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cs.Close() }()
	call := func(tool string, args map[string]any) (string, bool) {
		t.Helper()
		res, err := cs.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: tool, Arguments: args})
		if err != nil {
			t.Fatal(err)
		}
		free(t, s)
		return res.Content[0].(*mcpsdk.TextContent).Text, res.IsError
	}
	line := "Board: **" + webName + "** (`" + b.entry.RoomID + "`)\n\n"

	if text, failed := call("get_board", nil); failed || !strings.HasPrefix(text, line) || !strings.Contains(text, "Card 1") {
		t.Errorf("get_board: %v %q", failed, text)
	}
	comment := map[string]any{"cardId": "card0000001", "text": "hello"}
	if text, failed := call("add_comment", comment); failed {
		t.Errorf("add_comment: %q", text)
	}
	if text, failed := call("get_card", map[string]any{"cardId": "card9999999"}); !failed {
		t.Errorf("get_card of no card: %q", text)
	}
	s.writer = panicWriter{s.st}
	if text, failed := call("add_comment", comment); !failed || !strings.Contains(text, "Internal error") {
		t.Errorf("a panic in the store: %v %q", failed, text)
	}
	s.writer = s.st
	if text, failed := call("add_comment", comment); failed {
		t.Errorf("add_comment after a panic: %q", text)
	}
	right := b.entry.Key
	b.entry.Key[0] ^= 1
	if text, failed := call("get_board", nil); !failed || text != line+errBoardUnread.Error() {
		t.Errorf("get_board with a wrong key: %v %q", failed, text)
	}
	b.entry.Key = right
	if err := s.lifecycle.Burn(t.Context(), b.entry.RoomID); err != nil {
		t.Fatal(err)
	}
	for _, word := range []string{webName, "Card 1", "hello", crypto.B64U(right[:]), crypto.B64U(b.entry.Secret)} {
		if strings.Contains(log.String(), word) {
			t.Errorf("the log holds %q", word)
		}
	}
}

// panicWriter is a store with a bug.
type panicWriter struct{ roomWriter }

func (panicWriter) AppendEvents(context.Context, string, store.Credential, []store.NewEvent, int64) ([]store.AppendResult, error) {
	panic("boom")
}

// TestUnreadableEventsLogOnce: junk in a room is one line in the log for a call, not one per event.
func TestUnreadableEventsLogOnce(t *testing.T) {
	var log syncBuffer
	s := newMCPServer(t, &log)
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	fillRoom(t, s, b.entry.RoomID, b.secrets, 30, 100)
	w, _ := b.open(t, connection)
	for range 3 {
		if _, err := w.Load(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := strings.Count(log.String(), "unreadable"); n != 1 {
		t.Errorf("%d lines about unreadable events, want 1", n)
	}
}

// TestWebRoomNeverLogged: a room that ends up in a log line by mistake shows nothing.
func TestWebRoomNeverLogged(t *testing.T) {
	var buf bytes.Buffer
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("room", "value", &webRoom{key: key, roomID: eventIDA})
	if !strings.Contains(buf.String(), `"value":"[redacted]"`) {
		t.Errorf("log line %s", buf.String())
	}
}

// TestBoardsAtOnce runs many calls of several connections at the same time.
func TestBoardsAtOnce(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	s.memoryWait = time.Minute
	b := newWebBoard(t, s, "edit")
	b.cards(t, 1, 1, 10)
	conns := []string{connection, otherConn, thirdConn}
	var open, most atomic.Int64
	perConn := map[string]*atomic.Int64{connection: {}, otherConn: {}, thirdConn: {}}
	var wg sync.WaitGroup
	const calls = 24 // 8 of each connection: so many may wait
	for i := range calls {
		wg.Go(func() {
			conn := conns[i%len(conns)]
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if i%5 == 4 { // these end while they wait or run
				time.AfterFunc(time.Duration(rand.IntN(5))*time.Millisecond, cancel)
			}
			w, done, err := s.openBoard(ctx, conn, &b.entry, b.check)
			if err != nil {
				if ctx.Err() == nil {
					t.Errorf("open: %v", err)
				}
				return
			}
			n := open.Add(1)
			for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
			}
			if n > maxOpenBoards || perConn[conn].Add(1) > maxOpenBoardsPerConnection {
				t.Error("too many boards are open")
			}
			p := b.comment("card0000001", "hello")
			p.Data = bytes.Replace(p.Data, []byte("comment0001"), fmt.Appendf(nil, "comment%04d", i), 1)
			if _, err := w.Append(ctx, p); err != nil && ctx.Err() == nil {
				t.Errorf("append: %v", err)
			}
			perConn[conn].Add(-1)
			open.Add(-1)
			done()
		})
	}
	wg.Wait()
	free(t, s)
	if most.Load() != maxOpenBoards {
		t.Errorf("at most %d boards were open at once, want %d", most.Load(), maxOpenBoards)
	}
}

// TestAppendEventShared: the rules of POST …/events hold for whoever calls appendEvent.
func TestAppendEventShared(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	cred := editor(t, s, roomID, secrets)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	blob := sealTestBlob(t, roomID)
	cached, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	seq, ts, existed, err := s.appendEvent(t.Context(), roomID, cred, eventIDA, blob)
	if err != nil || seq != 1 || ts != s.nowMillis() || existed {
		t.Fatalf("new event = %d, %d, %v, %v", seq, ts, existed, err)
	}
	if now, err := s.storage.Get(t.Context()); err != nil || now < cached+int64(len(blob)) || now > cached+growthOf(1, int64(len(blob))) {
		t.Errorf("counted storage grew by %d, %v; want at least %d", now-cached, err, len(blob))
	}
	retry := func(what string) {
		t.Helper()
		clock.add(2 * time.Minute)
		again, ts2, existed, err := s.appendEvent(t.Context(), roomID, cred, eventIDA, blob)
		if err != nil || again != 1 || ts2 != ts || !existed {
			t.Errorf("%s = %d, %d, %v, %v; want the stored event", what, again, ts2, existed, err)
		}
		if m, err := s.st.Room(t.Context(), roomID); err != nil || m.LastActivityAt != s.nowMillis() || m.LastSeq != 1 {
			t.Errorf("%s: room %+v, %v; want activity now and one event", what, m, err)
		}
	}
	retry("retry")
	if n := len(sub.C()); n != 1 {
		t.Errorf("%d messages were published, want 1", n)
	}
	fillStorage(s, clock)
	retry("retry on a full server")
	if _, _, _, err := s.appendEvent(t.Context(), roomID, cred, eventIDB, blob); !errors.Is(err, store.ErrStorageFull) {
		t.Errorf("new event on a full server: %v, want store.ErrStorageFull", err)
	}
	if n := len(sub.C()); n != 1 {
		t.Errorf("%d messages were published, want 1", n)
	}
}

// TestWebRoomRevokedAgents: every read of the board finds out anew which agents are revoked.
func TestWebRoomRevokedAgents(t *testing.T) {
	s := newMCPServer(t, io.Discard)
	b := newWebBoard(t, s, "edit")
	other, _ := mustToken(t, s, b.entry.RoomID, b.secrets[store.RoleOwner], "local", "edit")
	for _, id := range []string{b.entry.TokenID, other} {
		b.post(t, events.TypeMemberJoined, `{"memberId":"tok_`+id+`","name":"Agent","kind":"agent"}`)
	}
	w, _ := b.open(t, connection)
	if _, err := w.Load(t.Context()); err != nil || len(w.Revoked()) != 0 {
		t.Fatalf("both are active: %v, revoked %v", err, w.Revoked())
	}
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+b.entry.RoomID+"/tokens/"+other, nil, bearer(b.secrets[store.RoleOwner])); rec.Code != http.StatusNoContent {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if _, err := w.Load(t.Context()); err != nil || len(w.Revoked()) != 1 || !w.Revoked()["tok_"+other] {
		t.Fatalf("after the revoke: %v, revoked %v", err, w.Revoked())
	}
}
