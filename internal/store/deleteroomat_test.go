package store

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

func TestDeleteRoomAt(t *testing.T) {
	for _, open := range []bool{true, false} {
		st := newTestStore(t)
		createTestRoom(t, st, testRoomID)
		appendEventsAt(t, st, testRoomID, 3, roomUsed)
		cred := linkCred(st, testRoomID, RoleEdit)
		if !open {
			closeAll(st)
		}
		for _, seq := range []int64{0, 2} {
			if err := st.DeleteRoomAt(t.Context(), testRoomID, seq); !errors.Is(err, ErrConflict) {
				t.Errorf("open %t, a room with 3 events at %d: %v, want ErrConflict", open, seq, err)
			}
		}
		if m, err := st.Room(t.Context(), testRoomID); err != nil || m.LastSeq != 3 {
			t.Errorf("open %t: the room that stays: %+v, %v", open, m, err)
		}
		if !open {
			closeAll(st)
		}
		if err := st.DeleteRoomAt(t.Context(), testRoomID, 3); err != nil {
			t.Errorf("open %t: %v", open, err)
		}
		wantDeleted(t, st)
		wantNotFound(t, st, cred)
		for _, id := range []string{testRoomID, "", "../x"} {
			if err := st.DeleteRoomAt(t.Context(), id, 3); !errors.Is(err, ErrRoomNotFound) {
				t.Errorf("open %t: no room %q: %v, want ErrRoomNotFound", open, id, err)
			}
		}
	}
}

// TestDeleteRoomAtWaits: a write in progress ends first and counts, and a request that comes meanwhile waits
// for the answer.
func TestDeleteRoomAtWaits(t *testing.T) {
	for _, seq := range []int64{1, 0} {
		st := newTestStore(t)
		createTestRoom(t, st, testRoomID)
		cred := linkCred(st, testRoomID, RoleEdit)
		st.mu.Lock()
		r := st.rooms[testRoomID]
		st.mu.Unlock()
		r.mu.Lock()
		appended, deleted, late := make(chan error, 1), make(chan error, 1), make(chan error, 1)
		write := func(id string, done chan<- error) {
			_, _, _, err := st.AppendEvent(context.Background(), testRoomID, id, cred, "blob", 1)
			done <- err
		}
		go write("BBBBBBBBBBBBBBBBBBBBBA", appended)
		waitFor(t, st, "the append", func() bool { return r.refs == 1 })
		go func() { deleted <- st.DeleteRoomAt(context.Background(), testRoomID, seq) }()
		waitFor(t, st, "the delete", func() bool { return r.unused != nil })
		go write("CCCCCCCCCCCCCCCCCCCCCA", late)
		select {
		case err := <-deleted:
			t.Errorf("at %d: the delete did not wait: %v", seq, err)
		default:
		}
		r.mu.Unlock()
		within(t, "the delete", func() {
			if err := <-appended; err != nil {
				t.Errorf("at %d: the write in progress: %v", seq, err)
			}
			if err, late := <-deleted, <-late; seq == 1 && (err != nil || !errors.Is(late, ErrRoomNotFound)) ||
				seq == 0 && (!errors.Is(err, ErrConflict) || late != nil) {
				t.Errorf("at %d: the delete: %v, the late write: %v", seq, err, late)
			}
		})
		if seq == 1 {
			wantDeleted(t, st)
		}
	}
}

// TestDeleteRoomAtGivesUp: a delete that is given up while it waits leaves the room as it was.
func TestDeleteRoomAtGivesUp(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := st.DeleteRoomAt(ctx, testRoomID, 0); !errors.Is(err, context.Canceled) {
		t.Errorf("DeleteRoomAt = %v, want context.Canceled", err)
	}
	appendEventsAt(t, st, testRoomID, 1, roomUsed)
	st.release(r)
	if m, err := st.Room(t.Context(), testRoomID); err != nil || m.LastSeq != 1 {
		t.Errorf("the room: %+v, %v", m, err)
	}

	st, err = Open(t.TempDir(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	createTestRoom(t, st, testRoomID)
	if r, err = st.acquire(t.Context(), testRoomID); err != nil {
		t.Fatal(err)
	}
	deleted := make(chan error, 1)
	go func() { deleted <- st.DeleteRoomAt(context.Background(), testRoomID, 0) }()
	waitFor(t, st, "the delete", func() bool { return r.unused != nil })
	if err := st.Close(); err != nil {
		t.Error(err)
	}
	within(t, "the delete", func() {
		if err := <-deleted; !errors.Is(err, ErrClosed) {
			t.Errorf("a store that is closed meanwhile: %v, want ErrClosed", err)
		}
	})
	if left := filesLeft(t, st); len(left) != 1 || r.db.Ping() == nil {
		t.Errorf("files %v, want the room, closed", left)
	}
}

func TestDeleteRoomAtFileStays(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	unblock := blockRemoval(t, st.roomPath(testRoomID)+"-journal")
	if err := st.DeleteRoomAt(t.Context(), testRoomID, 0); !errors.Is(err, ErrFilesRemain) {
		t.Errorf("DeleteRoomAt = %v, want ErrFilesRemain", err)
	}
	unblock()
	st.finishDeletes(false)
	wantDeleted(t, st)
}

// TestDeleteRoomAtHammer deletes a room under 16 writers: none ever gets a seq after the one of the delete that
// worked, so no stored change is lost without a word.
func TestDeleteRoomAtHammer(t *testing.T) {
	st := newTestStore(t)
	for range 20 {
		createTestRoom(t, st, testRoomID)
		cred := linkCred(st, testRoomID, RoleEdit)
		var stored atomic.Int64
		var wg sync.WaitGroup
		for range 16 {
			wg.Go(func() {
				for {
					id, err := crypto.NewID(16)
					if err != nil {
						t.Error(err)
						return
					}
					seq, _, _, err := st.AppendEvent(context.Background(), testRoomID, id, cred, "blob", 1)
					if errors.Is(err, ErrRoomNotFound) {
						return
					}
					if err != nil {
						t.Errorf("AppendEvent: %v", err)
						return
					}
					for old := stored.Load(); seq > old && !stored.CompareAndSwap(old, seq); old = stored.Load() {
					}
				}
			})
		}
		var at int64
		for tries := 0; ; tries++ {
			at = stored.Load()
			err := st.DeleteRoomAt(t.Context(), testRoomID, at)
			if err == nil {
				break
			}
			if !errors.Is(err, ErrConflict) {
				t.Fatal(err)
			}
			if tries == 50 { // so that the writers end
				at = 1 << 40
				if err := st.DeleteRoomAt(t.Context(), testRoomID, at); err != nil {
					t.Fatal(err)
				}
				break
			}
		}
		wg.Wait()
		if last := stored.Load(); last > at {
			t.Errorf("event %d is stored, and the room was deleted at %d", last, at)
		}
		wantDeleted(t, st)
	}
}
