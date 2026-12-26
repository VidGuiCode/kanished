package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// infoOf reads the room info or the answer of a PATCH.
func infoOf(t *testing.T, rec *httptest.ResponseRecorder) roomInfoResponse {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var info roomInfoResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	return info
}

func TestRoomInfoExpiresAt(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, func(c *config.Config) { c.UnusedRoomTTL = 6 * time.Hour })
	roomID, secrets := newTestRoom(t, s)
	clock.add(time.Hour)
	now := clock.now().UnixMilli()
	get := func() roomInfoResponse {
		return infoOf(t, doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleView])))
	}
	fillRoom(t, s, roomID, secrets, 2, 100) // what the web app stores when it makes a room
	if info := get(); info.LastActivityAt != now || info.ExpiresAt != now+6*3_600_000 || info.InactivityDays != 30 {
		t.Errorf("unused room: %+v, want 6 hours after %d", info, now)
	}
	fillRoom(t, s, roomID, secrets, 1, 100)
	if info := get(); info.LastActivityAt != now || info.ExpiresAt != now+30*86_400_000 {
		t.Errorf("used room: %+v, want 30 days after %d", info, now)
	}
}

func TestPatchRoomInactivity(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	clock.add(2 * time.Hour)
	now := clock.now().UnixMilli()
	path := "/api/v1/rooms/" + roomID
	patch := func(path, body string, role store.Role) *httptest.ResponseRecorder {
		return doReq(t, s, "PATCH", path, []byte(body), bearer(secrets[role]))
	}
	info := infoOf(t, patch(path, `{"inactivityDays":90}`, store.RoleOwner))
	if info.InactivityDays != 90 || info.LastActivityAt != now || info.ExpiresAt != now+90*86_400_000 ||
		info.RoomID != roomID || info.Role != "owner" || info.LinkVersions == nil {
		t.Errorf("answer: %+v; want the room info with 90 days after %d, the time of the change", info, now)
	}
	_, editToken := mustToken(t, s, roomID, secrets[store.RoleOwner], "local", "edit")
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"join link": patch(path, `{"inactivityDays":7}`, store.RoleEdit),
		"view link": patch(path, `{"inactivityDays":7}`, store.RoleView),
		"API token": doReq(t, s, "PATCH", path, []byte(`{"inactivityDays":7}`), bearer(editToken)),
	} {
		wantError(t, name, rec, 403, "forbidden")
	}
	for _, body := range []string{`{}`, `{"inactivityDays":45}`, `{"inactivityDays":0}`, `{"inactivityDays":-7}`, `{"inactivityDays":null}`,
		`{"inactivityDays":"30"}`, `{"inactivityDays":7.5}`, `{"inactivityDays":[7]}`, `{"inactivityDays":99999999999999999999}`} {
		if msg := wantError(t, body, patch(path, body, store.RoleOwner), 400, "bad_request"); msg != "inactivityDays must be 7, 30, 90 or 180" {
			t.Errorf("%s: %q", body, msg)
		}
	}
	for _, body := range []string{``, `{`, `{"inactivityDays":7}x`, `{"inactivityDays":7,"days":7}`} {
		wantError(t, body, patch(path, body, store.RoleOwner), 400, "bad_request")
	}
	wantError(t, "unknown room", patch("/api/v1/rooms/"+strings.Repeat("A", 22), `{"inactivityDays":7}`, store.RoleOwner), 404, "room_not_found")
	if info := infoOf(t, doReq(t, s, "GET", path, nil, bearer(secrets[store.RoleView]))); info.InactivityDays != 90 {
		t.Errorf("after refused changes: %d days, want 90", info.InactivityDays)
	}
}

func TestPatchRoomPublishesRoomEvent(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	now := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return now }
	fillRoom(t, s, roomID, secrets, 3, 100)
	s.touch(t.Context(), roomID)
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "3")
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream subscribed")
	infoOf(t, doReq(t, s, "PATCH", "/api/v1/rooms/"+roomID, []byte(`{"inactivityDays":7}`), bearer(secrets[store.RoleOwner])))
	want := `{"expiresAt":1900604800000,"inactivityDays":7,"webConnectorActive":false,"webConnectorSince":null}`
	if m := c.nextEvent(t, 2*time.Second); m.event != "room" || m.data != want {
		t.Errorf("message %+v, want room %s", m, want)
	}
}

// leavingWriter ends the request right after the new timer is stored.
type leavingWriter struct {
	roomWriter
	leave func()
}

func (w leavingWriter) SetInactivity(ctx context.Context, roomID string, by store.Credential, days int, now int64) error {
	defer w.leave()
	return w.roomWriter.SetInactivity(ctx, roomID, by, days, now)
}

// TestPatchRoomCallerLeaves: the owner closes the page right after the change is stored, and the other boards
// hear of it all the same.
func TestPatchRoomCallerLeaves(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s.writer = leavingWriter{s.st, cancel}
	req := httptest.NewRequestWithContext(ctx, "PATCH", "/api/v1/rooms/"+roomID, strings.NewReader(`{"inactivityDays":7}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+bearer(secrets[store.RoleOwner]))
	s.Handler().ServeHTTP(httptest.NewRecorder(), req)
	select {
	case m := <-sub.C():
		if m.Event != "room" || !strings.Contains(string(m.Data), `"inactivityDays":7,`) {
			t.Errorf("message %s %s, want room with 7 days", m.Event, m.Data)
		}
	default:
		t.Error("the open board was not told of the new timer")
	}
}

// refusingWriter refuses a change of the timer.
type refusingWriter struct {
	roomWriter
	err error
}

func (w refusingWriter) SetInactivity(context.Context, string, store.Credential, int, int64) error {
	return w.err
}

// TestPatchRoomNotStored: a change that the store refuses is not answered as done, and no board hears of it.
func TestPatchRoomNotStored(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	for _, c := range []struct {
		writer roomWriter
		status int
		code   string
	}{
		{fullWriter{s.st}, 507, "storage_full"},
		{refusingWriter{s.st, store.ErrUnauthorized}, 401, "unauthorized"}, // the link was replaced while the body was on its way
		{refusingWriter{s.st, store.ErrRoomNotFound}, 404, "room_not_found"},
		{refusingWriter{s.st, errors.New("disk I/O error")}, 500, "internal"},
	} {
		s.writer = c.writer
		rec := doReq(t, s, "PATCH", "/api/v1/rooms/"+roomID, []byte(`{"inactivityDays":7}`), bearer(secrets[store.RoleOwner]))
		wantError(t, c.code, rec, c.status, c.code)
	}
	select {
	case m := <-sub.C():
		t.Errorf("the streams got %s", m.Event)
	default:
	}
}

// sweepingWriter runs a sweep right after an event is stored, before the server goes on.
type sweepingWriter struct {
	roomWriter
	sweep func()
}

func (w sweepingWriter) AppendEvents(ctx context.Context, roomID string, by store.Credential, evs []store.NewEvent, now int64) ([]store.AppendResult, error) {
	results, err := w.roomWriter.AppendEvents(ctx, roomID, by, evs, now)
	w.sweep()
	return results, err
}

// TestSweepAfterAnEvent: a room whose time was over stays when an event was stored in it, from that moment on.
func TestSweepAfterAnEvent(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	clock.add(31 * 24 * time.Hour)
	swept := false
	s.writer = sweepingWriter{s.st, func() {
		swept = true
		if checked, burned, err := s.newSweeper().SweepOnce(t.Context()); checked != 1 || burned != 0 || err != nil {
			t.Errorf("a sweep right after the event: %d checked, %d burned, %v", checked, burned, err)
		}
	}}
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, newEventID(t)), bearer(secrets[store.RoleEdit]))
	if rec.Code != 201 || !swept {
		t.Errorf("the event: %d %s, swept %t", rec.Code, rec.Body.String(), swept)
	}
	if _, err := s.st.Room(t.Context(), roomID); err != nil {
		t.Errorf("the room after the event was stored: %v", err)
	}
}

// TestTouchOnActivityOnly: exactly what PROTOCOL.md §6 lists starts the timer again. The calls of /mcp are in
// TestMCPActivity.
func TestTouchOnActivityOnly(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	base := "/api/v1/rooms/" + roomID
	owner := secrets[store.RoleOwner]
	webID, _ := mustToken(t, s, roomID, owner, "web", "read")
	blob := sealTestBlob(t, roomID)
	call := func(method, path, body string) func() int {
		return func() int { return doReq(t, s, method, base+path, []byte(body), bearer(owner)).Code }
	}
	event := `{"id":"` + newEventID(t) + `","blob":"` + blob + `"}`
	for _, c := range []struct {
		name     string
		call     func() int
		status   int
		activity bool
	}{
		{"room info", call("GET", "", ""), 200, true},
		{"new event", call("POST", "/events", event), 201, true},
		{"the same event again", call("POST", "/events", event), 200, true},
		{"new snapshot", call("PUT", "/snapshot", `{"upToSeq":2,"blob":"`+blob+`"}`), 204, true},
		{"new token", func() int { mustToken(t, s, roomID, owner, "local", "read"); return 0 }, 0, true},
		{"rights of a token", call("PATCH", "/tokens/"+webID, `{"rights":"edit"}`), 204, true},
		{"token revoked", call("DELETE", "/tokens/"+webID, ""), 204, true},
		{"timer changed", call("PATCH", "", `{"inactivityDays":7}`), 200, true},

		{"events", call("GET", "/events", ""), 200, false},
		{"snapshot", call("GET", "/snapshot", ""), 200, false},
		{"tokens", call("GET", "/tokens", ""), 200, false},
		{"presence", call("POST", "/presence", `{"blob":"`+blob+`"}`), 204, false},
		{"stream", func() int {
			_, conn := openStream(t, ts, roomID, owner, "")
			conn.nextEvent(t, 5*time.Second)
			return 0
		}, 0, false},
		{"link reset", call("POST", "/links/edit", `{"secretHash":"`+hashOf(t)+`","version":1}`), 204, false},
		{"refused timer", call("PATCH", "", `{"inactivityDays":8}`), 400, false},
		{"refused event", call("POST", "/events", `{"id":"x"}`), 400, false},
	} {
		before, err := s.lifecycle.Meta(t.Context(), roomID)
		if err != nil {
			t.Fatal(err)
		}
		clock.add(time.Hour)
		if status := c.call(); status != c.status {
			t.Errorf("%s: status %d, want %d", c.name, status, c.status)
		}
		want := before.LastActivityAt
		if c.activity {
			want = clock.now().UnixMilli()
		}
		if m, err := s.lifecycle.Meta(t.Context(), roomID); err != nil || m.LastActivityAt != want {
			t.Errorf("%s: last activity %d, %v; want %d", c.name, m.LastActivityAt, err, want)
		}
	}
	// On a full server the event that is stored already is still answered, and still counts.
	fillStorage(s, clock)
	if status := call("POST", "/events", event)(); status != 200 {
		t.Errorf("the same event on a full server: %d", status)
	}
	if m, err := s.lifecycle.Meta(t.Context(), roomID); err != nil || m.LastActivityAt != clock.now().UnixMilli() {
		t.Errorf("the same event on a full server: last activity %d, %v", m.LastActivityAt, err)
	}
}

// TestTouchErrors: a room that is gone needs no line in the log; any other error does.
func TestTouchErrors(t *testing.T) {
	log := &bytes.Buffer{}
	s := newTestServerWithLog(t, log)
	roomID, _ := newTestRoom(t, s)
	if err := s.lifecycle.Burn(t.Context(), roomID); err != nil {
		t.Fatal(err)
	}
	log.Reset()
	s.touch(t.Context(), roomID)
	if log.Len() != 0 {
		t.Errorf("log: %s", log)
	}
	if err := s.st.Close(); err != nil {
		t.Fatal(err)
	}
	s.touch(t.Context(), roomID)
	if !strings.Contains(log.String(), "touch room") {
		t.Errorf("log: %s", log)
	}
}

// wantBurned waits for the end of the stream; its last message has to say that the room is burned.
func (c *sseConn) wantBurned(t *testing.T) {
	t.Helper()
	select {
	case err := <-c.errs:
		if !errors.Is(err, io.EOF) {
			t.Errorf("end of the stream: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the stream does not end")
	}
	var last sseMsg // all messages were read before the end
	for len(c.msgs) > 0 {
		last = <-c.msgs
	}
	if last.event != "burned" || last.data != "{}" {
		t.Errorf("last message %+v, want burned {}", last)
	}
}

func TestStreamGetsBurned(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	var conns []*sseConn
	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		_, c := openStream(t, ts, roomID, secrets[role], "")
		conns = append(conns, c)
	}
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 3 }, "streams subscribed")
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("burn: %d", rec.Code)
	}
	for _, c := range conns {
		c.wantBurned(t)
	}
	waitFor(t, 2*time.Second, func() bool { return s.streams.Load() == 0 }, "the handlers ended")
	resp := getStream(t, ts, roomID, bearer(secrets[store.RoleView]), "")
	if status, code, _ := readErr(t, resp); status != 404 || code != "room_not_found" {
		t.Errorf("the next connection: %d %s", status, code)
	}
}

// TestRunSweeps: Run burns an expired room once the clock is trusted, not before, and not after the clock was
// set. When it returns, nothing uses the store any more.
func TestRunSweeps(t *testing.T) {
	log := &syncBuffer{}
	s, clock := newRecordServer(t, log, nil)
	if s.sweepEvery != room.DefaultSweepInterval || s.expireFirst != time.Hour {
		t.Errorf("a sweep every %s, the first after %s", s.sweepEvery, s.expireFirst)
	}
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	clock.add(31 * 24 * time.Hour)
	there := func() bool {
		_, err := s.st.Authenticate(t.Context(), roomID, crypto.HashSecret(secrets[store.RoleView]))
		return err == nil
	}
	s.expireFirst, s.sweepEvery = time.Hour, time.Millisecond
	s.startClock() // as Run does; its sweeps then find the clock in doubt
	for range 3 {
		if _, burned, err := s.newSweeper().SweepOnce(t.Context()); burned != 0 || err != nil || !there() {
			t.Fatalf("in the first hour: %d burned, %v", burned, err)
		}
	}
	s.expireFirst = 20 * time.Millisecond
	runServer(t, s)
	waitFor(t, 10*time.Second, func() bool { return !there() }, "the expired room is not burned")
	waitFor(t, 5*time.Second, func() bool { return strings.Contains(log.String(), `"msg":"sweep","checked":1,"expired":1,"failed":0`) }, "no line in the log")
	for line := range strings.Lines(log.String()) {
		if strings.Contains(line, `"msg":"sweep"`) && strings.Contains(line, roomID) {
			t.Errorf("a room id in %s", line)
		}
	}
}

// TestStreamBurnedWhileCatchingUp: a stream whose room goes while it reads the stored events says so too.
func TestStreamBurnedWhileCatchingUp(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, _ := newTestRoom(t, s)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	if err := s.st.DeleteRoom(t.Context(), roomID); err != nil { // the streams are not told yet
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	st := &stream{s: s, w: rec, rc: http.NewResponseController(rec), r: httptest.NewRequest("GET", "/", nil), roomID: roomID, sub: sub}
	if st.catchUp() {
		t.Error("the stream goes on")
	}
	if got := rec.Body.String(); got != "event: burned\ndata: {}\n\n" {
		t.Errorf("sent %q", got)
	}
}

// TestStreamStartsWithRoom: a page that had no stream while the owner changed the limit learns of it when its stream
// opens again (PROTOCOL.md §7): after the stored events and before the live ones. The stream is no room activity.
func TestStreamStartsWithRoom(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	now := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return now }
	fillRoom(t, s, roomID, secrets, 3, 100)
	infoOf(t, doReq(t, s, "PATCH", "/api/v1/rooms/"+roomID, []byte(`{"inactivityDays":7}`), bearer(secrets[store.RoleOwner])))
	now = now.Add(time.Hour)
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "2")
	want := `{"expiresAt":1900604800000,"inactivityDays":7,"webConnectorActive":false,"webConnectorSince":null}`
	select {
	case m := <-c.opening:
		if m != (sseMsg{event: "room", data: want}) {
			t.Errorf("message %+v, want room %s", m, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no room message at the start of the stream")
	}
	// The reader hands the messages on in their order, so the stored event must be there already.
	select {
	case m := <-c.msgs:
		if env := envOf(t, m); env.Seq != 3 {
			t.Errorf("seq %d before the room message, want 3", env.Seq)
		}
	default:
		t.Error("the room message came before the stored event")
	}
	c.expectNone(t, 50*time.Millisecond) // one message, and no second one without a change
}
