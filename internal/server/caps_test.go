package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// fakeClock is a settable clock for s.now; tests move it instead of sleeping.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// newCapServer is a test server with the given caps and a fake clock.
func newCapServer(t *testing.T, maxRooms int, maxStorage int64) (*Server, *fakeClock) {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	cfg.MaxRooms = maxRooms
	cfg.MaxTotalStorage = maxStorage
	log := slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := New(cfg, log, testWebFS(), st)
	clock := &fakeClock{t: time.UnixMilli(1_800_000_000_000)}
	s.now = clock.now
	return s, clock
}

// postRoom sends one POST /rooms with fresh hashes.
func postRoom(t *testing.T, s *Server) (int, string, string) {
	t.Helper()
	rec := doReq(t, s, "POST", "/api/v1/rooms", createBody(t, nil), "")
	if rec.Code == http.StatusCreated {
		return rec.Code, "", ""
	}
	_, code, msg := errorBody(t, rec)
	return rec.Code, code, msg
}

func TestCreateRoomCaps(t *testing.T) {
	t.Run("room count", func(t *testing.T) {
		s, _ := newCapServer(t, 2, config.Default().MaxTotalStorage)
		for i := 0; i < 2; i++ {
			if code, _, msg := postRoom(t, s); code != 201 {
				t.Fatalf("room %d: %d %s", i+1, code, msg)
			}
		}
		code, errCode, msg := postRoom(t, s)
		want := "This server has reached its limit of 2 rooms. Try again later or ask the server's operator."
		if code != 403 || errCode != "room_limit_reached" || msg != want {
			t.Errorf("third room: %d %s %q, want 403 room_limit_reached %q", code, errCode, msg, want)
		}
	})
	t.Run("total storage", func(t *testing.T) {
		s, clock := newCapServer(t, 500, 1) // 1 byte: the first room fills it
		if code, _, msg := postRoom(t, s); code != 201 {
			t.Fatalf("first room: %d %s", code, msg)
		}
		clock.add(storageCacheTTL) // the cached 0 bytes expire
		code, errCode, msg := postRoom(t, s)
		if code != 507 || errCode != "storage_full" || msg != storageFullCreateMessage {
			t.Errorf("second room: %d %s %q, want 507 storage_full %q", code, errCode, msg, storageFullCreateMessage)
		}
		if n, _ := s.st.CountRooms(context.Background()); n != 1 {
			t.Errorf("rooms on disk = %d, want 1", n)
		}
	})
	t.Run("the password check stays first", func(t *testing.T) {
		s, _ := newCapServer(t, 0, 1)
		s.cfg.CreatePassword = "pw"
		code, errCode, _ := postRoom(t, s)
		if code != 403 || errCode != "create_password_required" {
			t.Errorf("no password at the cap: %d %s, want 403 create_password_required", code, errCode)
		}
	})
}

func TestCreateRoomCountConcurrent(t *testing.T) {
	s, _ := newCapServer(t, 5, config.Default().MaxTotalStorage)
	bodies := make([][]byte, 20)
	for i := range bodies {
		bodies[i] = createBody(t, nil)
	}
	codes := make([]int, len(bodies))
	var wg sync.WaitGroup
	for i := range bodies {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = doReq(t, s, "POST", "/api/v1/rooms", bodies[i], "").Code
		}(i)
	}
	wg.Wait()
	created, refused := 0, 0
	for _, c := range codes {
		switch c {
		case 201:
			created++
		case 403:
			refused++
		default:
			t.Errorf("unexpected status %d", c)
		}
	}
	if created != 5 || refused != 15 {
		t.Errorf("created %d, refused %d; want 5 and 15", created, refused)
	}
	if n, _ := s.st.CountRooms(context.Background()); n != 5 {
		t.Errorf("rooms on disk = %d, want 5", n)
	}
}

// eventBody returns a POST /events body.
func eventBody(t *testing.T, roomID, id string) []byte {
	t.Helper()
	return []byte(`{"id":"` + id + `","blob":"` + sealTestBlob(t, roomID) + `"}`)
}

const (
	eventIDA = "EEEEEEEEEEEEEEEEEEEEEA"
	eventIDB = "FFFFFFFFFFFFFFFFFFFFFA"
)

// fillStorage sets the total-storage cap to 1 byte and lets the cached size expire.
func fillStorage(s *Server, clock *fakeClock) {
	s.cfg.MaxTotalStorage = 1
	clock.add(storageCacheTTL)
}

func TestAppendEventStorageFull(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), edit); rec.Code != 201 {
		t.Fatalf("first event: %d %s", rec.Code, rec.Body.String())
	}
	fillStorage(s, clock)
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDB), edit)
	if code, errCode, msg := errorBody(t, rec); code != 507 || errCode != "storage_full" || msg != storageFullEventMessage {
		t.Errorf("new event when full: %d %s %q, want 507 storage_full %q", code, errCode, msg, storageFullEventMessage)
	}
	// Reading still works.
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events?after=0", nil, edit); rec.Code != 200 {
		t.Errorf("events when full: %d", rec.Code)
	}
}

func TestAppendEventIdempotentWhenFull(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	body := eventBody(t, roomID, eventIDA)
	first := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit)
	if first.Code != 201 {
		t.Fatalf("first event: %d %s", first.Code, first.Body.String())
	}
	fillStorage(s, clock)
	retry := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit)
	if retry.Code != 200 {
		t.Fatalf("retry when full: %d %s, want 200", retry.Code, retry.Body.String())
	}
	var a, b postEventResponse
	if err := json.Unmarshal(first.Body.Bytes(), &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(retry.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if a != b {
		t.Errorf("retry answer %+v, want the first answer %+v", b, a)
	}
}

func TestSnapshotWhenStorageFull(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), edit); rec.Code != 201 {
		t.Fatalf("event: %d", rec.Code)
	}
	fillStorage(s, clock)
	put := []byte(`{"upToSeq":1,"blob":"` + sealTestBlob(t, roomID) + `","formatVersion":` + fmt.Sprint(s.formatVersion) + `}`)
	if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", put, edit); rec.Code != http.StatusNoContent {
		t.Errorf("snapshot when full: %d %s, want 204", rec.Code, rec.Body.String())
	}
}

// fullWriter is the store with every write failing as on a full disk.
type fullWriter struct{ *store.Store }

func (fullWriter) CreateRoom(context.Context, string, map[store.Role]string, int, int64) error {
	return fmt.Errorf("commit: %w", store.ErrStorageFull)
}

func (fullWriter) AppendEvent(context.Context, string, string, store.Credential, string, int64) (int64, int64, bool, error) {
	return 0, 0, false, fmt.Errorf("insert event: %w", store.ErrStorageFull)
}

func (fullWriter) PutSnapshot(context.Context, string, store.Credential, int64, string, int, int64) (bool, error) {
	return false, fmt.Errorf("write snapshot: %w", store.ErrStorageFull)
}

func (fullWriter) SetInactivity(context.Context, string, store.Credential, int, int64) error {
	return fmt.Errorf("set inactivity days: %w", store.ErrStorageFull)
}

func TestDiskFullIs507(t *testing.T) {
	s, _ := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	s.writer = fullWriter{s.st}

	code, errCode, msg := postRoom(t, s)
	if code != 507 || errCode != "storage_full" || msg != storageFullCreateMessage {
		t.Errorf("create on a full disk: %d %s %q", code, errCode, msg)
	}
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), edit)
	if code, errCode, msg := errorBody(t, rec); code != 507 || errCode != "storage_full" || msg != storageFullEventMessage {
		t.Errorf("event on a full disk: %d %s %q", code, errCode, msg)
	}
	put := []byte(`{"upToSeq":1,"blob":"` + sealTestBlob(t, roomID) + `"}`)
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", put, edit)
	if code, errCode, msg := errorBody(t, rec); code != 507 || errCode != "storage_full" || msg != storageFullMessage {
		t.Errorf("snapshot on a full disk: %d %s %q", code, errCode, msg)
	}
	// The server keeps serving.
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, edit); rec.Code != 200 {
		t.Errorf("room info after disk full: %d", rec.Code)
	}
	if rec := doReq(t, s, "GET", "/healthz", nil, ""); rec.Code != 200 {
		t.Errorf("healthz after disk full: %d", rec.Code)
	}
}

// TestStorageCheckUsesCache: an accepted event bumps the cached total size, so the cap holds
// between two measurements of the data folder.
func TestStorageCheckUsesCache(t *testing.T) {
	s, _ := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	before, err := s.storage.Get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), edit); rec.Code != 201 {
		t.Fatalf("event: %d", rec.Code)
	}
	after, err := s.storage.Get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if after <= before {
		t.Errorf("cached size %d → %d: an accepted event must bump it", before, after)
	}
}

// TestRepeatedSnapshotAddsNoStorage: a snapshot PUT at a position that is stored already writes
// nothing, so it must not count toward the total storage and block other rooms.
func TestRepeatedSnapshotAddsNoStorage(t *testing.T) {
	s, _ := newCapServer(t, 500, 8<<20)
	roomID, secrets := newTestRoom(t, s)
	other, otherSecrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), edit); rec.Code != 201 {
		t.Fatalf("event: %d", rec.Code)
	}
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(key, roomID, crypto.PurposeSnapshot, make([]byte, 1<<20))
	if err != nil {
		t.Fatal(err)
	}
	put := []byte(fmt.Sprintf(`{"upToSeq":1,"blob":%q}`, blob))
	for i := 0; i < 8; i++ {
		if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", put, edit); rec.Code != http.StatusNoContent {
			t.Fatalf("snapshot %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	cached, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if limit := int64(3 << 20); cached > limit {
		t.Errorf("cached total = %d bytes after one stored snapshot of %d, want at most %d", cached, len(blob), limit)
	}
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+other+"/events", eventBody(t, other, eventIDA), bearer(otherSecrets[store.RoleEdit]))
	if rec.Code != 201 {
		t.Errorf("event in another room: %d %s, want 201", rec.Code, rec.Body.String())
	}
}
