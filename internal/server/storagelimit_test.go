package server

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// dataFiles is the size of all data files of the server on the disk.
func dataFiles(t *testing.T, s *Server) int64 {
	t.Helper()
	var n int64
	for _, pattern := range []string{"rooms/*.db*", "instance.db*"} {
		paths, err := filepath.Glob(filepath.Join(s.cfg.DataDir, pattern))
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range paths {
			info, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			n += info.Size()
		}
	}
	return n
}

// postBlob sends an event with a blob of the given length, at least 40.
func postBlob(t *testing.T, s *Server, roomID, auth string, length int) int {
	t.Helper()
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	blob := sealTestBlob(t, roomID)[:40] + strings.Repeat("A", length-40)
	return doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", []byte(`{"id":"`+id+`","blob":"`+blob+`"}`), auth).Code
}

// TestStorageLimitAtOnce: a new room and its first change count at once, so a server that is over its limit
// refuses the next change without a new look at the data folder. The clock stands still.
func TestStorageLimitAtOnce(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.MaxTotalStorage = 128 << 10 })
	roomID, secrets := newTestRoom(t, s)
	if n := dataFiles(t, s); n < s.cfg.MaxTotalStorage {
		t.Fatalf("the files have only %d bytes: this test shows nothing", n)
	}
	if code := postBlob(t, s, roomID, bearer(secrets[store.RoleEdit]), 1000); code != http.StatusInsufficientStorage {
		t.Errorf("a card on a full server: %d, want 507", code)
	}
}

// TestStorageLimitParallel: rooms that are written at the same time are over the limit by one request at most,
// and a room that is burned gives its space to the others at once. The clock stands still.
func TestStorageLimitParallel(t *testing.T) {
	const rooms, blob = 12, 60_000
	s, _ := newRecordServer(t, io.Discard, nil)
	ids, auths, owners := make([]string, rooms), make([]string, rooms), make([]string, rooms)
	for i := range ids {
		id, secrets := newTestRoom(t, s)
		ids[i], auths[i], owners[i] = id, bearer(secrets[store.RoleEdit]), bearer(secrets[store.RoleOwner])
	}
	full := func() int64 {
		var stored atomic.Int64
		var wg sync.WaitGroup
		for i := range ids {
			wg.Go(func() {
				for {
					switch code := postBlob(t, s, ids[i], auths[i], blob); code {
					case http.StatusCreated:
						stored.Add(1)
					case http.StatusInsufficientStorage, http.StatusNotFound:
						return
					default:
						t.Errorf("status %d", code)
						return
					}
				}
			})
		}
		wg.Wait()
		return stored.Load()
	}
	s.cfg.MaxTotalStorage = dataFiles(t, s) + 6<<20
	if n := full(); n < 30 {
		t.Errorf("only %d changes of %d bytes fit into 6 MB", n, blob)
	}
	most := s.cfg.MaxTotalStorage + growthOf(1, blob)
	if n := dataFiles(t, s); n > most {
		t.Errorf("the files have %d bytes, %d over the limit", n, n-s.cfg.MaxTotalStorage)
	}

	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+ids[0], nil, owners[0]); rec.Code != http.StatusNoContent {
		t.Fatalf("burn: %d", rec.Code)
	}
	if n := full(); n == 0 {
		t.Error("the space of a burned room is not free at once")
	}
	if n := dataFiles(t, s); n > most {
		t.Errorf("after the burn: %d over the limit", n-s.cfg.MaxTotalStorage)
	}
	// The files of closed rooms grow by what is still in the WAL. That counted already.
	if err := s.st.Close(); err != nil {
		t.Fatal(err)
	}
	if n := dataFiles(t, s); n > most {
		t.Errorf("after the end: %d over the limit", n-s.cfg.MaxTotalStorage)
	}
}

// meetingWriter lets a write wait a moment for others that write at the same time, and counts them.
type meetingWriter struct {
	roomWriter
	expected     int64
	patience     time.Duration
	inside, most atomic.Int64
	together     chan struct{} // closed when all are there
}

func (w *meetingWriter) AppendEvents(ctx context.Context, roomID string, cred store.Credential, evs []store.NewEvent, now int64) ([]store.AppendResult, error) {
	n := w.inside.Add(1)
	defer w.inside.Add(-1)
	for old := w.most.Load(); n > old && !w.most.CompareAndSwap(old, n); old = w.most.Load() {
	}
	if n == w.expected {
		close(w.together)
	}
	select {
	case <-w.together:
	case <-time.After(w.patience):
	}
	return w.roomWriter.AppendEvents(ctx, roomID, cred, evs, now)
}

// TestStorageLimitLastSpace: near the limit the requests write one after the other, and far from it together.
func TestStorageLimitLastSpace(t *testing.T) {
	const rooms = 4
	s, _ := newRecordServer(t, io.Discard, nil)
	ids, auths := make([]string, rooms), make([]string, rooms)
	for i := range ids {
		id, secrets := newTestRoom(t, s)
		ids[i], auths[i] = id, bearer(secrets[store.RoleEdit])
	}
	write := func(patience time.Duration) (stored, most int64) {
		w := &meetingWriter{roomWriter: s.st, expected: rooms, patience: patience, together: make(chan struct{})}
		s.writer = w
		var ok atomic.Int64
		var wg sync.WaitGroup
		for i := range ids {
			wg.Go(func() {
				if postBlob(t, s, ids[i], auths[i], 1000) == http.StatusCreated {
					ok.Add(1)
				}
			})
		}
		wg.Wait()
		return ok.Load(), w.most.Load()
	}
	if stored, most := write(20 * time.Second); stored != rooms || most != rooms {
		t.Errorf("with much space: %d stored, %d at once; want %d", stored, most, rooms)
	}
	used, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	s.cfg.MaxTotalStorage = used + 1
	// The others wait outside. A short patience can only miss a fault, never see one that is not there.
	if stored, most := write(50 * time.Millisecond); stored != 1 || most != 1 {
		t.Errorf("with one byte left: %d stored, %d at once; want 1", stored, most)
	}
}

// TestEveryWriteReserves: each request that makes the data grow holds that space while it writes. The write takes
// the time as its last step, so the clock can look at what is reserved then.
func TestEveryWriteReserves(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	var most int64
	s.now = func() time.Time {
		if s.storage.mu.TryLock() { // the cache itself asks for the time with the lock held
			most = max(most, s.storage.pending)
			s.storage.mu.Unlock()
		}
		return clock.now()
	}
	check := func(what string, want int64) {
		t.Helper()
		if most != want {
			t.Errorf("%s: %d bytes reserved, want %d", what, most, want)
		}
		if s.storage.pending != 0 {
			t.Errorf("%s: %d bytes are still reserved afterwards", what, s.storage.pending)
		}
		most = 0
	}
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	check("a room", 256<<10)

	const each = 2 * 64 << 10 // for the request and for its one thing
	if code := postBlob(t, s, roomID, bearer(owner), 1000); code != http.StatusCreated {
		t.Fatalf("event: %d", code)
	}
	check("an event", each+2*1000)

	name := sealed(t, 20)
	rec := sendJSON(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", bearer(owner),
		fields{"secretHash": hashOf(t), "kind": "local", "rights": "edit", "nameBlob": name})
	if rec.Code != http.StatusCreated {
		t.Fatalf("token: %d %s", rec.Code, rec.Body.String())
	}
	check("a token", each+2*int64(len(name)))

	for _, c := range []struct {
		path string
		body fields
	}{{aiPath, newAIConnection(t, roomID, owner)}, {listPath, newList(t, roomID, owner)}} {
		blobs := 0
		for _, name := range []string{"wrapped", "mine", "list"} {
			if blob, ok := c.body[name].(string); ok {
				blobs += len(blob)
			}
		}
		auth, _ := newAuth(t)
		wantVersion(t, c.path, sendJSON(t, s, "POST", c.path, auth, c.body), 201, 1)
		check(c.path, each+2*int64(blobs))
	}
}

// TestStorageLimitSmallBoards: two boards with little content do not fill the smallest server with their WAL
// files, which take about 4 MB each.
func TestStorageLimitSmallBoards(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.MaxTotalStorage = config.MinTotalStorage })
	var ids, auths [2]string
	for i := range ids {
		id, secrets := newTestRoom(t, s)
		ids[i], auths[i] = id, bearer(secrets[store.RoleEdit])
	}
	most := int64(0)
	for i := range 1200 {
		if code := postBlob(t, s, ids[i%2], auths[i%2], 400); code != http.StatusCreated {
			t.Fatalf("change %d: %d, with %d bytes", i+1, code, dataFiles(t, s))
		}
		most = max(most, dataFiles(t, s))
	}
	if most < s.cfg.MaxTotalStorage-1<<20 || most > s.cfg.MaxTotalStorage+growthOf(1, 400) {
		t.Errorf("the files had at most %d bytes, want about %d", most, s.cfg.MaxTotalStorage)
	}
}

// TestGrowthIsEnough: no request adds more to the data than it reserves.
func TestGrowthIsEnough(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.MaxRoomSize = 1 << 30 })
	last, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	check := func(what string, reserved int64) {
		t.Helper()
		now, err := s.storage.Get(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if now-last > reserved {
			t.Errorf("%s: %d bytes more, but only %d reserved", what, now-last, reserved)
		}
		last = now
	}
	roomID, secrets := newTestRoom(t, s)
	check("a room", roomGrowth)
	edit, owner := bearer(secrets[store.RoleEdit]), secrets[store.RoleOwner]
	rnd := rand.New(rand.NewPCG(1, 2))
	for i := range 30 {
		n, size := 1, 40+4*rnd.IntN(800)
		if i%4 == 0 {
			n = 1 + rnd.IntN(maxBatchEvents)
		}
		if i%10 == 0 {
			n, size = 1+rnd.IntN(60), eventBlobLimit
		}
		evs := testEvents(t, roomID, n)
		for j := range evs {
			evs[j].Blob = evs[j].Blob[:40] + strings.Repeat("A", size-40)
		}
		batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs...)))
		check(fmt.Sprintf("%d events of %d bytes", n, size), growthOf(n, int64(n*size)))
	}
	for i := range 5 {
		mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "edit")
		check("a token", growthOf(1, 0))
		auth, _ := newAuth(t)
		if rec := sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, owner)); rec.Code != http.StatusCreated {
			t.Fatalf("list %d: %d %s", i, rec.Code, rec.Body.String())
		}
		check("a list", growthOf(1, 4096))
	}
}

// TestSmallestLimits: a new board works with every limit at the smallest value that the server takes: with the
// longest names, a card, a token, an AI connection and a personal list, and then with many small changes.
func TestSmallestLimits(t *testing.T) {
	env := map[string]string{
		"KANISHED_MAX_ROOMS": "1", "KANISHED_ROOMS_PER_IP_PER_DAY": "1",
		"KANISHED_MAX_ROOM_SIZE":         strconv.Itoa(config.MinRoomSize),
		"KANISHED_MAX_TOTAL_STORAGE":     strconv.Itoa(config.MinTotalStorage),
		"KANISHED_MAX_CARDS_PER_ROOM":    "1",
		"KANISHED_MAX_COLUMNS_PER_BOARD": strconv.Itoa(config.MinColumnsPerBoard),
		"KANISHED_MAX_TOKENS_PER_ROOM":   "1", "KANISHED_MAX_RECORDS": "1",
	}
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) {
		small, err := config.Load(func(name string) string { return env[name] })
		if err != nil {
			t.Fatal(err)
		}
		small.DataDir, small.RateLimitLink, small.RateLimitAddress = c.DataDir, testRateLimit, testRateLimit
		*c = small
	})
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	// The first events of a board: its name with its columns, and the first member. Names of 100, 3 × 60 and 40
	// characters stay below 3000 bytes in a blob.
	for i := range 2 {
		if code := postBlob(t, s, roomID, bearer(owner), 3000); code != http.StatusCreated {
			t.Fatalf("first event %d: %d", i+1, code)
		}
	}
	mustToken(t, s, roomID, owner, "web", "edit")
	for path, body := range map[string]fields{aiPath: newAIConnection(t, roomID, owner), listPath: newList(t, roomID, owner)} {
		auth, _ := newAuth(t)
		wantVersion(t, path, sendJSON(t, s, "POST", path, auth, body), 201, 1)
	}
	for i := range 100 {
		if code := postBlob(t, s, roomID, bearer(owner), 400); code != http.StatusCreated {
			t.Fatalf("change %d of a small board: %d", i+1, code)
		}
	}

	// The storage of the server: the room takes more than it holds, because of its WAL.
	s, _ = newRecordServer(t, io.Discard, func(c *config.Config) { c.MaxTotalStorage = config.MinTotalStorage })
	roomID, secrets = newTestRoom(t, s)
	for i := range 400 {
		if code := postBlob(t, s, roomID, bearer(secrets[store.RoleEdit]), 400); code != http.StatusCreated {
			t.Fatalf("change %d on a small server: %d", i+1, code)
		}
	}
	if n := dataFiles(t, s); n < 4<<20 {
		t.Errorf("the files have only %d bytes, so the WAL was never full and this shows nothing", n)
	}
}

// TestRoomFullNamesTheSize: the message has the size as it was set, not a rounded one.
func TestRoomFullNamesTheSize(t *testing.T) {
	cfg := config.Default()
	cfg.MaxRoomSize = 1536 << 10
	s, _ := configuredServer(t, cfg)
	s.writer = brokenWriter{roomWriter: s.st, event: store.ErrRoomFull}
	roomID, secrets := newTestRoom(t, s)
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", eventBody(t, roomID, eventIDA), bearer(secrets[store.RoleEdit]))
	want := "This room has reached its size limit (1.5 MB). No more changes can be saved."
	if status, code, msg := errorBody(t, rec); status != 507 || code != "room_full" || msg != want {
		t.Errorf("%d %s %q, want %q", status, code, msg, want)
	}
}
