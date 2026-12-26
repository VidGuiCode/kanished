package store

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// filesLeft returns the names in the rooms folder.
func filesLeft(t *testing.T, st *Store) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(st.dataDir, "rooms"))
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// wantDeleted checks that nothing of the only room is left, on disk and in the store, also after the
// store closed all it has.
func wantDeleted(t *testing.T, st *Store) {
	t.Helper()
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	if left := filesLeft(t, st); len(left) != 0 {
		t.Errorf("files left: %v", left)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.rooms) != 0 || len(st.closing) != 0 || len(st.deleted) != 0 {
		t.Errorf("%d open, %d closing and %d deleted rooms, want none", len(st.rooms), len(st.closing), len(st.deleted))
	}
}

// useRoom calls the methods that a request uses and returns their errors.
func useRoom(st *Store, cred Credential) map[string]error {
	ctx := context.Background()
	out := map[string]error{}
	_, out["Room"] = st.Room(ctx, testRoomID)
	_, out["Authenticate"] = st.Authenticate(ctx, testRoomID, cred.hash)
	out["Touch"] = st.Touch(ctx, testRoomID, 1795770000000+120_000)
	id, err := crypto.NewID(16)
	if err != nil {
		return map[string]error{"NewID": err}
	}
	_, _, _, out["AppendEvent"] = st.AppendEvent(ctx, testRoomID, id, cred, "blob", 1)
	return out
}

// wantNotFound checks that a deleted room is unknown to every method at once, without a wait.
func wantNotFound(t *testing.T, st *Store, cred Credential) {
	t.Helper()
	within(t, "a request for a deleted room", func() {
		for name, err := range useRoom(st, cred) {
			if !errors.Is(err, ErrRoomNotFound) {
				t.Errorf("%s of a deleted room = %v, want ErrRoomNotFound", name, err)
			}
		}
		if err := st.DeleteRoom(context.Background(), testRoomID); !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("DeleteRoom again = %v, want ErrRoomNotFound", err)
		}
	})
}

// waitFor waits until cond is true; cond runs under st.mu.
func waitFor(t *testing.T, st *Store, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		st.mu.Lock()
		ok := cond()
		st.mu.Unlock()
		if ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s did not happen", what)
		}
	}
}

// blockRemoval puts a folder that is not empty in the place of a room's file, so it cannot be removed. The
// returned function empties it.
func blockRemoval(t *testing.T, path string) (unblock func()) {
	t.Helper()
	inside := filepath.Join(path, "x")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(inside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := os.Remove(inside); err != nil {
			t.Fatal(err)
		}
	}
}

// TestDeleteRoomWaitsForReference deletes a room with an operation in progress: the room is gone for
// everybody else at once, the operation can go on, and the files go when it ends. The counts follow.
func TestDeleteRoomWaitsForReference(t *testing.T) {
	st := newTestStore(t)
	ctx := t.Context()
	createTestRoom(t, st, testRoomID)
	cred := linkCred(st, testRoomID, RoleEdit)
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	r.memAct.Store(1795770000000 + 30_000) // nobody writes this any more
	within(t, "DeleteRoom", func() {
		if err := st.DeleteRoom(ctx, testRoomID); err != nil {
			t.Error(err)
		}
	})
	wantNotFound(t, st, cred)
	if n := openRooms(st); n != 0 {
		t.Errorf("%d rooms that a request can get, want 0", n)
	}
	st.release(second)
	if _, err := r.db.Exec(`UPDATE room SET last_seq = 7 WHERE id = 1`); err != nil {
		t.Errorf("a write in progress: %v", err)
	}
	var seq int
	if err := r.db.QueryRow(`SELECT last_seq FROM room WHERE id = 1`).Scan(&seq); err != nil || seq != 7 {
		t.Errorf("a read in progress: %d, %v", seq, err)
	}
	st.release(r)
	if err := r.db.Ping(); err == nil {
		t.Error("the database is still open, so its removed files keep their space on the disk")
	}
	wantDeleted(t, st)
	wantNotFound(t, st, cred)
	if n, err := st.CountRooms(ctx); err != nil || n != 0 {
		t.Errorf("CountRooms = %d, %v, want 0", n, err)
	}
	if n, err := st.TotalSize(ctx); err != nil || n != 0 {
		t.Errorf("TotalSize = %d, %v, want 0", n, err)
	}
	createTestRoom(t, st, testRoomID) // the id is free again
	if m, err := st.Room(ctx, testRoomID); err != nil || m.LastSeq != 0 {
		t.Errorf("a new room with the id: %+v, %v", m, err)
	}
}

// TestJanitorWaitsForReference lets the janitor run while an operation still uses a deleted room.
func TestJanitorWaitsForReference(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		st := newTestStore(t)
		createTestRoom(t, st, testRoomID)
		r, err := st.acquire(t.Context(), testRoomID)
		if err != nil {
			t.Fatal(err)
		}
		if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Minute)
		synctest.Wait()
		var seq int
		if err := r.db.QueryRow(`SELECT last_seq FROM room WHERE id = 1`).Scan(&seq); err != nil {
			t.Errorf("a read in progress: %v", err)
		}
		if _, err := os.Stat(st.roomPath(testRoomID)); err != nil {
			t.Errorf("the file of a room in use: %v", err)
		}
		st.release(r)
		wantDeleted(t, st)
	})
}

// TestDeleteRoomOutsideRooms: an id that is a path removes nothing outside the rooms folder.
func TestDeleteRoomOutsideRooms(t *testing.T) {
	st := newTestStore(t)
	outside := filepath.Join(st.dataDir, "x.db")
	if err := os.WriteFile(outside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteRoom(t.Context(), "../x"); !errors.Is(err, ErrRoomNotFound) {
		t.Errorf("DeleteRoom = %v, want ErrRoomNotFound", err)
	}
	if _, err := os.Stat(outside); err != nil {
		t.Errorf("the file outside: %v", err)
	}
}

// TestDeleteRoomBesideAppend deletes a room while an append waits for its turn: the append is stored as
// usual and is no error.
func TestDeleteRoomBesideAppend(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	cred := linkCred(st, testRoomID, RoleEdit)
	st.mu.Lock()
	r := st.rooms[testRoomID]
	st.mu.Unlock()
	r.mu.Lock()
	appended := make(chan error, 1)
	go func() {
		_, _, _, err := st.AppendEvent(context.Background(), testRoomID, "BBBBBBBBBBBBBBBBBBBBBA", cred, "blob", 1)
		appended <- err
	}()
	waitFor(t, st, "the append", func() bool { return r.refs == 1 })
	within(t, "DeleteRoom", func() {
		if err := st.DeleteRoom(context.Background(), testRoomID); err != nil {
			t.Error(err)
		}
	})
	r.mu.Unlock()
	within(t, "the append", func() {
		if err := <-appended; err != nil {
			t.Errorf("an append in progress = %v", err)
		}
	})
	wantDeleted(t, st)
}

// TestDeleteRoomHammer deletes a room under 32 clients: each call either works or says that the room is
// not there, and none that begins after the delete works.
func TestDeleteRoomHammer(t *testing.T) {
	st := newTestStore(t)
	for range 20 {
		createTestRoom(t, st, testRoomID)
		cred := linkCred(st, testRoomID, RoleEdit)
		var deleted atomic.Bool
		stop := make(chan struct{})
		worked := make(chan struct{}, 10_000)
		var wg sync.WaitGroup
		for range 32 {
			wg.Go(func() {
				for {
					select {
					case <-stop:
						return
					default:
					}
					after := deleted.Load()
					for name, err := range useRoom(st, cred) {
						if err != nil && !errors.Is(err, ErrRoomNotFound) || err == nil && after {
							t.Errorf("%s = %v (the room was deleted before: %v)", name, err, after)
						}
						if err == nil {
							select {
							case worked <- struct{}{}:
							default:
							}
						}
					}
				}
			})
		}
		for range 30 {
			<-worked
		}
		if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
			t.Error(err)
		}
		deleted.Store(true)
		wantNotFound(t, st, cred)
		close(stop)
		wg.Wait()
		wantDeleted(t, st)
		if t.Failed() {
			return
		}
	}
}

// TestDeleteRoomFileStays deletes a room of which one file cannot be removed: it stays deleted, its id is
// not free, and the janitor removes the file when that works again.
func TestDeleteRoomFileStays(t *testing.T) {
	for _, suffix := range []string{"", "-journal"} {
		t.Run("db"+suffix, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				st := newTestStore(t)
				hashes := createTestRoom(t, st, testRoomID)
				cred := linkCred(st, testRoomID, RoleEdit)
				st.closeIdle(time.Now().Add(time.Hour), time.Minute)
				stay := 1
				if suffix == "" {
					stay = 2 // the -wal file may hold a part of the room
					if err := os.Rename(st.roomPath(testRoomID), st.roomPath(testRoomID)+"-wal"); err != nil {
						t.Fatal(err)
					}
				}
				unblock := blockRemoval(t, st.roomPath(testRoomID)+suffix)
				if err := st.DeleteRoom(t.Context(), testRoomID); !errors.Is(err, ErrFilesRemain) {
					t.Errorf("DeleteRoom = %v, want ErrFilesRemain", err)
				}
				for range 2 { // after DeleteRoom, and after a try of the janitor that did not work either
					wantNotFound(t, st, cred)
					if err := st.CreateRoom(t.Context(), testRoomID, hashes, 0, 1); !errors.Is(err, ErrRoomExists) {
						t.Errorf("CreateRoom beside a file that stays = %v, want ErrRoomExists", err)
					}
					if left := filesLeft(t, st); len(left) != stay {
						t.Errorf("files left: %v, want %d", left, stay)
					}
					time.Sleep(time.Minute)
					synctest.Wait()
				}
				unblock()
				time.Sleep(time.Minute)
				synctest.Wait()
				wantDeleted(t, st)
			})
		})
	}
}

// TestCreateRoomBesideDelete ends the making of a room while the old one with its id is being deleted.
func TestCreateRoomBesideDelete(t *testing.T) {
	st := newTestStore(t)
	hashes := createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateRoom(t.Context(), testRoomID, hashes, 0, 1); !errors.Is(err, ErrRoomExists) {
		t.Errorf("CreateRoom = %v, want ErrRoomExists", err)
	}
	st.release(r)
	wantDeleted(t, st)
}

// TestCloseFinishesDelete closes the store before the last operation in a deleted room ended.
func TestCloseFinishesDelete(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
		t.Fatal(err)
	}
	within(t, "Close", func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	wantDeleted(t, st)
	st.release(r)
	wantDeleted(t, st)
	if err := st.DeleteRoom(t.Context(), testRoomID); !errors.Is(err, ErrClosed) {
		t.Errorf("DeleteRoom after Close = %v, want ErrClosed", err)
	}
}

// TestCloseWaitsForDelete closes the store while somebody else removes the files of a deleted room: the
// process ends after Close, so they must be gone then.
func TestCloseWaitsForDelete(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	cred := linkCred(st, testRoomID, RoleEdit)
	st.mu.Lock()
	r := st.rooms[testRoomID]
	st.mu.Unlock()
	r.mu.Lock() // holds up the closing of the database
	deleted := make(chan error, 1)
	go func() { deleted <- st.DeleteRoom(context.Background(), testRoomID) }()
	waitFor(t, st, "the delete", func() bool { return st.closing[testRoomID] != nil })
	wantNotFound(t, st, cred)
	closed := make(chan error, 1)
	go func() { closed <- st.Close() }()
	select {
	case <-closed:
		t.Error("Close did not wait")
	case <-time.After(50 * time.Millisecond):
	}
	r.mu.Unlock()
	within(t, "Close", func() {
		if err := <-closed; err != nil {
			t.Error(err)
		}
	})
	wantDeleted(t, st)
	if err := <-deleted; err != nil {
		t.Error(err)
	}
}

// TestOpenAfterFileStayed: a room whose file could not be removed until the server ended is there again
// after the next start, and can be deleted then.
func TestOpenAfterFileStayed(t *testing.T) {
	first := newTestStore(t)
	createTestRoom(t, first, testRoomID)
	path := first.roomPath(testRoomID)
	first.closeIdle(time.Now().Add(time.Hour), time.Minute)
	aside := filepath.Join(t.TempDir(), "room")
	if err := os.Rename(path, aside); err != nil {
		t.Fatal(err)
	}
	unblock := blockRemoval(t, path)
	if err := first.DeleteRoom(t.Context(), testRoomID); !errors.Is(err, ErrFilesRemain) {
		t.Fatalf("DeleteRoom = %v, want ErrFilesRemain", err)
	}
	within(t, "Close", func() {
		if err := first.Close(); err != nil {
			t.Error(err)
		}
	})
	unblock()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(aside, path); err != nil {
		t.Fatal(err)
	}
	st, err := Open(first.dataDir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if m, err := st.Room(t.Context(), testRoomID); err != nil || m.ID != testRoomID {
		t.Errorf("the room after a start: %+v, %v", m, err)
	}
	if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
		t.Error(err)
	}
	wantDeleted(t, st)
}
