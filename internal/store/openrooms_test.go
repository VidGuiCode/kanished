package store

import (
	"context"
	"errors"
	"os"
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

// evictTestRoom creates a room and takes it out of the cache as opening another room over the cap
// does. The caller passes the result to closeRooms.
func evictTestRoom(t *testing.T, st *Store, roomID string) []idleRoom {
	t.Helper()
	createTestRoom(t, st, roomID)
	st.mu.Lock()
	defer st.mu.Unlock()
	most := st.maxOpen
	st.maxOpen = 1
	evicted := st.evictLocked()
	st.maxOpen = most
	if len(evicted) != 1 || evicted[0].id != roomID {
		t.Fatalf("evicted %v, want the test room", evicted)
	}
	return evicted
}

// within fails the test when f takes longer than a few seconds.
func within(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("%s hangs", what)
	}
}

// TestClosingRoomOpensAfterwards asks for a room between its eviction and the end of its closing:
// the change waits, because what closing writes would make it fail with "database is locked".
// Other rooms do not wait, and the wait ends with the request.
func TestClosingRoomOpensAfterwards(t *testing.T) {
	st := newTestStore(t)
	other, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	evicted := evictTestRoom(t, st, testRoomID)
	const active = 1795770000000 + 120_000
	evicted[0].r.memAct.Store(active) // closing writes this

	changed := make(chan error, 1)
	reading := make(chan struct{})
	go func() {
		changed <- func() error {
			r, err := st.acquire(context.Background(), testRoomID)
			if err != nil {
				return err
			}
			defer st.release(r)
			tx, err := r.db.Begin()
			if err != nil {
				return err
			}
			defer func() { _ = tx.Rollback() }()
			var at int64
			if err := tx.QueryRow(`SELECT last_activity_at FROM room WHERE id = 1`).Scan(&at); err != nil {
				return err
			}
			close(reading)
			time.Sleep(50 * time.Millisecond)
			if _, err := tx.Exec(`UPDATE room SET last_seq = 1 WHERE id = 1`); err != nil {
				return err
			}
			if at != active {
				return errors.New("the activity kept in memory was not on disk yet")
			}
			return tx.Commit()
		}()
	}()
	select {
	case <-reading:
		t.Error("the room was opened again before it was closed")
	case <-time.After(100 * time.Millisecond):
	}
	within(t, "another room beside one being closed", func() { createTestRoom(t, st, other) })
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	within(t, "a request whose client went away", func() {
		if _, err := st.Room(ctx, testRoomID); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("Room after its context ended = %v, want DeadlineExceeded", err)
		}
	})
	st.closeRooms(evicted)
	within(t, "the change", func() {
		if err := <-changed; err != nil {
			t.Errorf("change of a room that was being closed: %v", err)
		}
	})
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.closing) != 0 {
		t.Errorf("%d rooms still marked as being closed", len(st.closing))
	}
}

// TestCloseBesideClosingRoom closes the store while a request waits for a room that is being closed.
func TestCloseBesideClosingRoom(t *testing.T) {
	st := newTestStore(t)
	evicted := evictTestRoom(t, st, testRoomID)
	waiting := make(chan error, 1)
	go func() {
		_, err := st.Room(context.Background(), testRoomID)
		waiting <- err
	}()
	time.Sleep(50 * time.Millisecond)
	within(t, "Close", func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	within(t, "the request", func() {
		if err := <-waiting; !errors.Is(err, ErrClosed) {
			t.Errorf("Room while the store closed = %v, want ErrClosed", err)
		}
	})
	within(t, "closing the room", func() { st.closeRooms(evicted) })
}

// TestCloseIdleOneByOne lets the closing of one idle room hang: the other idle rooms stay usable.
func TestCloseIdleOneByOne(t *testing.T) {
	st := newTestStore(t)
	const n = 8
	var ids []string
	for range n {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		createTestRoom(t, st, id)
		ids = append(ids, id)
	}
	st.mu.Lock()
	slow := st.rooms[ids[0]]
	st.mu.Unlock()
	slow.mu.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	}()
	closing := func() (n int, slow bool) {
		st.mu.Lock()
		defer st.mu.Unlock()
		_, slow = st.closing[ids[0]]
		return len(st.closing), slow
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if n, slow := closing(); slow {
			if n != 1 {
				t.Errorf("%d rooms cannot be opened while one is being closed, want 1", n)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the idle room is not being closed")
		}
	}
	slow.mu.Unlock()
	within(t, "closeIdle", func() { <-done })
	if n := openRooms(st); n != 0 {
		t.Errorf("%d rooms open after closeIdle, want 0", n)
	}
}

// TestDeleteRoomBesideOpening deletes a room while it is being closed, and asks for a room while it
// is being deleted: nobody gets a connection to a deleted file.
func TestDeleteRoomBesideOpening(t *testing.T) {
	st := newTestStore(t)
	evicted := evictTestRoom(t, st, testRoomID)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	within(t, "DeleteRoom of a room being closed", func() {
		if err := st.DeleteRoom(ctx, testRoomID); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("DeleteRoom of a room being closed = %v, want to wait", err)
		}
	})
	st.closeRooms(evicted)

	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	r.mu.Lock() // an operation in progress: DeleteRoom waits for it
	deleted, asked := make(chan error, 1), make(chan error, 1)
	go func() { deleted <- st.DeleteRoom(context.Background(), testRoomID) }()
	for deadline := time.Now().Add(5 * time.Second); openRooms(st) > 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("DeleteRoom did not begin")
		}
	}
	go func() {
		_, err := st.Room(context.Background(), testRoomID)
		asked <- err
	}()
	time.Sleep(50 * time.Millisecond)
	r.mu.Unlock()
	st.release(r)
	within(t, "DeleteRoom", func() {
		if err := <-deleted; err != nil {
			t.Error(err)
		}
	})
	within(t, "the request", func() {
		if err := <-asked; !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("Room beside DeleteRoom = %v, want ErrRoomNotFound", err)
		}
	})
	if n := openRooms(st); n != 0 {
		t.Errorf("%d rooms open after DeleteRoom, want 0", n)
	}
	if _, err := os.Stat(st.roomPath(testRoomID)); !os.IsNotExist(err) {
		t.Errorf("the room file still exists: %v", err)
	}
}
