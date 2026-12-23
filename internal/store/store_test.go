package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

const testRoomID = "AAAAAAAAAAAAAAAAAAAAAA"

// newTestStore opens a store in a temp dir. Its clock stands in January 1970, because many tests use
// small numbers as times and a web token from then would have ended by now.
func newTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(t.TempDir(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	st.SetClock(func() time.Time { return time.UnixMilli(1_000_000) })
	t.Cleanup(func() { _ = st.Close() })
	return st
}

// createTestRoom creates a room with three fresh secrets and returns their hashes.
func createTestRoom(t *testing.T, st *Store, roomID string) map[Role]string {
	t.Helper()
	ctx := context.Background()
	hashes := map[Role]string{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		s, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		hashes[role] = crypto.HashSecret(s)
	}
	if err := st.CreateRoom(ctx, roomID, hashes, 0, 1795770000000); err != nil {
		t.Fatal(err)
	}
	return hashes
}

// linkCred returns the room's current credential of a link role, as Authenticate returns it. For a
// room that cannot be opened it holds only the actor id.
func linkCred(st *Store, roomID string, role Role) Credential {
	cred := Credential{ID: linkActors[role], Role: role}
	r, err := st.acquire(context.Background(), roomID)
	if err != nil {
		return cred
	}
	defer st.release(r)
	// A missing row leaves the hash empty, which no write method accepts.
	_ = r.db.QueryRow(`SELECT hash, link_version FROM credentials WHERE id = ?`, cred.ID).Scan(&cred.hash, &cred.LinkVersion)
	return cred
}

func TestOpenCreatesRoomsDir(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	fi, err := os.Stat(filepath.Join(dir, "rooms"))
	if err != nil || !fi.IsDir() {
		t.Fatalf("rooms dir not created: %v", err)
	}
}

func TestCloseTwice(t *testing.T) {
	st, err := Open(t.TempDir(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := st.Close(); !errors.Is(err, ErrClosed) {
		t.Fatalf("second Close = %v, want ErrClosed", err)
	}
}

func TestClosedStoreReturnsErrClosed(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := st.Room(ctx, testRoomID); !errors.Is(err, ErrClosed) {
		t.Errorf("Room after Close = %v, want ErrClosed", err)
	}
	if err := st.CreateRoom(ctx, "AQIDBAUGBwgJCgsMDQ4PEA", map[Role]string{}, 0, 1); !errors.Is(err, ErrClosed) {
		t.Errorf("CreateRoom after Close = %v, want ErrClosed", err)
	}
}

func TestCreateRoom(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hashes := createTestRoom(t, st, testRoomID)

	// The file exists at <dataDir>/rooms/<id>.db with WAL, synchronous FULL, user_version 3.
	path := st.roomPath(testRoomID)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("room file missing: %v", err)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var journal string
	var syncMode, userVersion int
	if err := r.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journal); err != nil {
		t.Fatal(err)
	}
	if err := r.db.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&syncMode); err != nil {
		t.Fatal(err)
	}
	if err := r.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&userVersion); err != nil {
		t.Fatal(err)
	}
	if journal != "wal" {
		t.Errorf("journal_mode = %q, want wal", journal)
	}
	if syncMode != 2 {
		t.Errorf("synchronous = %d, want 2 (FULL)", syncMode)
	}
	if userVersion != 4 {
		t.Errorf("user_version = %d, want 4", userVersion)
	}

	// Room row and three credentials.
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.ID != testRoomID || m.CreatedAt != 1795770000000 || m.LastActivityAt != 1795770000000 ||
		m.InactivityDays != 30 || m.LastSeq != 0 || m.SizeBytes <= 0 {
		t.Errorf("RoomMeta = %+v", m)
	}
	for role, h := range hashes {
		cred, err := st.Authenticate(ctx, testRoomID, h)
		if err != nil {
			t.Fatalf("Authenticate(%s): %v", role, err)
		}
		if cred.Role != role || cred.ID != linkActors[role] {
			t.Errorf("credential = %+v, want role %s id %s", cred, role, linkActors[role])
		}
	}

	// Duplicate id → ErrRoomExists.
	if err := st.CreateRoom(ctx, testRoomID, hashes, 0, 1); !errors.Is(err, ErrRoomExists) {
		t.Errorf("duplicate CreateRoom = %v, want ErrRoomExists", err)
	}

	// Bad hashes → ErrBadInput and no file left behind.
	other := "AQIDBAUGBwgJCgsMDQ4PEA"
	bad := []map[Role]string{
		{RoleView: hashes[RoleView], RoleEdit: hashes[RoleEdit]},                                                // missing owner
		{RoleView: strings.ToUpper(hashes[RoleView]), RoleEdit: hashes[RoleEdit], RoleOwner: hashes[RoleOwner]}, // uppercase
		{RoleView: hashes[RoleView][:63], RoleEdit: hashes[RoleEdit], RoleOwner: hashes[RoleOwner]},             // 63 chars
		{RoleView: hashes[RoleView], RoleEdit: hashes[RoleView], RoleOwner: hashes[RoleOwner]},                  // two equal
	}
	for i, h := range bad {
		if err := st.CreateRoom(ctx, other, h, 0, 1); !errors.Is(err, ErrBadInput) {
			t.Errorf("bad hashes %d: %v, want ErrBadInput", i, err)
		}
	}
	if _, err := os.Stat(st.roomPath(other)); !os.IsNotExist(err) {
		t.Errorf("room file left behind after failed CreateRoom: %v", err)
	}

	// Invalid room id → ErrBadInput, no file.
	if err := st.CreateRoom(ctx, "../x", hashes, 0, 1); !errors.Is(err, ErrBadInput) {
		t.Errorf("invalid id: %v, want ErrBadInput", err)
	}
	if _, err := os.Stat(st.roomPath("../x")); err == nil {
		t.Error("file created for invalid id")
	}
}

func TestUnknownRoomCreatesNoFile(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	roomsDir := filepath.Join(st.dataDir, "rooms")
	before, err := os.ReadDir(roomsDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"../../etc/passwd", "AAAA", "AAAAAAAAAAAAAAAAAAAAA", "AQIDBAUGBwgJCgsMDQ4PEA"} {
		if _, err := st.Room(ctx, id); !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("Room(%q) = %v, want ErrRoomNotFound", id, err)
		}
		if _, err := st.Authenticate(ctx, id, strings.Repeat("a", 64)); !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("Authenticate(%q) = %v, want ErrRoomNotFound", id, err)
		}
		if _, _, _, err := st.AppendEvent(ctx, id, "AAAAAAAAAAAAAAAAAAAAAA", linkCred(st, id, RoleEdit), "blob", 1); !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("AppendEvent(%q) = %v, want ErrRoomNotFound", id, err)
		}
	}
	after, err := os.ReadDir(roomsDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(before) != len(after) {
		t.Errorf("rooms dir changed: %d → %d files", len(before), len(after))
	}
}

func TestAuthenticate(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	hashes := createTestRoom(t, st, testRoomID)

	for role, h := range hashes {
		cred, err := st.Authenticate(ctx, testRoomID, h)
		if err != nil {
			t.Fatalf("Authenticate(%s): %v", role, err)
		}
		if cred.Role != role {
			t.Errorf("role = %s, want %s", cred.Role, role)
		}
		// The envelope actor of each link role (PROTOCOL.md §4.1), written out here so the test
		// fails if linkActors changes unnoticed.
		wantID := map[Role]string{RoleView: "link:view", RoleEdit: "link:edit", RoleOwner: "link:owner"}[role]
		if cred.ID != wantID {
			t.Errorf("id = %q, want %q", cred.ID, wantID)
		}
		if cred.TokenID != "" || cred.Rights != "" || cred.Burn {
			t.Errorf("link credential has token fields set: %+v", cred)
		}
	}
	// Wrong, malformed and empty hashes → ErrUnauthorized.
	for _, h := range []string{strings.Repeat("b", 64), strings.Repeat("A", 64), "xyz", ""} {
		if _, err := st.Authenticate(ctx, testRoomID, h); !errors.Is(err, ErrUnauthorized) {
			t.Errorf("Authenticate(%q…) = %v, want ErrUnauthorized", h[:min(8, len(h))], err)
		}
	}
	// A revoked row is skipped.
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	h := crypto.HashSecret(secret)
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO credentials (id, hash, role, created_at, revoked) VALUES ('link:edit2', ?, 'edit', 1, 1)`, h); err != nil {
		t.Fatal(err)
	}
	st.release(r)
	if _, err := st.Authenticate(ctx, testRoomID, h); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("revoked credential authenticated: %v", err)
	}
}

func TestAppendEventOrder(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	for i := 1; i <= 10; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		seq, ts, existed, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), fmt.Sprintf("blob-%d", i), int64(1000+i))
		if err != nil {
			t.Fatal(err)
		}
		if seq != int64(i) || ts != int64(1000+i) || existed {
			t.Fatalf("append %d: seq=%d ts=%d existed=%v", i, seq, ts, existed)
		}
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LastSeq != 10 {
		t.Errorf("lastSeq = %d, want 10", m.LastSeq)
	}
}

func TestAppendEventConcurrent(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)

	const workers = 50
	const each = 20
	var wg sync.WaitGroup
	seqs := make(chan int64, workers*each)
	errs := make(chan error, workers*each)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < each; i++ {
				id, err := crypto.NewID(16)
				if err != nil {
					errs <- err
					return
				}
				seq, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), fmt.Sprintf("b-%d-%d", w, i), 1)
				if err != nil {
					errs <- err
					return
				}
				seqs <- seq
			}
		}(w)
	}
	wg.Wait()
	close(seqs)
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	got := []int64{}
	for s := range seqs {
		got = append(got, s)
	}
	sort.Slice(got, func(i, j int) bool { return got[i] < got[j] })
	if len(got) != workers*each {
		t.Fatalf("got %d seqs, want %d", len(got), workers*each)
	}
	for i, s := range got {
		if s != int64(i+1) {
			t.Fatalf("seqs are not 1..%d: at %d got %d", workers*each, i, s)
		}
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LastSeq != workers*each {
		t.Errorf("lastSeq = %d, want %d", m.LastSeq, workers*each)
	}
}

func TestAppendEventIdempotent(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	seq1, ts1, existed1, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "blob", 111)
	if err != nil || existed1 {
		t.Fatalf("first append: %v existed=%v", err, existed1)
	}
	seq2, ts2, existed2, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "blob", 222)
	if err != nil {
		t.Fatal(err)
	}
	if seq2 != seq1 || ts2 != ts1 || !existed2 {
		t.Errorf("second append: seq=%d ts=%d existed=%v, want %d %d true", seq2, ts2, existed2, seq1, ts1)
	}

	// Bad inputs → ErrBadInput.
	for _, args := range [][3]string{
		{"short", "link:edit", "blob"},
		{"AAAAAAAAAAAAAAAAAAAAAA", "", "blob"},
		{"AAAAAAAAAAAAAAAAAAAAAA", strings.Repeat("x", 65), "blob"},
		{"AAAAAAAAAAAAAAAAAAAAAA", "link:edit", ""},
	} {
		if _, _, _, err := st.AppendEvent(ctx, testRoomID, args[0], Credential{ID: args[1]}, args[2], 1); !errors.Is(err, ErrBadInput) {
			t.Errorf("AppendEvent(%q, %d-char actor, %d-char blob) = %v, want ErrBadInput", args[0], len(args[1]), len(args[2]), err)
		}
	}
}

func TestEventsPaging(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	for i := 1; i <= 5; i++ {
		id, _ := crypto.NewID(16)
		if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleOwner), fmt.Sprintf("b%d", i), int64(i)); err != nil {
			t.Fatal(err)
		}
	}

	envs, lastSeq, err := st.Events(ctx, testRoomID, 0, 500)
	if err != nil || len(envs) != 5 || lastSeq != 5 {
		t.Fatalf("Events(after=0) = %d events, lastSeq %d, err %v", len(envs), lastSeq, err)
	}
	for i, env := range envs {
		if env.Seq != int64(i+1) || env.Blob != fmt.Sprintf("b%d", i+1) {
			t.Errorf("env[%d] = %+v", i, env)
		}
	}
	envs, lastSeq, err = st.Events(ctx, testRoomID, 2, 2)
	if err != nil || len(envs) != 2 || envs[0].Seq != 3 || lastSeq != 5 {
		t.Fatalf("Events(after=2, limit=2) = %+v lastSeq %d err %v", envs, lastSeq, err)
	}
	// After the last → empty non-nil slice.
	envs, lastSeq, err = st.Events(ctx, testRoomID, 5, 1000)
	if err != nil || envs == nil || len(envs) != 0 || lastSeq != 5 {
		t.Fatalf("Events(after=5) = %v (nil=%v), lastSeq %d, err %v", envs, envs == nil, lastSeq, err)
	}
	envs, _, err = st.Events(ctx, testRoomID, 0, 1)
	if err != nil || len(envs) != 1 {
		t.Fatalf("limit 1: %v", err)
	}
	for _, bad := range []struct {
		after int64
		limit int
	}{{0, 0}, {0, 1001}, {-1, 10}} {
		if _, _, err := st.Events(ctx, testRoomID, bad.after, bad.limit); !errors.Is(err, ErrBadInput) {
			t.Errorf("Events(after=%d, limit=%d) = %v, want ErrBadInput", bad.after, bad.limit, err)
		}
	}
}

func TestSnapshotBefore(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)

	if _, err := st.Snapshot(ctx, testRoomID, 0); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("Snapshot on an empty room = %v, want ErrNoSnapshot", err)
	}
	appendNEvents(t, st, testRoomID, 30, 8)
	for _, upToSeq := range []int64{10, 20, 30} {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), upToSeq, fmt.Sprintf("blob-%d", upToSeq), 1, testDayMillis); err != nil {
			t.Fatalf("PutSnapshot(%d): %v", upToSeq, err)
		}
	}

	// before <= 0 is the newest.
	for _, before := range []int64{0, -1} {
		row, err := st.Snapshot(ctx, testRoomID, before)
		if err != nil || row.UpToSeq != 30 || row.Blob != "blob-30" || row.FormatVersion != 1 {
			t.Errorf("Snapshot(before=%d) = %+v, %v, want upToSeq 30 blob-30 format 1", before, row, err)
		}
	}
	// The newest snapshot strictly below the position.
	for _, c := range []struct{ before, want int64 }{{31, 30}, {30, 20}, {21, 20}, {11, 10}} {
		row, err := st.Snapshot(ctx, testRoomID, c.before)
		if err != nil || row.UpToSeq != c.want {
			t.Errorf("Snapshot(before=%d) = %+v, %v, want upToSeq %d", c.before, row, err, c.want)
		}
	}
	// Nothing below the oldest → ErrNoSnapshot.
	for _, before := range []int64{10, 1} {
		if _, err := st.Snapshot(ctx, testRoomID, before); !errors.Is(err, ErrNoSnapshot) {
			t.Errorf("Snapshot(before=%d) = %v, want ErrNoSnapshot", before, err)
		}
	}
}

func TestPutSnapshotKeepsThree(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 4, 8)

	for seq := int64(1); seq <= 4; seq++ {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), seq, fmt.Sprintf("blob-%d", seq), 1, testDayMillis); err != nil {
			t.Fatalf("PutSnapshot(%d): %v", seq, err)
		}
	}
	if got, want := snapshotSeqs(t, st, testRoomID), []int64{2, 3, 4}; !slices.Equal(got, want) {
		t.Fatalf("kept snapshots = %v, want %v (the 3 newest)", got, want)
	}
	// The oldest kept one is still readable; the pruned one is gone for good.
	row, err := st.Snapshot(ctx, testRoomID, 3)
	if err != nil || row.UpToSeq != 2 || row.Blob != "blob-2" {
		t.Errorf("Snapshot(before=3) = %+v, %v, want upToSeq 2 blob-2", row, err)
	}
	if _, err := st.Snapshot(ctx, testRoomID, 2); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("Snapshot(before=2) = %v, want ErrNoSnapshot (the oldest kept snapshot is 2)", err)
	}
	// A late snapshot at a pruned position is below the stored ones → conflict, so it can never
	// fill the gap again.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 1, "late", 1, testDayMillis); !errors.Is(err, ErrConflict) {
		t.Errorf("PutSnapshot(1) after pruning = %v, want ErrConflict", err)
	}
}

func TestPutSnapshotEqualSeqKeepsStored(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 5, 8)

	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 3, "first", 1, testDayMillis); err != nil {
		t.Fatal(err)
	}
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 3, "second", 1, testDayMillis+1); err != nil {
		t.Errorf("PutSnapshot at the stored position = %v, want nil", err)
	}
	if got := snapshotSeqs(t, st, testRoomID); !slices.Equal(got, []int64{3}) {
		t.Errorf("snapshots after an equal write = %v, want [3]", got)
	}
	row, err := st.Snapshot(ctx, testRoomID, 0)
	if err != nil || row.Blob != "first" || row.FormatVersion != 1 {
		t.Errorf("stored snapshot = %+v, %v, want the first blob (no replace)", row, err)
	}
}

func TestPutSnapshotOlderConflict(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 10, 8)

	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 10, "newest", 1, testDayMillis); err != nil {
		t.Fatal(err)
	}
	for _, seq := range []int64{9, 1} {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), seq, "old", 1, testDayMillis); !errors.Is(err, ErrConflict) {
			t.Errorf("PutSnapshot(%d) below the newest stored = %v, want ErrConflict", seq, err)
		}
	}
	if got := snapshotSeqs(t, st, testRoomID); !slices.Equal(got, []int64{10}) {
		t.Errorf("snapshots after refused writes = %v, want [10]", got)
	}
	// Ahead of the log is a conflict too.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 11, "ahead", 1, testDayMillis); !errors.Is(err, ErrConflict) {
		t.Errorf("PutSnapshot ahead of the log = %v, want ErrConflict", err)
	}
}

func TestPutSnapshotBadInput(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 1, 8)

	cases := []struct {
		name    string
		upToSeq int64
		blob    string
		format  int
	}{
		{"seq 0", 0, "b", 1},
		{"negative seq", -1, "b", 1},
		{"empty blob", 1, "", 1},
		{"format 0", 1, "b", 0},
		{"negative format", 1, "b", -1},
	}
	for _, c := range cases {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), c.upToSeq, c.blob, c.format, testDayMillis); !errors.Is(err, ErrBadInput) {
			t.Errorf("PutSnapshot(%s) = %v, want ErrBadInput", c.name, err)
		}
	}
	if got := snapshotSeqs(t, st, testRoomID); len(got) != 0 {
		t.Errorf("snapshots after refused writes = %v, want none", got)
	}
}

// testDayMillis is one day in milliseconds, for the snapshot age guard tests.
const testDayMillis = int64(24 * 60 * 60 * 1000)

// appendEventsAt appends n events, all with the given ts, so a test can control event age.
func appendEventsAt(t *testing.T, st *Store, roomID string, n int, ts int64) {
	t.Helper()
	ctx := context.Background()
	for i := 0; i < n; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := st.AppendEvent(ctx, roomID, id, linkCred(st, roomID, RoleEdit), "b", ts); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
}

// snapshotSeqs returns the up_to_seq of every stored snapshot, oldest first.
func snapshotSeqs(t *testing.T, st *Store, roomID string) []int64 {
	t.Helper()
	r, err := st.acquire(context.Background(), roomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	rows, err := r.db.Query(`SELECT up_to_seq FROM snapshots ORDER BY up_to_seq`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			t.Fatal(err)
		}
		out = append(out, seq)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// countEvents returns how many events the room file stores.
func countEvents(t *testing.T, st *Store, roomID string) int {
	t.Helper()
	r, err := st.acquire(context.Background(), roomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var n int
	if err := r.db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// TestCompactionAgeGuard proves the 7-day rule of PROTOCOL.md §6.3: a snapshot deletes an event
// only when the event is both at or below oldestKept - snapshotOverlap and older than
// eventMinAgeMillis.
func TestCompactionAgeGuard(t *testing.T) {
	// Day 1: the cutoff is far behind, but no event is 7 days old yet → nothing is deleted.
	t.Run("nothing is deleted while the events are younger than 7 days", func(t *testing.T) {
		st := newTestStore(t)
		ctx := context.Background()
		createTestRoom(t, st, testRoomID)
		appendEventsAt(t, st, testRoomID, 1500, 1000) // ts just after day 0

		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 1200, "s1", 1, testDayMillis); err != nil {
			t.Fatal(err)
		}
		if first, last := firstSeqAfter(t, st, testRoomID, 0); first != 1 || last != 1500 {
			t.Errorf("after a day-1 snapshot: first %d last %d, want 1 1500 (no event is 7 days old)", first, last)
		}
		if first, _ := firstSeqAfter(t, st, testRoomID, 0); first != 1 {
			t.Errorf("first seq = %d, want 1", first)
		}
	})

	// Day 8: seq 1-100 are young and survive even though they are far below the cutoff; seq
	// 101-1500 are old and go; seq 1501-2500 are above the cutoff and stay.
	t.Run("old events at or below the cutoff are deleted, young ones stay", func(t *testing.T) {
		st := newTestStore(t)
		ctx := context.Background()
		createTestRoom(t, st, testRoomID)
		appendEventsAt(t, st, testRoomID, 100, 8*testDayMillis) // seq 1-100: young
		appendEventsAt(t, st, testRoomID, 2400, 1000)           // seq 101-2500: old

		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 2500, "s1", 1, 8*testDayMillis); err != nil {
			t.Fatal(err)
		}
		if first, last := firstSeqAfter(t, st, testRoomID, 0); first != 1 || last != 2500 {
			t.Errorf("first %d last %d, want 1 2500 (the young events stay)", first, last)
		}
		// Everything above the young block and at or below the cutoff is gone (cutoff 1500).
		if first, _ := firstSeqAfter(t, st, testRoomID, 100); first != 1501 {
			t.Errorf("first seq after 100 = %d, want 1501 (events at or below the cutoff are deleted)", first)
		}
		if got, want := countEvents(t, st, testRoomID), 100+1000; got != want {
			t.Errorf("stored events = %d, want %d (100 young + 1000 above the cutoff)", got, want)
		}
		// A second snapshot later that day deletes nothing more: what is left is young (seq 1-100)
		// or above the new cutoff (2505 - 1000 = 1505).
		appendEventsAt(t, st, testRoomID, 5, 1000) // seq 2501-2505, old
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 2505, "s2", 1, 8*testDayMillis); err != nil {
			t.Fatal(err)
		}
		if got, want := countEvents(t, st, testRoomID), 100+1000+5; got != want {
			t.Errorf("stored events after a second snapshot = %d, want %d", got, want)
		}
	})
}

func TestTouchThrottle(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	createTestRoom(t, st, testRoomID) // created at 1795770000000

	base := int64(1795770000000)
	if err := st.Touch(ctx, testRoomID, base); err != nil {
		t.Fatal(err)
	}
	m, _ := st.Room(ctx, testRoomID)
	if m.LastActivityAt != base {
		t.Fatalf("after touch at base: %d", m.LastActivityAt)
	}
	// Within a minute: kept in memory (Room reports it), not yet written to disk.
	if err := st.Touch(ctx, testRoomID, base+30_000); err != nil {
		t.Fatal(err)
	}
	m, _ = st.Room(ctx, testRoomID)
	if m.LastActivityAt != base+30_000 {
		t.Fatalf("touch at +30s not kept in memory: %d, want %d", m.LastActivityAt, base+30_000)
	}
	// After 61 s: also written to disk.
	if err := st.Touch(ctx, testRoomID, base+61_000); err != nil {
		t.Fatal(err)
	}
	m, _ = st.Room(ctx, testRoomID)
	if m.LastActivityAt != base+61_000 {
		t.Fatalf("touch at +61s: %d, want %d", m.LastActivityAt, base+61_000)
	}
	// A reopened store reads the persisted value; the throttled +30 s write never reached disk.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st2, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st2.Close() })
	m, err = st2.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LastActivityAt != base+61_000 {
		t.Fatalf("after reopen: %d, want %d (persisted)", m.LastActivityAt, base+61_000)
	}
}

func TestDeleteRoom(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	id, _ := crypto.NewID(16)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "blob", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 1, "snap", 1, testDayMillis); err != nil {
		t.Fatal(err)
	}
	// Make sure the three files exist, so the delete is actually proven.
	base := st.roomPath(testRoomID)
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if _, err := os.Stat(base + suffix); err != nil {
			t.Fatalf("precondition: %s must exist before DeleteRoom: %v", base+suffix, err)
		}
	}
	if err := st.DeleteRoom(ctx, testRoomID); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if _, err := os.Stat(base + suffix); !os.IsNotExist(err) {
			t.Errorf("file %s still exists: %v", base+suffix, err)
		}
	}
	st.mu.Lock()
	_, cached := st.rooms[testRoomID]
	st.mu.Unlock()
	if cached {
		t.Error("cache entry still present")
	}
	if _, err := st.Room(ctx, testRoomID); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("Room after delete = %v, want ErrRoomNotFound", err)
	}
	if err := st.DeleteRoom(ctx, testRoomID); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("DeleteRoom again = %v, want ErrRoomNotFound", err)
	}
}

func TestCloseIdle(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)

	// A room with refs > 0 is not closed.
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	st.closeIdle(time.Now().Add(10*time.Minute), 5*time.Minute)
	st.mu.Lock()
	_, stillThere := st.rooms[testRoomID]
	st.mu.Unlock()
	if !stillThere {
		t.Error("room with refs > 0 was closed")
	}
	st.release(r)

	// Now idle: closed, and transparently reopened on the next call.
	st.closeIdle(time.Now().Add(10*time.Minute), 5*time.Minute)
	st.mu.Lock()
	_, gone := st.rooms[testRoomID]
	st.mu.Unlock()
	if gone {
		t.Error("idle room was not closed")
	}
	m, err := st.Room(ctx, testRoomID)
	if err != nil || m.ID != testRoomID {
		t.Fatalf("reopen after closeIdle: %v %+v", err, m)
	}
}

func TestReopenPersists(t *testing.T) {
	dir := t.TempDir()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx := context.Background()

	st, err := Open(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	hashes := createTestRoom(t, st, testRoomID)
	id, _ := crypto.NewID(16)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "secret-blob", 42); err != nil {
		t.Fatal(err)
	}
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 1, "snap-blob", 1, 42); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	st2, err := Open(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st2.Close() }()
	envs, lastSeq, err := st2.Events(ctx, testRoomID, 0, 100)
	if err != nil || len(envs) != 1 || lastSeq != 1 || envs[0].Blob != "secret-blob" || envs[0].TS != 42 {
		t.Fatalf("events after reopen: %+v lastSeq=%d err=%v", envs, lastSeq, err)
	}
	row, err := st2.Snapshot(ctx, testRoomID, 0)
	if err != nil || row.UpToSeq != 1 || row.Blob != "snap-blob" || row.FormatVersion != 1 {
		t.Fatalf("snapshot after reopen: %+v %v", row, err)
	}
	if _, err := st2.Authenticate(ctx, testRoomID, hashes[RoleOwner]); err != nil {
		t.Fatalf("credentials after reopen: %v", err)
	}
}

func TestNoSecretInFile(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	secrets := map[Role][]byte{}
	hashes := map[Role]string{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		s, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		secrets[role] = s
		hashes[role] = crypto.HashSecret(s)
	}
	if err := st.CreateRoom(ctx, testRoomID, hashes, 0, 1); err != nil {
		t.Fatal(err)
	}
	id, _ := crypto.NewID(16)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleOwner), "opaque-blob", 1); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Read every file in the data dir; neither the raw nor the b64u form of any secret may occur.
	var contents []byte
	err = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		contents = append(contents, b...)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for role, s := range secrets {
		if containsBytes(contents, s) {
			t.Errorf("raw secret of role %s found in the data dir", role)
		}
		if containsBytes(contents, []byte(crypto.B64U(s))) {
			t.Errorf("b64u secret of role %s found in the data dir", role)
		}
		if !containsBytes(contents, []byte(hashes[role])) {
			t.Errorf("hash of role %s not found (expected)", role)
		}
	}
}

func containsBytes(haystack, needle []byte) bool {
	return len(needle) > 0 && strings.Contains(string(haystack), string(needle))
}

func TestRoleAllows(t *testing.T) {
	if !RoleOwner.Allows(RoleView) || !RoleOwner.Allows(RoleEdit) || !RoleOwner.Allows(RoleOwner) {
		t.Error("owner must allow all")
	}
	if !RoleEdit.Allows(RoleView) || !RoleEdit.Allows(RoleEdit) || RoleEdit.Allows(RoleOwner) {
		t.Error("edit must allow view+edit, not owner")
	}
	if !RoleView.Allows(RoleView) || RoleView.Allows(RoleEdit) || RoleView.Allows(RoleOwner) {
		t.Error("view must allow only view")
	}
	if Role("bogus").Allows(RoleView) {
		t.Error("unknown role must allow nothing")
	}
}

func TestDeleteRoomNotCached(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	// Simulate a room that exists on disk but is not in the cache: close the handle and drop
	// the entry (on Windows an open file cannot be deleted).
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	_ = r.db.Close()
	st.mu.Lock()
	delete(st.rooms, testRoomID)
	st.mu.Unlock()
	st.release(r)
	if err := st.DeleteRoom(ctx, testRoomID); err != nil {
		t.Fatalf("DeleteRoom of uncached room: %v", err)
	}
	if _, err := os.Stat(st.roomPath(testRoomID)); !os.IsNotExist(err) {
		t.Error("file still exists")
	}
}

func TestCheckSchemaBadVersion(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.db.ExecContext(ctx, "PRAGMA user_version = 99"); err != nil {
		t.Fatal(err)
	}
	_ = r.db.Close()
	st.mu.Lock()
	delete(st.rooms, testRoomID)
	st.mu.Unlock()
	st.release(r)
	if _, err := st.Room(ctx, testRoomID); err == nil || !strings.Contains(err.Error(), "unsupported room schema version") {
		t.Errorf("Room with user_version 99 = %v, want unsupported version error", err)
	}
}

func TestOpenBadDataDir(t *testing.T) {
	// A file as the data dir cannot be created as a directory.
	f := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(filepath.Join(f, "sub"), slog.New(slog.NewTextHandler(io.Discard, nil))); err == nil {
		t.Error("Open on an impossible data dir did not fail")
	}
}

func TestUnknownRoomMethodErrors(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	const id = "AQIDBAUGBwgJCgsMDQ4PEA"
	if err := st.Touch(ctx, id, 1); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("Touch unknown = %v", err)
	}
	if _, err := st.PutSnapshot(ctx, id, linkCred(st, id, RoleEdit), 1, "b", 1, 1); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("PutSnapshot unknown = %v", err)
	}
	if _, err := st.Snapshot(ctx, id, 0); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("Snapshot unknown = %v", err)
	}
	if _, _, err := st.Events(ctx, id, 0, 10); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("Events unknown = %v", err)
	}
	if err := st.DeleteRoom(ctx, id); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("DeleteRoom unknown = %v", err)
	}
	if err := st.DeleteRoom(ctx, "not-an-id"); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("DeleteRoom malformed = %v", err)
	}
}

// appendNEvents appends n events with a blob of blobSize bytes each.
func appendNEvents(t *testing.T, st *Store, roomID string, n, blobSize int) {
	t.Helper()
	ctx := context.Background()
	blob := strings.Repeat("x", blobSize)
	for i := 0; i < n; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := st.AppendEvent(ctx, roomID, id, linkCred(st, roomID, RoleEdit), blob, int64(1000+i)); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
}

// firstSeqAfter returns the first stored seq above `after`, or 0 when none, plus lastSeq.
func firstSeqAfter(t *testing.T, st *Store, roomID string, after int64) (int64, int64) {
	t.Helper()
	evs, last, err := st.Events(context.Background(), roomID, after, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) == 0 {
		return 0, last
	}
	return evs[0].Seq, last
}

// checkpointWal forces a WAL checkpoint so the .db file size on disk is current.
func checkpointWal(t *testing.T, st *Store, roomID string) {
	t.Helper()
	r, err := st.acquire(context.Background(), roomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	if _, err := r.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
}

func TestPutSnapshotCompacts(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 2600, 8) // events at ts ~1000
	now := 8 * testDayMillis                  // so every event above is older than 7 days

	// upToSeq 999 → oldest kept 999, cutoff -1: nothing deleted.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 999, "s1", 1, now); err != nil {
		t.Fatal(err)
	}
	if first, last := firstSeqAfter(t, st, testRoomID, 0); first != 1 || last != 2600 {
		t.Errorf("after upToSeq 999: first %d last %d, want 1 2600", first, last)
	}
	// An equal upToSeq keeps the stored snapshot, still nothing deleted.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 999, "s1b", 1, now); err != nil {
		t.Fatal(err)
	}
	if row, err := st.Snapshot(ctx, testRoomID, 0); err != nil || row.Blob != "s1" {
		t.Errorf("stored snapshot after an equal write = %+v, %v, want s1", row, err)
	}
	// Two more snapshots: the oldest kept stays 999, so nothing is deleted yet.
	for _, seq := range []int64{1501, 2001} {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), seq, fmt.Sprintf("s%d", seq), 1, now); err != nil {
			t.Fatalf("PutSnapshot(%d): %v", seq, err)
		}
	}
	if first, _ := firstSeqAfter(t, st, testRoomID, 0); first != 1 {
		t.Errorf("after upToSeq 2001: first %d, want 1 (oldest kept is 999)", first)
	}
	// upToSeq 2501 prunes the 999 snapshot; oldest kept is 1501, so the cutoff is 501.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 2501, "s4", 1, now); err != nil {
		t.Fatal(err)
	}
	if got := snapshotSeqs(t, st, testRoomID); !slices.Equal(got, []int64{1501, 2001, 2501}) {
		t.Fatalf("kept snapshots = %v, want [1501 2001 2501]", got)
	}
	if first, last := firstSeqAfter(t, st, testRoomID, 0); first != 502 || last != 2600 {
		t.Errorf("after upToSeq 2501: first %d last %d, want 502 2600", first, last)
	}
	// The newest snapshot round-trips.
	if row, err := st.Snapshot(ctx, testRoomID, 0); err != nil || row.UpToSeq != 2501 || row.Blob != "s4" || row.FormatVersion != 1 {
		t.Errorf("Snapshot = %+v, %v, want 2501 s4 format 1", row, err)
	}
	// Append after compaction gets last_seq + 1.
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	seq, _, existed, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "b", 2000)
	if err != nil || seq != 2601 || existed {
		t.Errorf("append after compaction = %d existed=%v err=%v, want 2601 false", seq, existed, err)
	}
	// Idempotent append of a recent id still returns its seq.
	seq2, _, existed2, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), "b", 2001)
	if err != nil || seq2 != 2601 || !existed2 {
		t.Errorf("re-append recent id = %d existed=%v err=%v, want 2601 true", seq2, existed2, err)
	}
}

func TestIncrementalVacuumShrinks(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	createTestRoom(t, st, testRoomID)

	// 3 000 blobs of ~2 KB so the freed pages are measurable.
	appendNEvents(t, st, testRoomID, 3000, 2048)
	checkpointWal(t, st, testRoomID)
	fi, err := os.Stat(st.roomPath(testRoomID))
	if err != nil {
		t.Fatal(err)
	}
	before := fi.Size()

	// The events are all older than 7 days at this clock, so the snapshot may compact them.
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 2500, strings.Repeat("s", 64), 1, 8*testDayMillis); err != nil {
		t.Fatal(err)
	}
	checkpointWal(t, st, testRoomID)
	fi, err = os.Stat(st.roomPath(testRoomID))
	if err != nil {
		t.Fatal(err)
	}
	after := fi.Size()
	if after >= before {
		t.Errorf("db size after compaction = %d, want < %d", after, before)
	}
	// Acceptance: Events(after 0) starts at seq 1501 and last_seq is still 3000.
	if first, last := firstSeqAfter(t, st, testRoomID, 0); first != 1501 || last != 3000 {
		t.Errorf("after PutSnapshot(2500): first %d last %d, want 1501 3000", first, last)
	}
}

func TestCreateRoomLinkVersion(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()

	// Version 0 (default): stored on the view and edit rows, owner row keeps 0.
	hashes := createTestRoom(t, st, testRoomID)
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LinkVersions != (LinkVersions{}) {
		t.Errorf("LinkVersions = %+v, want zero (version 0)", m.LinkVersions)
	}

	// Version 1: view and edit rows carry 1.
	room2 := "AQIDBAUGBwgJCgsMDQ4PEA"
	hashes2 := map[Role]string{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		s, _ := crypto.NewSecret()
		hashes2[role] = crypto.HashSecret(s)
	}
	if err := st.CreateRoom(ctx, room2, hashes2, 1, 1); err != nil {
		t.Fatal(err)
	}
	m2, err := st.Room(ctx, room2)
	if err != nil {
		t.Fatal(err)
	}
	if m2.LinkVersions != (LinkVersions{View: 1, Edit: 1}) {
		t.Errorf("LinkVersions = %+v, want {1 1}", m2.LinkVersions)
	}
	// The credentials still authenticate.
	if _, err := st.Authenticate(ctx, room2, hashes2[RoleEdit]); err != nil {
		t.Errorf("Authenticate after v1 creation: %v", err)
	}

	// Any other version → ErrBadInput and no file is left behind.
	room3 := "AgICCAoKCw0ODxAREhMA"
	hashes3 := map[Role]string{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		s, _ := crypto.NewSecret()
		hashes3[role] = crypto.HashSecret(s)
	}
	if err := st.CreateRoom(ctx, room3, hashes3, 2, 1); !errors.Is(err, ErrBadInput) {
		t.Errorf("CreateRoom linkVersion 2 = %v, want ErrBadInput", err)
	}
	if _, err := os.Stat(st.roomPath(room3)); !os.IsNotExist(err) {
		t.Errorf("room file of a rejected CreateRoom exists: %v", err)
	}
	_ = hashes
}

func TestActivityFlushedOnIdleClose(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	createTestRoom(t, st, testRoomID) // created at 1795770000000

	// 30 s later: kept in memory only, because Touch writes at most once a minute.
	if err := st.Touch(ctx, testRoomID, 1795770030000); err != nil {
		t.Fatal(err)
	}
	st.closeIdle(time.Now().Add(time.Hour), 0) // closes the room file

	st2, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st2.Close() })
	m, err := st2.Room(ctx, testRoomID) // reads the file again
	if err != nil {
		t.Fatal(err)
	}
	if m.LastActivityAt != 1795770030000 {
		t.Errorf("last activity after an idle close = %d, want 1795770030000", m.LastActivityAt)
	}
}

func TestActivityFlushedOnClose(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	createTestRoom(t, st, testRoomID) // created at 1795770000000
	if err := st.Touch(ctx, testRoomID, 1795770030000); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	st2, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st2.Close() })
	m, err := st2.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if m.LastActivityAt != 1795770030000 {
		t.Errorf("last activity after Close = %d, want 1795770030000", m.LastActivityAt)
	}
}

// freshRoomDB opens an empty room database file for the schema tests. The file is closed in
// t.Cleanup: on Windows an open file makes the t.TempDir cleanup fail.
func freshRoomDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", dsn(filepath.Join(t.TempDir(), "room.db"), true))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestCreateSchemaErrors(t *testing.T) {
	t.Run("cancelled context", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := createSchema(ctx, db); err == nil {
			t.Fatal("createSchema with a cancelled context returned nil, want an error")
		}
	})

	t.Run("file that already has a table", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx := context.Background()
		if _, err := db.ExecContext(ctx, `CREATE TABLE x(a)`); err != nil {
			t.Fatal(err)
		}
		err := createSchema(ctx, db)
		// auto_vacuum cannot change after the first table, so the schema must be refused.
		if err == nil || !strings.Contains(err.Error(), "auto_vacuum") {
			t.Fatalf("createSchema on a used file = %v, want an auto_vacuum error", err)
		}
	})

	t.Run("called twice", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx := context.Background()
		if err := createSchema(ctx, db); err != nil {
			t.Fatal(err)
		}
		err := createSchema(ctx, db)
		if err == nil || !strings.Contains(err.Error(), "create schema") {
			t.Fatalf("second createSchema = %v, want a create schema error", err)
		}
	})
}

func TestMigrateV1toV2Errors(t *testing.T) {
	t.Run("no credentials table", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx := context.Background()
		if _, err := db.ExecContext(ctx, `PRAGMA user_version = 1`); err != nil {
			t.Fatal(err)
		}
		err := migrateV1toV2(ctx, db)
		if err == nil || !strings.Contains(err.Error(), "add link_version") {
			t.Fatalf("migrateV1toV2 without a credentials table = %v, want an add link_version error", err)
		}
		if v := userVersion(t, db); v != 1 {
			t.Errorf("user_version = %d after a failed migration, want 1 (unchanged)", v)
		}
	})

	t.Run("cancelled context", func(t *testing.T) {
		db := freshRoomDB(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := migrateV1toV2(ctx, db); err == nil {
			t.Fatal("migrateV1toV2 with a cancelled context returned nil, want an error")
		}
		if v := userVersion(t, db); v != 0 {
			t.Errorf("user_version = %d after a cancelled migration, want 0 (unchanged)", v)
		}
	})
}

// userVersion reads PRAGMA user_version with a fresh context, so it also works after a cancelled
// one.
func userVersion(t *testing.T, db *sql.DB) int {
	t.Helper()
	var v int
	if err := db.QueryRowContext(context.Background(), `PRAGMA user_version`).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TestMigrationAddsTokenColumns opens a v3 room file with a link row and an event: it is migrated
// to v4 (P3-01), web_connector_since is NULL, the token columns exist, the link still
// authenticates with its link version, nothing is lost and no tokens table exists.
func TestMigrationAddsTokenColumns(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	path := st.roomPath(testRoomID)
	db, err := sql.Open("sqlite", dsn(path, true))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	hash := crypto.HashSecret(secret)
	for _, stmt := range []string{
		oldDDLV3,
		`INSERT INTO room (id, room_id, created_at, last_activity_at, inactivity_days, last_seq) VALUES (1, '` + testRoomID + `', 5, 5, 30, 1)`,
		`INSERT INTO events (seq, id, actor, ts, blob) VALUES (1, 'EEEEEEEEEEEEEEEEEEEEEA', 'link:edit', 6, 'old-event')`,
		`INSERT INTO credentials (id, hash, role, link_version, created_at) VALUES ('link:edit', '` + hash + `', 'edit', 1, 5)`,
		`PRAGMA user_version = 3`,
	} {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatalf("Room after migration: %v", err)
	}
	if m.WebConnectorSince != 0 || m.WebConnectorActive || m.LinkVersions.Edit != 1 {
		t.Errorf("room after migration = %+v", m)
	}
	cred, err := st.Authenticate(ctx, testRoomID, hash)
	if err != nil || cred.ID != "link:edit" || cred.Role != RoleEdit || cred.Kind != "" || cred.LinkVersion != 1 {
		t.Errorf("Authenticate after migration = %+v, %v", cred, err)
	}
	evs, _, err := st.Events(ctx, testRoomID, 0, 10)
	if err != nil || len(evs) != 1 || evs[0].Blob != "old-event" {
		t.Errorf("events after migration = %+v, %v", evs, err)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	if got := userVersion(t, r.db); got != 4 {
		t.Errorf("user_version = %d, want 4", got)
	}
	var since sql.NullInt64
	if err := r.db.QueryRowContext(ctx, `SELECT web_connector_since FROM room WHERE id = 1`).Scan(&since); err != nil || since.Valid {
		t.Errorf("web_connector_since = %v, %v; want NULL", since, err)
	}
	var byRole sql.NullString
	var byVersion sql.NullInt64
	if err := r.db.QueryRowContext(ctx, `SELECT created_by_role, created_by_link_version FROM credentials WHERE id = 'link:edit'`).
		Scan(&byRole, &byVersion); err != nil || byRole.Valid || byVersion.Valid {
		t.Errorf("creator columns = %v %v, %v; want NULL", byRole, byVersion, err)
	}
	var tables int
	if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'tokens'`).Scan(&tables); err != nil || tables != 0 {
		t.Errorf("tokens table count = %d, %v; want 0", tables, err)
	}
}

// TestDataDirNames: rooms live inside the data directory whatever characters its name has.
func TestDataDirNames(t *testing.T) {
	ctx := t.Context()
	rooms := []string{testRoomID, "AQIDBAUGBwgJCgsMDQ4PEA"}
	for _, name := range []string{"a b", "a#b", "a?b", "a%41b", "a%zz", "a&mode=ro"} {
		t.Run(name, func(t *testing.T) {
			if runtime.GOOS == "windows" && strings.Contains(name, "?") {
				t.Skip("not a file name on Windows")
			}
			parent := t.TempDir()
			dir := filepath.Join(parent, name)
			hashes := map[string]map[Role]string{}
			for _, step := range []string{"create", "reopen"} {
				st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
				if err != nil {
					t.Fatal(err)
				}
				for _, id := range rooms {
					if step == "create" {
						hashes[id] = createTestRoom(t, st, id)
					}
					if _, err := st.Authenticate(ctx, id, hashes[id][RoleOwner]); err != nil {
						t.Errorf("%s: room %s: %v", step, id, err)
					}
				}
				if err := st.Close(); err != nil {
					t.Fatal(err)
				}
			}
			for _, id := range rooms {
				if n := sumFiles(t, filepath.Join(dir, "rooms"), id+".db"); n == 0 {
					t.Errorf("room file %s.db is empty", id)
				}
			}
			entries, err := os.ReadDir(parent)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 1 {
				t.Errorf("files beside the data directory: %v", entries)
			}
		})
	}
}
