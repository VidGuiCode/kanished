package server

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

func configuredServer(t *testing.T, cfg config.Config) (*Server, *fakeClock) {
	t.Helper()
	log := slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))
	st, err := store.Open(t.TempDir(), log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	s := New(cfg, log, testWebFS(), st)
	clock := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	s.now = clock.now
	return s, clock
}

func TestDefaultLimitsApply(t *testing.T) {
	s, _ := configuredServer(t, config.Default())
	for i := 0; i < 10; i++ {
		if status, _, _ := postRoom(t, s); status != 201 {
			t.Fatalf("room %d: %d", i+1, status)
		}
	}
	if status, code, msg := postRoom(t, s); status != 429 || code != "rate_limited" || msg != "Too many rooms were created from your network today. Try again in 24 hours." {
		t.Fatalf("%d %s %s", status, code, msg)
	}
}

func TestCreateRoomLimits(t *testing.T) {
	cfg := config.Default()
	cfg.RoomsPerIPPerDay = 2
	cfg.CreatePassword = "test"
	s, clock := configuredServer(t, cfg)
	create := func(peer, password string, want int) *httptest.ResponseRecorder {
		t.Helper()
		body := createBody(t, map[string]any{"createPassword": password})
		rec := reqFrom(s, "POST", "/api/v1/rooms", peer, string(body))
		if rec.Code != want {
			t.Fatalf("got %d, want %d", rec.Code, want)
		}
		return rec
	}
	const peer = "192.0.2.1:42"
	create(peer, "wrong", 403)
	create(peer, "test", 201)
	s.cfg.MaxRooms = 1
	create(peer, "test", 403)
	s.cfg.MaxRooms = 20
	create(peer, "test", 201)
	clock.add(time.Hour + 500*time.Millisecond)
	rec := create(peer, "test", 429)
	if _, code, msg := errorBody(t, rec); code != "rate_limited" || rec.Header().Get("Retry-After") != "82800" || msg != "Too many rooms were created from your network today. Try again in 23 hours." {
		t.Fatal(code, msg, rec.Header())
	}
	create("192.0.2.2:50", "test", 201)
	clock.add(23 * time.Hour)
	create(peer, "test", 201)
	for d, want := range map[time.Duration]string{time.Hour: "1 hour", time.Second: "1 minute", 61 * time.Second: "2 minutes"} {
		if got := dailyWait(d); got != want {
			t.Errorf("%v: %s, want %s", d, got, want)
		}
	}
}

func TestAppendEventRoomFull(t *testing.T) {
	cfg := config.Default()
	cfg.MaxRoomSize = 1 << 20
	s, _ := configuredServer(t, cfg)
	room, secrets := newTestRoom(t, s)
	path := "/api/v1/rooms/" + room
	auth := bearer(secrets[store.RoleEdit])
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(key, room, crypto.PurposeEvent, bytes.Repeat([]byte("x"), 32000))
	if err != nil {
		t.Fatal(err)
	}
	var first []byte
	for i := 0; i < 40; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		body := []byte(fmt.Sprintf(`{"id":%q,"blob":%q}`, id, blob))
		rec := doReq(t, s, "POST", path+"/events", body, auth)
		if rec.Code == 201 {
			if i == 0 {
				first = body
			}
			continue
		}
		if status, code, msg := errorBody(t, rec); i == 0 || status != 507 || code != "room_full" || msg != "This room has reached its size limit (1 MB). No more changes can be saved." {
			t.Fatalf("event %d: %d %s %s", i, status, code, msg)
		}
		if got := doReq(t, s, "POST", path+"/events", first, auth).Code; got != 200 {
			t.Fatalf("retry: %d", got)
		}
		if got := doReq(t, s, "GET", path+"/events?after=0", nil, auth).Code; got != 200 {
			t.Fatalf("read: %d", got)
		}
		snapshot := []byte(fmt.Sprintf(`{"upToSeq":%d,"blob":%q,"formatVersion":%d}`, i, sealTestBlob(t, room), s.formatVersion))
		if got := doReq(t, s, "PUT", path+"/snapshot", snapshot, auth).Code; got != 204 {
			t.Fatalf("snapshot: %d", got)
		}
		return
	}
	t.Fatal("room never filled")
}

func TestCreateTokenLimit(t *testing.T) {
	cfg := config.Default()
	cfg.MaxTokensPerRoom = 2
	s, _ := configuredServer(t, cfg)
	room, secrets := newTestRoom(t, s)
	edit := secrets[store.RoleEdit]
	first, _ := mustToken(t, s, room, edit, "local", "read")
	mustToken(t, s, room, edit, "local", "read")
	rec, _, _ := postToken(t, s, room, edit, "local", "read")
	if status, code, msg := errorBody(t, rec); status != 403 || code != "token_limit_reached" || msg != "This room already has 2 API tokens. Revoke one to create another." {
		t.Fatal(status, code, msg)
	}
	if got := doReq(t, s, "DELETE", "/api/v1/rooms/"+room+"/tokens/"+first, nil, bearer(edit)).Code; got != 204 {
		t.Fatalf("revoke: %d", got)
	}
	mustToken(t, s, room, edit, "local", "read")
}
