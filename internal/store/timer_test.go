package store

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// roomFiles returns the name and content of every file in the rooms folder.
func roomFiles(t *testing.T, st *Store) map[string]string {
	t.Helper()
	files := map[string]string{}
	for _, name := range filesLeft(t, st) {
		b, err := os.ReadFile(filepath.Join(st.dataDir, "rooms", name))
		if err != nil {
			t.Fatal(err)
		}
		files[name] = string(b)
	}
	return files
}

// wantSameFiles checks that the rooms folder is as it was before.
func wantSameFiles(t *testing.T, st *Store, before map[string]string) {
	t.Helper()
	after := roomFiles(t, st)
	for name, content := range before {
		if after[name] != content {
			t.Errorf("%s was changed", name)
		}
	}
	for name := range after {
		if _, ok := before[name]; !ok {
			t.Errorf("%s was made", name)
		}
	}
}

// closeAll closes every open room.
func closeAll(st *Store) { st.closeIdle(time.Now().Add(time.Hour), time.Minute) }

// listed returns the ids that ListRooms returns.
func listed(t *testing.T, st *Store) []string {
	t.Helper()
	rooms, err := st.ListRooms(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, m := range rooms {
		ids = append(ids, m.ID)
	}
	return ids
}

func TestStoreListRooms(t *testing.T) {
	var log strings.Builder
	st, err := Open(t.TempDir(), slog.New(slog.NewTextHandler(&log, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	want := map[string]RoomMeta{}
	for i, id := range []string{testRoomID, strings.Repeat("B", 21) + "A", strings.Repeat("C", 21) + "A"} {
		createTestRoom(t, st, id)
		appendEventsAt(t, st, id, i, 5)
		if err := st.SetInactivity(t.Context(), id, linkCred(st, id, RoleOwner), 90, 1); err != nil {
			t.Fatal(err)
		}
		active := 1795770000000 + int64(i)*1000 // in memory only
		if err := st.Touch(t.Context(), id, active); err != nil {
			t.Fatal(err)
		}
		want[id] = RoomMeta{ID: id, CreatedAt: 1795770000000, LastActivityAt: active, InactivityDays: 90, LastSeq: int64(i)}
	}
	check := func(what string) {
		t.Helper()
		rooms, err := st.ListRooms(t.Context())
		if err != nil || len(rooms) != len(want) {
			t.Fatalf("%s: %d rooms, %v; want %d", what, len(rooms), err, len(want))
		}
		for _, m := range rooms {
			if m != want[m.ID] {
				t.Errorf("%s: %+v, want %+v", what, m, want[m.ID])
			}
		}
	}
	check("open rooms")
	if n := openRooms(st); n != 3 {
		t.Errorf("%d rooms open, want the 3 that were", n)
	}

	closeAll(st)
	dir := filepath.Join(st.dataDir, "rooms")
	for name, content := range map[string]string{
		"notes.txt": "x", "short.db": "x", ".db": "x", testRoomID + ".db.bak": "x", // no names of a room
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	before := roomFiles(t, st)
	log.Reset()
	check("closed rooms")
	if n := openRooms(st); n != 0 {
		t.Errorf("listing left %d rooms open", n)
	}
	wantSameFiles(t, st, before)
	if log.Len() > 0 {
		t.Errorf("log: %s", log.String())
	}

	// What is no room, or none that this version knows, is left out and left alone.
	good, err := os.ReadFile(st.roomPath(testRoomID))
	if err != nil {
		t.Fatal(err)
	}
	put := func(letter, content string) string {
		id := strings.Repeat(letter, 21) + "A"
		if err := os.WriteFile(st.roomPath(id), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return id
	}
	put("D", "this is no database at all")
	put("E", "")
	put("F", string(good[:5000])) // cut off
	put("G", string(good))        // the copy of another room
	for letter, stmt := range map[string]string{"H": `PRAGMA user_version = 99`, "I": `DELETE FROM room`, "J": `PRAGMA user_version = 0`} {
		id := put(letter, string(good))
		db, err := sql.Open("sqlite", dsn(st.roomPath(id), false))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`UPDATE room SET room_id = ?`, id); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(st.roomPath(strings.Repeat("K", 21)+"A"), 0o700); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(st.roomPath(strings.Repeat("K", 21) + "A")) }()
	stat := func() (names []string) {
		for _, name := range filesLeft(t, st) {
			info, err := os.Stat(filepath.Join(dir, name))
			if err != nil {
				t.Fatal(err)
			}
			names = append(names, name+info.ModTime().String())
		}
		return names
	}
	was := stat()
	check("beside broken files")
	if now := stat(); !slices.Equal(now, was) {
		t.Errorf("files were %v, are %v", was, now)
	}
	if got := log.String(); strings.Count(got, "\n") != 1 || !strings.Contains(got, "files=7") || strings.Contains(got, "AAAA") {
		t.Errorf("want one line with the number 7 and no id: %s", got)
	}
}

// TestListRoomsAfterKill: what a killed server left in the -wal file counts, and stays there.
func TestListRoomsAfterKill(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	closeAll(st)
	appendEventsAt(t, st, testRoomID, 5, 1)
	if err := st.Touch(t.Context(), testRoomID, 1795770000000+3_600_000); err != nil {
		t.Fatal(err)
	}
	for name, suffixes := range map[string][]string{"all files": {"", "-wal", "-shm"}, "without the index": {"", "-wal"}} {
		t.Run(name, func(t *testing.T) {
			killed := newTestStore(t)
			for _, suffix := range suffixes {
				b, err := os.ReadFile(st.roomPath(testRoomID) + suffix)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(killed.roomPath(testRoomID)+suffix, b, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			before := roomFiles(t, killed)
			m, err := killed.RoomTimer(t.Context(), testRoomID)
			if err != nil || m.LastSeq != 5 || m.LastActivityAt != 1795770000000+3_600_000 {
				t.Errorf("RoomTimer = %+v, %v; want what stands in the -wal file", m, err)
			}
			after := roomFiles(t, killed)
			for _, name := range []string{testRoomID + ".db", testRoomID + ".db-wal"} {
				if after[name] != before[name] {
					t.Errorf("%s was changed", name)
				}
			}
			if m, err := killed.Room(t.Context(), testRoomID); err != nil || m.LastSeq != 5 {
				t.Errorf("the room afterwards: %+v, %v", m, err)
			}
			closeAll(killed)
			if left := filesLeft(t, killed); !slices.Equal(left, []string{testRoomID + ".db"}) {
				t.Errorf("files after the room was used: %v", left)
			}
		})
	}
}

// TestListRoomsMigratesNothing: a room of an older version is listed as it is.
func TestListRoomsMigratesNothing(t *testing.T) {
	for version, ddl := range map[int]string{1: oldDDLV1, 2: oldDDLV2} {
		st := newTestStore(t)
		writeOldRoom(t, st, ddl, version,
			`INSERT INTO credentials (id, hash, role, created_at) VALUES ('link:edit', ?, 'edit', 5)`)
		before := roomFiles(t, st)
		if ids := listed(t, st); !slices.Equal(ids, []string{testRoomID}) {
			t.Errorf("version %d: listed %v", version, ids)
		}
		wantSameFiles(t, st, before)
	}
}

// TestStoreListRoomsSkipsDeleting: a deleted room whose file is still there is not listed.
func TestStoreListRoomsSkipsDeleting(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
		t.Fatal(err)
	}
	if len(filesLeft(t, st)) == 0 {
		t.Fatal("the files are gone already: the test proves nothing")
	}
	if ids := listed(t, st); len(ids) != 0 {
		t.Errorf("listed %v, want none", ids)
	}
	st.release(r)
	wantDeleted(t, st)
}

// TestRoomTimerAlone: a file that is being closed is not read, and listings and requests beside each other do
// not disturb each other.
func TestRoomTimerAlone(t *testing.T) {
	st := newTestStore(t)
	evicted := evictTestRoom(t, st, testRoomID)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := st.RoomTimer(ctx, testRoomID); !errors.Is(err, context.Canceled) {
		t.Errorf("RoomTimer of a room that is being closed = %v, want a wait", err)
	}
	if _, err := st.ListRooms(ctx); !errors.Is(err, context.Canceled) {
		t.Errorf("ListRooms = %v, want canceled", err)
	}
	st.closeRooms(evicted)

	// Requests and listings beside each other, with rooms that are closed all the time.
	hash := linkCred(st, testRoomID, RoleEdit)
	done := make(chan error)
	go func() {
		for range 200 {
			if _, err := st.ListRooms(context.Background()); err != nil {
				done <- err
				return
			}
			closeAll(st)
		}
		done <- nil
	}()
	for i := range 200 {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := st.AppendEvent(t.Context(), testRoomID, id, hash, "blob", int64(i)); err != nil {
			t.Errorf("event %d beside a listing: %v", i, err)
			break
		}
	}
	if err := <-done; err != nil {
		t.Errorf("ListRooms: %v", err)
	}
	if m, err := st.RoomTimer(t.Context(), testRoomID); err != nil || m.LastSeq != 200 {
		t.Errorf("RoomTimer = %+v, %v; want 200 events", m, err)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.closing) != 0 {
		t.Errorf("%d rooms are still marked as closing", len(st.closing))
	}
}

// TestJanitorWritesActivity: activity that could not be written when the room was closed is kept, and the
// janitor writes it when that works again. One room that still refuses does not stop the others.
func TestJanitorWritesActivity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		st := newTestStore(t)
		ids := []string{testRoomID, strings.Repeat("B", 21) + "A", strings.Repeat("C", 21) + "A"}
		run := func(id, stmt string) {
			t.Helper()
			db, err := sql.Open("sqlite", dsn(st.roomPath(id), false))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(stmt); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
		}
		for _, id := range ids {
			createTestRoom(t, st, id)
			closeAll(st)
			run(id, `CREATE TRIGGER refuse BEFORE UPDATE OF last_activity_at ON room BEGIN SELECT RAISE(FAIL, 'refused'); END`)
			if err := st.Touch(t.Context(), id, roomUsed); err == nil {
				t.Fatal("the activity was written: the test proves nothing")
			}
		}
		pass := func(d time.Duration, unsaved int) {
			t.Helper()
			time.Sleep(d)
			synctest.Wait()
			for _, id := range ids {
				if m, err := st.RoomTimer(t.Context(), id); err != nil || m.LastActivityAt != roomUsed {
					t.Errorf("last activity %d, %v; want %d", m.LastActivityAt, err, roomUsed)
				}
			}
			st.mu.Lock()
			defer st.mu.Unlock()
			if len(st.rooms) != 0 || len(st.closing) != 0 || len(st.unsaved) != unsaved {
				t.Errorf("%d rooms open, %d closing, %d with activity to write; want 0, 0 and %d", len(st.rooms), len(st.closing), len(st.unsaved), unsaved)
			}
		}
		pass(10*time.Minute, 3)
		run(ids[0], `DROP TRIGGER refuse`)
		run(ids[1], `DROP TRIGGER refuse`)
		pass(time.Minute, 1)
	})
}

func TestRoomTimerUnknown(t *testing.T) {
	st := newTestStore(t)
	if err := os.WriteFile(filepath.Join(st.dataDir, "x.db"), []byte("outside the folder of the rooms"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{testRoomID, "", "../x", "notes.txt"} {
		if _, err := st.RoomTimer(t.Context(), id); !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("RoomTimer(%q) = %v, want ErrRoomNotFound", id, err)
		}
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RoomTimer(t.Context(), testRoomID); !errors.Is(err, ErrClosed) {
		t.Errorf("after Close: %v, want ErrClosed", err)
	}
}

func TestStoreSetInactivity(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	owner := linkCred(st, testRoomID, RoleOwner)
	last := int64(1795770000000)
	days := func() int {
		t.Helper()
		m, err := st.Room(t.Context(), testRoomID)
		if err != nil {
			t.Fatal(err)
		}
		if m.LastActivityAt != last {
			t.Errorf("last activity %d, want %d: only a stored change counts", m.LastActivityAt, last)
		}
		return m.InactivityDays
	}
	for _, n := range []int{7, 90, 180, 30} {
		last += 1000
		if err := st.SetInactivity(t.Context(), testRoomID, owner, n, last); err != nil || days() != n {
			t.Errorf("SetInactivity(%d) = %v, stored %d", n, err, days())
		}
	}
	for _, n := range []int{0, 45, -1, 181} {
		if err := st.SetInactivity(t.Context(), testRoomID, owner, n, last+1000); !errors.Is(err, ErrBadInactivity) || days() != 30 {
			t.Errorf("SetInactivity(%d) = %v, stored %d; want ErrBadInactivity and 30", n, err, days())
		}
	}
	if err := st.SetInactivity(t.Context(), testRoomID, linkCred(st, testRoomID, RoleEdit), 7, last+1000); !errors.Is(err, ErrForbidden) || days() != 30 {
		t.Errorf("with the join link: %v, stored %d; want ErrForbidden", err, days())
	}
	stale := owner
	stale.hash = strings.Repeat("0", 64)
	if err := st.SetInactivity(t.Context(), testRoomID, stale, 7, last+1000); !errors.Is(err, ErrUnauthorized) || days() != 30 {
		t.Errorf("with a replaced link: %v, stored %d; want ErrUnauthorized", err, days())
	}
	if err := st.SetInactivity(t.Context(), strings.Repeat("B", 21)+"A", owner, 7, last+1000); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("unknown room: %v, want ErrRoomNotFound", err)
	}
}
