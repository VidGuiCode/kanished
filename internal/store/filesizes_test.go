package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// allFiles is the size of the data files on the disk.
func allFiles(t *testing.T, st *Store) int64 {
	t.Helper()
	var n int64
	for _, pattern := range []string{"rooms/*.db*", "instance.db*"} {
		paths, err := filepath.Glob(filepath.Join(st.dataDir, pattern))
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

// TestUsedSize: after every change the quick count is that of a look at the whole folder, and never below the
// files.
func TestUsedSize(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	in := openTestInstance(t, st.dataDir)
	if _, err := st.TotalSize(ctx); err != nil {
		t.Fatal(err)
	}
	last := int64(0)
	check := func(what string, err error) int64 {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		used, err := st.UsedSize()
		if err != nil {
			t.Fatal(err)
		}
		if files := allFiles(t, st); used < files {
			t.Errorf("%s: %d counted, the files have %d", what, used, files)
		}
		if total, err := st.TotalSize(ctx); err != nil || total != used {
			t.Errorf("%s: %d counted, a look at the folder gives %d, %v", what, used, total, err)
		}
		grown := used - last
		last = used
		return grown
	}
	const other = "BBBBBBBBBBBBBBBBBBBBBA"
	check("an empty folder", nil)
	createTestRoom(t, st, testRoomID)
	if grown := check("a new room", nil); grown < 32<<10 {
		t.Errorf("a new room counts %d bytes", grown)
	}
	createTestRoom(t, st, other)
	check("another one", nil)

	edit := linkCred(st, testRoomID, RoleEdit)
	batch := func(n, size int) []NewEvent {
		evs := make([]NewEvent, n)
		for i := range evs {
			id, err := crypto.NewID(16)
			if err != nil {
				t.Fatal(err)
			}
			evs[i] = NewEvent{ID: id, Blob: strings.Repeat("x", size)}
		}
		return evs
	}
	for i := range 30 { // the WAL is moved into the file several times meanwhile
		_, err := st.AppendEvents(ctx, testRoomID, edit, batch(1+i%7*10, 1000), int64(i))
		if grown := check(fmt.Sprintf("batch %d", i), err); i == 0 && grown < 1000 {
			t.Errorf("an event of 1000 bytes counts %d", grown)
		}
	}
	_, err := st.AppendEvents(ctx, testRoomID, edit, batch(60, 60_000), 40)
	if grown := check("a large batch", err); grown < 60*60_000 {
		t.Errorf("%d bytes count %d", 60*60_000, grown)
	}
	_, err = st.PutSnapshot(ctx, testRoomID, edit, 100, strings.Repeat("s", 1<<20), 1, 50)
	check("a snapshot", err)

	st.SetLimits(1 << 20)
	if _, err := st.AppendEvents(ctx, other, linkCred(st, other, RoleEdit), batch(100, 10_400), 60); err == nil {
		t.Fatal("the batch fits, so nothing was rolled back")
	}
	check("a refused batch", nil)
	st.SetLimits(0)

	nt, _ := tokenFor(t, "local", "edit", "edit", 1)
	mustCreateToken(t, st, nt, 1)
	check("a token", nil)
	check("activity", st.Touch(ctx, testRoomID, 1795770060000))
	for i := range 3 {
		addRecord(t, in, MyBoards, day0)
		if grown := check("a record", nil); grown < 4096 {
			t.Errorf("record %d counts %d", i, grown)
		}
		// What is only in the WAL would make the file grow later, when nobody counts on it.
		if wal := sumFiles(t, st.dataDir, "instance.db-wal"); wal != 0 {
			t.Errorf("record %d: %d bytes are still in the WAL", i, wal)
		}
	}

	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	if grown := check("closed rooms", nil); grown >= 0 {
		t.Errorf("closed rooms take %d more: their WAL is gone", grown)
	}
	if used, files := last, allFiles(t, st); used != files {
		t.Errorf("%d counted without open rooms, the files have %d", used, files)
	}
	_, err = st.Room(ctx, testRoomID)
	check("open again", err)
	if grown := check("a deleted room", st.DeleteRoom(ctx, testRoomID)); grown > -60*60_000 {
		t.Errorf("a deleted room of more than 3.6 MB gives %d bytes back", -grown)
	}
	// Gone without a word to the store: a look at the folder finds it.
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	if err := os.Remove(st.roomPath(other)); err != nil {
		t.Fatal(err)
	}
	if total, err := st.TotalSize(ctx); err != nil || total != allFiles(t, st) {
		t.Errorf("after a file was removed by hand: %d, %v; the files have %d", total, err, allFiles(t, st))
	}
}

// TestUsedSizeCancelled: a change counts also when its request is over at that moment, and so does what stays in the
// WAL when that cannot be emptied.
func TestUsedSizeCancelled(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	for name, measure := range map[string]func(context.Context, *roomDB, string){"refreshSize": st.refreshSize, "emptyWAL": st.emptyWAL} {
		before := st.files.sum()
		if _, err := r.db.Exec(`UPDATE room SET last_activity_at = last_activity_at + 1`); err != nil {
			t.Fatal(err)
		}
		r.mu.Lock()
		measure(cancelled, r, testRoomID)
		r.mu.Unlock()
		if after := st.files.sum(); after < before+4096 {
			t.Errorf("%s: %d → %d bytes, want the page that was written", name, before, after)
		}
	}
}

// wantCounted checks that the quick count is that of the files.
func wantCounted(t *testing.T, st *Store, what string) {
	t.Helper()
	if used, err := st.UsedSize(); err != nil || used != allFiles(t, st) {
		t.Errorf("%s: %d counted, %v; the files have %d", what, used, err, allFiles(t, st))
	}
}

// untilFile is a context that ends when the file at path is there.
type untilFile struct {
	context.Context
	path string
}

func (c untilFile) Err() error {
	if _, err := os.Stat(c.path); err == nil {
		return context.Canceled
	}
	return nil
}

func (c untilFile) Done() <-chan struct{} {
	done := make(chan struct{})
	if c.Err() != nil {
		close(done)
	}
	return done
}

// TestUsedSizeNotOpened: a new room counts also when it is made but cannot be opened.
func TestUsedSizeNotOpened(t *testing.T) {
	st := newTestStore(t)
	hashes := map[Role]string{RoleView: newHash(t), RoleEdit: newHash(t), RoleOwner: newHash(t)}
	if err := st.CreateRoom(untilFile{t.Context(), st.roomPath(testRoomID)}, testRoomID, hashes, 1, 1); err != nil {
		t.Fatal(err)
	}
	if n := openRooms(st); n != 0 || allFiles(t, st) == 0 {
		t.Fatalf("%d rooms are open, %d bytes: this test shows nothing", n, allFiles(t, st))
	}
	wantCounted(t, st, "a room that is not open")
}

// TestUsedSizeUnsaved: another program that reads a room, such as a backup, keeps its WAL there after the store
// closed the file. What the store writes there later counts too.
func TestUsedSizeUnsaved(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	closeAll(st)
	other, err := openRoomFile(t.Context(), dsn(st.roomPath(testRoomID), false))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	st.measureRoom(testRoomID, 0)
	before := st.files.sum()
	st.unsaved[testRoomID] = roomUsed
	st.saveActivity()
	if len(st.unsaved) != 0 || allFiles(t, st) <= before {
		t.Fatalf("%d rooms with activity to write, %d bytes, before %d: this test shows nothing", len(st.unsaved), allFiles(t, st), before)
	}
	wantCounted(t, st, "after the activity was written")
}

// TestEmptyWALs: as many WAL files of open rooms go as it needs, and none when all are not enough. That is no use of
// a room.
func TestEmptyWALs(t *testing.T) {
	st := newTestStore(t)
	ids := []string{testRoomID, "BBBBBBBBBBBBBBBBBBBBBA", "CCCCCCCCCCCCCCCCCCCCCA"}
	for _, id := range ids {
		createTestRoom(t, st, id)
		for i := range 20 {
			if _, _, _, err := st.AppendEvent(t.Context(), id, fmt.Sprintf("%021dA", i), linkCred(st, id, RoleEdit), "x", 1); err != nil {
				t.Fatal(err)
			}
		}
	}
	wals := func() int64 {
		return sumFiles(t, filepath.Join(st.dataDir, "rooms"), ids[0]+".db-wal", ids[1]+".db-wal", ids[2]+".db-wal")
	}
	before, full := wals(), allFiles(t, st)
	if before < 3*20*4096 {
		t.Fatalf("the WAL files have only %d bytes", before)
	}
	used, err := st.UsedSize()
	if err != nil {
		t.Fatal(err)
	}
	st.EmptyWALs(t.Context(), used-before-1)
	if n := wals(); n != before {
		t.Errorf("%d bytes are left of %d, although that is not enough", n, before)
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	st.EmptyWALs(cancelled, used-before)
	if n := wals(); n != before {
		t.Errorf("%d bytes are left of %d for a request that is over", n, before)
	}
	st.EmptyWALs(t.Context(), used-1)
	if n := wals(); n != before*2/3 {
		t.Errorf("%d bytes are left of %d, want one of three files gone", n, before)
	}
	last := time.Now().Add(-time.Hour)
	st.mu.Lock()
	for _, r := range st.rooms {
		r.lastUsed = last
	}
	st.mu.Unlock()
	st.EmptyWALs(t.Context(), used-before)
	if n := wals(); n != 0 {
		t.Errorf("%d bytes are left", n)
	}
	after, err := st.UsedSize()
	if err != nil || after != used-before || allFiles(t, st) >= full {
		t.Errorf("%d counted, %v; want %d", after, err, used-before)
	}
	st.mu.Lock()
	for id, r := range st.rooms {
		if r.refs != 0 || !r.lastUsed.Equal(last) {
			t.Errorf("room %s: %d uses, last %v; want 0, %v", id, r.refs, r.lastUsed, last)
		}
	}
	st.mu.Unlock()
	for _, id := range ids {
		if evs, _, err := st.EventsPage(t.Context(), id, 0, 100, 1<<20); err != nil || len(evs) != 20 {
			t.Errorf("room %s: %d events, %v", id, len(evs), err)
		}
	}
}

// TestUsedSizeParallel: rooms that are written, closed, deleted and measured at the same time count right in the
// end.
func TestUsedSizeParallel(t *testing.T) {
	st := newTestStore(t)
	var wg sync.WaitGroup
	for i := range 8 {
		id := fmt.Sprintf("%021dA", i)
		createTestRoom(t, st, id)
		edit := linkCred(st, id, RoleEdit)
		wg.Go(func() {
			for j := range 40 {
				event := fmt.Sprintf("%021dA", j)
				if _, _, _, err := st.AppendEvent(t.Context(), id, event, edit, strings.Repeat("x", 9000), 1); err != nil {
					t.Error(err)
				}
			}
			if i%2 == 0 {
				if err := st.DeleteRoom(t.Context(), id); err != nil {
					t.Error(err)
				}
			}
		})
	}
	for range 2 {
		wg.Go(func() {
			for range 50 {
				if _, err := st.TotalSize(t.Context()); err != nil {
					t.Error(err)
				}
				used, err := st.UsedSize()
				if err != nil {
					t.Error(err)
				}
				wals, _ := st.files.withWAL()
				st.EmptyWALs(t.Context(), used-wals/2)
				st.closeIdle(time.Now().Add(time.Hour), time.Minute)
			}
		})
	}
	wg.Wait()
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	if used, err := st.UsedSize(); err != nil || used != allFiles(t, st) || len(st.files.paths()) != 4 {
		t.Errorf("%d counted in %d rooms, %v; 4 rooms have %d", used, len(st.files.paths()), err, allFiles(t, st))
	}
}
