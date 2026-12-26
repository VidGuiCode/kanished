package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// sumFiles adds the sizes of the named files in dir.
func sumFiles(t *testing.T, dir string, names ...string) int64 {
	t.Helper()
	var n int64
	for _, name := range names {
		fi, err := os.Stat(filepath.Join(dir, name))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		n += fi.Size()
	}
	return n
}

func TestStoreTotalSizeAndCount(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	rooms := filepath.Join(st.dataDir, "rooms")

	n, err := st.CountRooms(ctx)
	if err != nil || n != 0 {
		t.Fatalf("empty: CountRooms = %d, %v", n, err)
	}
	size, err := st.TotalSize(ctx)
	if err != nil || size != 0 {
		t.Fatalf("empty: TotalSize = %d, %v", size, err)
	}

	const a, b = "AAAAAAAAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBBBBBBBA"
	createTestRoom(t, st, a)
	createTestRoom(t, st, b)
	if _, _, _, err := st.AppendEvent(ctx, a, "CCCCCCCCCCCCCCCCCCCCCA", linkCred(st, a, RoleEdit), strings.Repeat("x", 10_000), 1); err != nil {
		t.Fatal(err)
	}
	// Foreign files: never counted as rooms; a foreign .db file in rooms/ counts toward the size,
	// other names do not.
	for name, content := range map[string]string{"notes.txt": "hello", "short.db": "12345", "AAAAAAAAAAAAAAAAAAAAAA.db.bak": "x"} {
		if err := os.WriteFile(filepath.Join(rooms, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(rooms, "DDDDDDDDDDDDDDDDDDDDDD.db"), 0o700); err != nil { // a folder is no room
		t.Fatal(err)
	}

	n, err = st.CountRooms(ctx)
	if err != nil || n != 2 {
		t.Errorf("CountRooms = %d, %v; want 2", n, err)
	}
	files := func() int64 {
		return sumFiles(t, rooms, a+".db", a+".db-wal", a+".db-shm", b+".db", b+".db-wal", b+".db-shm", "short.db")
	}
	// The event is still in the WAL only. The room file will grow by it too, and that counts already.
	want := files() + 2*4096
	size, err = st.TotalSize(ctx)
	if err != nil || size != want {
		t.Errorf("TotalSize = %d, %v; want %d", size, err, want)
	}
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	want = files()
	size, err = st.TotalSize(ctx)
	if err != nil || size != want {
		t.Errorf("closed rooms: TotalSize = %d, %v; want %d", size, err, want)
	}
	if size < 10_000 {
		t.Errorf("TotalSize = %d, want at least the 10 000-byte event", size)
	}

	// instance.db* in the data dir is counted when present; other files there are not.
	for name, content := range map[string]string{"instance.db": "1234567", "instance.db-wal": "123", "other.db": "99999"} {
		if err := os.WriteFile(filepath.Join(st.dataDir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	size2, err := st.TotalSize(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if want := want + 7 + 3; size2 != want {
		t.Errorf("with instance.db: TotalSize = %d, want %d", size2, want)
	}

	// A cancelled context stops the scan.
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := st.TotalSize(cctx); !errors.Is(err, context.Canceled) {
		t.Errorf("TotalSize with cancelled ctx: %v, want context.Canceled", err)
	}
	if _, err := st.CountRooms(cctx); !errors.Is(err, context.Canceled) {
		t.Errorf("CountRooms with cancelled ctx: %v, want context.Canceled", err)
	}
}

// TestTotalSizeMissingDir: a data folder whose rooms folder was removed is an error, not 0.
func TestTotalSizeMissingDir(t *testing.T) {
	st := newTestStore(t)
	if err := os.RemoveAll(filepath.Join(st.dataDir, "rooms")); err != nil {
		t.Fatal(err)
	}
	if _, err := st.TotalSize(context.Background()); err == nil {
		t.Error("TotalSize without rooms dir: nil error")
	}
	if _, err := st.CountRooms(context.Background()); err == nil {
		t.Error("CountRooms without rooms dir: nil error")
	}
}

// TestTotalSize500Rooms measures TotalSize over 500 empty rooms (the report quotes it to justify
// the server's 10 s cache).
func TestTotalSize500Rooms(t *testing.T) {
	if testing.Short() {
		t.Skip("creates 500 room files")
	}
	st := newTestStore(t)
	rooms := filepath.Join(st.dataDir, "rooms")
	// Empty room files of a realistic size; creating 500 real rooms would only slow the test.
	page := make([]byte, 32*1024)
	for i := 0; i < 500; i++ {
		name := fmt.Sprintf("%022d", i) + ".db"
		if err := os.WriteFile(filepath.Join(rooms, name), page, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	size, err := st.TotalSize(context.Background())
	elapsed := time.Since(start)
	if err != nil || size != 500*int64(len(page)) {
		t.Fatalf("TotalSize = %d, %v", size, err)
	}
	if n, err := st.CountRooms(context.Background()); err != nil || n != 500 {
		t.Fatalf("CountRooms = %d, %v", n, err)
	}
	t.Logf("TotalSize over 500 rooms took %s", elapsed)
}

// fullDB returns an error of a real SQLite write into a database capped at its current size.
func fullDBError(t *testing.T) error {
	t.Helper()
	db, err := sql.Open("sqlite", dsn(filepath.Join(t.TempDir(), "full.db"), true))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE t (b BLOB)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA max_page_count = 2`); err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO t VALUES (?)`, strings.Repeat("x", 100_000))
	if err == nil {
		t.Fatal("insert into a capped database succeeded")
	}
	return err
}

func TestMapDiskFull(t *testing.T) {
	sqliteFullErr := fullDBError(t)
	other := errors.New("some other error")
	cases := []struct {
		name string
		err  error
		full bool
	}{
		{"SQLite code 13", sqliteFullErr, true},
		{"SQLite code 13 wrapped", fmt.Errorf("insert event: %w", sqliteFullErr), true},
		{"ENOSPC", &os.PathError{Op: "open", Path: "x", Err: syscall.ENOSPC}, true},
		{"message only", errors.New("commit: database or disk is full"), true},
		{"other", other, false},
		{"not found", ErrRoomNotFound, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := mapDiskFull(c.err)
			if errors.Is(got, ErrStorageFull) != c.full {
				t.Errorf("mapDiskFull(%v) = %v, ErrStorageFull=%v, want %v", c.err, got, errors.Is(got, ErrStorageFull), c.full)
			}
			if !errors.Is(got, c.err) {
				t.Errorf("mapDiskFull lost the original error: %v", got)
			}
			if !c.full && got != c.err {
				t.Errorf("other error changed: %v", got)
			}
		})
	}
	if mapDiskFull(nil) != nil {
		t.Error("mapDiskFull(nil) != nil")
	}
}

func TestDiskFullCode(t *testing.T) {
	for code, want := range map[int]bool{
		13:         true,  // SQLITE_FULL
		13 | 1<<8:  true,  // an extended code of it
		10 | 19<<8: true,  // SQLITE_IOERR_SHMSIZE
		10:         false, // SQLITE_IOERR
		10 | 3<<8:  false, // SQLITE_IOERR_WRITE
		14:         false, // SQLITE_CANTOPEN
		0:          false,
	} {
		if got := diskFullCode(code); got != want {
			t.Errorf("diskFullCode(%d) = %t, want %t", code, got, want)
		}
	}
}

// capRoom limits the room's open connection to its current page count, so the next write that
// needs a new page fails with SQLITE_FULL — a disk-full simulation through the real store path.
func capRoom(t *testing.T, st *Store, roomID string) {
	t.Helper()
	ctx := context.Background()
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var pages int64
	if err := r.db.QueryRowContext(ctx, `PRAGMA page_count`).Scan(&pages); err != nil {
		t.Fatal(err)
	}
	if _, err := r.db.ExecContext(ctx, fmt.Sprintf("PRAGMA max_page_count = %d", pages)); err != nil {
		t.Fatal(err)
	}
}

// TestDiskFullStoreWrites: a full disk during AppendEvent and PutSnapshot gives ErrStorageFull and
// the room stays readable with its old content.
func TestDiskFullStoreWrites(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEA", linkCred(st, testRoomID, RoleEdit), "small", 1); err != nil {
		t.Fatal(err)
	}
	capRoom(t, st, testRoomID)
	big := strings.Repeat("x", 200_000)
	_, _, _, err := st.AppendEvent(ctx, testRoomID, "FFFFFFFFFFFFFFFFFFFFFA", linkCred(st, testRoomID, RoleEdit), big, 2)
	if !errors.Is(err, ErrStorageFull) {
		t.Fatalf("AppendEvent on a full disk: %v, want ErrStorageFull", err)
	}
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 1, big, 1, 3); !errors.Is(err, ErrStorageFull) {
		t.Fatalf("PutSnapshot on a full disk: %v, want ErrStorageFull", err)
	}
	evs, lastSeq, err := st.Events(ctx, testRoomID, 0, 100)
	if err != nil || lastSeq != 1 || len(evs) != 1 || evs[0].Blob != "small" {
		t.Fatalf("room after the failed writes: %d events, lastSeq %d, err %v", len(evs), lastSeq, err)
	}
	// An idempotent retry of the stored event still answers without a write.
	seq, _, found, err := st.EventByID(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), "EEEEEEEEEEEEEEEEEEEEEA", 1)
	if err != nil || !found || seq != 1 {
		t.Errorf("EventByID = %d %v %v", seq, found, err)
	}
}

func TestEventByID(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEA", linkCred(st, testRoomID, RoleEdit), "b", 42); err != nil {
		t.Fatal(err)
	}
	seq, ts, found, err := st.EventByID(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), "EEEEEEEEEEEEEEEEEEEEEA", 1)
	if err != nil || !found || seq != 1 || ts != 42 {
		t.Errorf("stored id: %d %d %v %v", seq, ts, found, err)
	}
	if _, _, found, err := st.EventByID(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), "GGGGGGGGGGGGGGGGGGGGGA", 1); err != nil || found {
		t.Errorf("unknown id: found %v err %v", found, err)
	}
	if _, _, _, err := st.EventByID(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), "short", 1); !errors.Is(err, ErrBadInput) {
		t.Errorf("bad id: %v, want ErrBadInput", err)
	}
	if _, _, _, err := st.EventByID(ctx, "HHHHHHHHHHHHHHHHHHHHHA", linkCred(st, "HHHHHHHHHHHHHHHHHHHHHA", RoleEdit), "EEEEEEEEEEEEEEEEEEEEEA", 1); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("unknown room: %v, want ErrRoomNotFound", err)
	}
}

// checkedRoomSize compares the metadata with independent SQLite PRAGMAs and the physical WAL.
func checkedRoomSize(t *testing.T, st *Store) int64 {
	t.Helper()
	ctx := t.Context()
	m, err := st.Room(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	var pages, free, pageSize int64
	for q, dest := range map[string]*int64{
		"PRAGMA page_count": &pages, "PRAGMA freelist_count": &free, "PRAGMA page_size": &pageSize,
	} {
		if err := r.db.QueryRowContext(ctx, q).Scan(dest); err != nil {
			t.Fatal(err)
		}
	}
	wal := sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
	if want := (pages-free)*pageSize + wal; m.SizeBytes != want {
		t.Fatalf("SizeBytes = %d, want %d (pages %d, free %d, page size %d, WAL %d)", m.SizeBytes, want, pages, free, pageSize, wal)
	}
	return m.SizeBytes
}

func TestStoreRoomSize(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	const maxBytes = 1 << 20
	st.SetLimits(maxBytes)
	blob := strings.Repeat("x", 32<<10)
	initial := checkedRoomSize(t, st)
	for i := 1; i <= 64; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		before := checkedRoomSize(t, st)
		wal := sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
		seq, _, existed, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), blob, int64(i))
		if before-wal+int64(len(blob)) <= maxBytes { // the WAL never fills a room
			if err != nil || existed || seq != int64(i) {
				t.Fatalf("append %d: seq %d, existed %t, err %v", i, seq, existed, err)
			}
			continue
		}
		if !errors.Is(err, ErrRoomFull) || existed || before <= initial || checkedRoomSize(t, st) != before {
			t.Fatalf("expected a full, unchanged room after %d writes, size %d, err %v", i-1, before, err)
		}
		if i <= 28 { // 28 of the 32 blobs that make up 1 MiB; the rest is SQLite's own pages
			t.Fatalf("room full after %d events of 32 KiB, limit 1 MiB", i-1)
		}
		rows, last, err := st.Events(ctx, testRoomID, 0, 1000)
		if err != nil || last != int64(i-1) || len(rows) != i-1 || len(rows) == 0 {
			t.Fatalf("reading full room: seq %d, rows %d, err %v", last, len(rows), err)
		}
		if _, _, found, err := st.EventByID(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), id, 1); err != nil || found {
			t.Fatalf("refused event found %t, err %v", found, err)
		}
		seq, ts, existed, err := st.AppendEvent(ctx, testRoomID, rows[0].ID, linkCred(st, testRoomID, RoleEdit), blob, 999)
		if err != nil || !existed || seq != 1 || ts != 1 {
			t.Fatalf("retry in full room: seq %d, ts %d, existed %t, err %v", seq, ts, existed, err)
		}
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), last, blob, 1, 1000); err != nil {
			t.Fatal(err)
		}
		if snap, err := st.Snapshot(ctx, testRoomID, 0); err != nil || snap.UpToSeq != last || snap.Blob != blob {
			t.Fatalf("snapshot in full room: seq %d, err %v", snap.UpToSeq, err)
		}
		checkedRoomSize(t, st)
		return
	}
	t.Fatal("room never reached its size limit")
}

func TestRoomSizeAfterOtherWrites(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	if err := st.Touch(ctx, testRoomID, 1795770060000); err != nil {
		t.Fatal(err)
	}
	checkedRoomSize(t, st)
	if err := st.ReplaceLink(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), RoleEdit, strings.Repeat("a", 64), 1); err != nil {
		t.Fatal(err)
	}
	checkedRoomSize(t, st)
	nt, _ := tokenFor(t, "local", "edit", "edit", 1)
	id := mustCreateToken(t, st, nt, 1)
	checkedRoomSize(t, st)
	if err := st.TouchToken(ctx, testRoomID, id, 100); err != nil {
		t.Fatal(err)
	}
	checkedRoomSize(t, st)
	if err := st.RevokeToken(ctx, testRoomID, linkCred(st, testRoomID, RoleOwner), id, 101); err != nil {
		t.Fatal(err)
	}
	checkedRoomSize(t, st)
	// Closing checkpoints the WAL. Used bytes must be measured again on reopen.
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	size := checkedRoomSize(t, st)
	st.SetLimits(size + 1)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEA", linkCred(st, testRoomID, RoleEdit), "x", 1); err != nil {
		t.Fatalf("an event exactly at the limit was refused: %v", err)
	}
}

func TestRoomSizeRefreshFailure(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	st.closeIdle(time.Now().Add(time.Hour), time.Minute) // empties the WAL, so the size is pages only
	size := checkedRoomSize(t, st)
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	// Simulate a request cancelled just after commit. Never use stale bytes.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	r.mu.Lock()
	st.refreshSize(cancelled, r, testRoomID)
	invalidated := r.sizeBytes == 0
	r.mu.Unlock()
	if !invalidated {
		t.Fatal("failed size refresh did not invalidate cache")
	}
	st.SetLimits(size)
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, "EEEEEEEEEEEEEEEEEEEEEA", linkCred(st, testRoomID, RoleEdit), "x", 1); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("append after cache invalidation: %v, want ErrRoomFull", err)
	}
	r.mu.Lock()
	st.refreshSize(cancelled, r, testRoomID)
	r.mu.Unlock()
	if got := checkedRoomSize(t, st); got != size {
		t.Fatalf("size after recovery: %d, want %d", got, size)
	}
}

func TestRoomSizeExcludesFreelist(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	// Leave free pages on disk, as after compaction with an incremental vacuum.
	_, err = r.db.ExecContext(ctx, `CREATE TABLE scratch (v BLOB);
		INSERT INTO scratch VALUES(zeroblob(131072));
		DROP TABLE scratch`)
	st.release(r)
	if err != nil {
		t.Fatal(err)
	}
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	used := checkedRoomSize(t, st)
	physical := sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db", testRoomID+".db-wal")
	if used >= physical {
		t.Fatalf("free pages still counted: used %d, physical %d", used, physical)
	}
}

// TestSmallRoomLimitCountsContent: with a limit below the size a WAL file grows to, small events
// fill the room with their content, not with the WAL.
func TestSmallRoomLimitCountsContent(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	const maxBytes = 1 << 20
	st.SetLimits(maxBytes)
	edit := linkCred(st, testRoomID, RoleEdit)
	blob := strings.Repeat("x", 400)
	for i := 1; i <= 4000; i++ {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		_, _, _, err = st.AppendEvent(ctx, testRoomID, id, edit, blob, int64(i))
		if err == nil {
			continue
		}
		if !errors.Is(err, ErrRoomFull) || i <= 1500 {
			t.Fatalf("event %d of 400 bytes: %v, want ErrRoomFull only near the 1 MiB limit", i, err)
		}
		wal := sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
		if used := checkedRoomSize(t, st) - wal; used > maxBytes {
			t.Errorf("%d bytes of content are above the limit", used)
		}
		return
	}
	t.Fatal("the room never filled")
}
