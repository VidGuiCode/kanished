package store

import (
	"context"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// openRooms returns how many rooms the store holds open.
func openRooms(st *Store) int {
	st.mu.Lock()
	defer st.mu.Unlock()
	return len(st.rooms)
}

// TestOpenRoomsCapped opens more rooms than the cap: the least recently used idle ones are closed
// with their data and activity on disk, and a room in use stays open (D-030).
func TestOpenRoomsCapped(t *testing.T) {
	st := newTestStore(t)
	st.maxOpen = 3
	ctx := context.Background()
	ids := make([]string, 6)
	for i := range ids {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = id
		createTestRoom(t, st, id)
		appendEventsAt(t, st, id, 1, int64(100+i))
		// Kept in memory only: it reaches the disk when the room is closed.
		if err := st.Touch(ctx, id, 1795770000000+int64(1000+i)); err != nil {
			t.Fatal(err)
		}
		if n := openRooms(st); n > 3 {
			t.Fatalf("%d rooms open after room %d, want at most 3", n, i+1)
		}
	}

	busy, err := st.acquire(ctx, ids[0])
	if err != nil {
		t.Fatal(err)
	}
	for i, id := range ids {
		envs, lastSeq, err := st.Events(ctx, id, 0, 10)
		if err != nil || len(envs) != 1 || lastSeq != 1 || envs[0].TS != int64(100+i) {
			t.Fatalf("room %d after it was closed: %+v lastSeq %d, %v", i, envs, lastSeq, err)
		}
		m, err := st.Room(ctx, id)
		if err != nil || m.LastActivityAt != 1795770000000+int64(1000+i) {
			t.Fatalf("room %d activity = %d, %v; want the time kept in memory", i, m.LastActivityAt, err)
		}
	}
	if n := openRooms(st); n > 3 {
		t.Errorf("%d rooms open, want at most 3", n)
	}
	st.mu.Lock()
	same := st.rooms[ids[0]] == busy
	st.mu.Unlock()
	if !same {
		t.Error("a room in use was closed")
	}
	st.release(busy)
}

// TestSmallPageCache checks the page cache of an open room, also of one opened for a full disk: 50
// rooms with SQLite's 2 MB each would not fit into the memory the server is made for (D-030).
func TestSmallPageCache(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	path := st.roomPath(testRoomID)
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	for name, dsn := range map[string]string{"normal": dsn(path, false), "full disk": dsnFullDisk(path)} {
		db, err := openRoomFile(t.Context(), dsn)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var size int
		if err := db.QueryRowContext(t.Context(), `PRAGMA cache_size`).Scan(&size); err != nil || size != -128 {
			t.Errorf("%s: cache_size %d, %v, want -128", name, size, err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
