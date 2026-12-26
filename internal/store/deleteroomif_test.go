package store

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	roomMade = 1795770000000            // when createTestRoom makes a room
	roomUsed = roomMade + 40*86_400_000 // long after it
)

// yes and no are answers for DeleteRoomIf.
func yes(RoomMeta) bool { return true }
func no(RoomMeta) bool  { return false }

func TestDeleteRoomIf(t *testing.T) {
	for _, open := range []bool{true, false} {
		st := newTestStore(t)
		createTestRoom(t, st, testRoomID)
		appendEventsAt(t, st, testRoomID, 3, roomUsed)
		cred := linkCred(st, testRoomID, RoleEdit)
		if !open {
			closeAll(st)
		}
		var got RoomMeta
		if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, func(m RoomMeta) bool { got = m; return false }); deleted || err != nil {
			t.Errorf("open %t: a room whose time is not over: %t, %v", open, deleted, err)
		}
		if want := (RoomMeta{ID: testRoomID, CreatedAt: roomMade, LastActivityAt: roomUsed, InactivityDays: 30, LastSeq: 3}); got != want {
			t.Errorf("open %t: asked about %+v, want %+v", open, got, want)
		}
		if n := openRooms(st); (n == 1) != open {
			t.Errorf("open %t: %d rooms open afterwards", open, n)
		}
		if m, err := st.Room(t.Context(), testRoomID); err != nil || m.LastSeq != 3 {
			t.Errorf("open %t: the room that stays: %+v, %v", open, m, err)
		}
		if !open {
			closeAll(st)
		}
		if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, yes); !deleted || err != nil {
			t.Errorf("open %t: a room whose time is over: %t, %v", open, deleted, err)
		}
		wantDeleted(t, st)
		wantNotFound(t, st, cred)
		if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, yes); deleted || !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("open %t: again: %t, %v; want ErrRoomNotFound", open, deleted, err)
		}
	}
}

// TestDeleteRoomIfAlone: from the look at the times until the end nobody can use the room, so no change is
// stored in a room that is deleted next.
func TestDeleteRoomIfAlone(t *testing.T) {
	for _, open := range []bool{true, false} {
		for _, over := range []bool{true, false} {
			st := newTestStore(t)
			createTestRoom(t, st, testRoomID)
			cred := linkCred(st, testRoomID, RoleEdit)
			if !open {
				closeAll(st)
			}
			touched := make(chan error, 1)
			deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, func(RoomMeta) bool {
				ctx, cancel := context.WithCancel(t.Context())
				cancel()
				for name, err := range map[string]error{
					"Touch":        st.Touch(ctx, testRoomID, roomUsed),
					"RoomTimer":    func() error { _, err := st.RoomTimer(ctx, testRoomID); return err }(),
					"Authenticate": func() error { _, err := st.Authenticate(ctx, testRoomID, cred.hash); return err }(),
				} {
					if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "wait for the room file") {
						t.Errorf("open %t: %s meanwhile = %v, want a wait", open, name, err)
					}
				}
				go func() { touched <- st.Touch(context.Background(), testRoomID, roomUsed) }()
				return over
			})
			if deleted != over || err != nil {
				t.Errorf("open %t: DeleteRoomIf = %t, %v; want %t", open, deleted, err, over)
			}
			within(t, "the request that waited", func() {
				if err := <-touched; over && !errors.Is(err, ErrRoomNotFound) || !over && err != nil {
					t.Errorf("open %t, deleted %t: the request that waited: %v", open, over, err)
				}
			})
			if over {
				wantDeleted(t, st)
			}
		}
	}
}

// TestDeleteRoomIfInUse: a room that an operation uses is not looked at.
func TestDeleteRoomIfInUse(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, func(RoomMeta) bool { t.Error("asked"); return true })
	if deleted || err != nil {
		t.Errorf("a room in use: %t, %v", deleted, err)
	}
	st.release(r)
	if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, yes); !deleted || err != nil {
		t.Errorf("afterwards: %t, %v", deleted, err)
	}
}

// TestChangeIsActivity: a method whose success is room activity records it itself. The Touch of the server
// comes later, and the room must not be deleted in between.
func TestChangeIsActivity(t *testing.T) {
	const eventID = "EEEEEEEEEEEEEEEEEEEEEA"
	token := func(hash string) NewToken {
		return NewToken{SecretHash: hash, Kind: "web", Rights: "read", NameBlob: "name", CreatedByRole: "owner"}
	}
	for name, change := range map[string]func(ctx context.Context, st *Store, owner Credential, webID string) error{
		"new event": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, _, _, err := st.AppendEvent(ctx, testRoomID, "FFFFFFFFFFFFFFFFFFFFFA", owner, "blob", roomUsed)
			return err
		},
		"the same event again": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, _, existed, err := st.AppendEvent(ctx, testRoomID, eventID, owner, "blob", roomUsed)
			if !existed {
				t.Error("the event is new")
			}
			return err
		},
		"the same event on a full server": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, _, _, err := st.EventByID(ctx, testRoomID, owner, eventID, roomUsed)
			return err
		},
		"new snapshot": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, err := st.PutSnapshot(ctx, testRoomID, owner, 2, "snap", 1, roomUsed)
			return err
		},
		"the same snapshot again": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, err := st.PutSnapshot(ctx, testRoomID, owner, 1, "snap", 1, roomUsed)
			return err
		},
		"new token": func(ctx context.Context, st *Store, owner Credential, _ string) error {
			_, err := st.CreateToken(ctx, testRoomID, owner, token(newHash(t)), 10, roomUsed)
			return err
		},
		"rights of a token": func(ctx context.Context, st *Store, owner Credential, webID string) error {
			return st.SetTokenRights(ctx, testRoomID, owner, webID, "edit", roomUsed)
		},
		"token revoked": func(ctx context.Context, st *Store, owner Credential, webID string) error {
			return st.RevokeToken(ctx, testRoomID, owner, webID, roomUsed)
		},
	} {
		st := newTestStore(t)
		st.SetClock(func() time.Time { return time.UnixMilli(roomMade) })
		createTestRoom(t, st, testRoomID)
		owner := linkCred(st, testRoomID, RoleOwner)
		if _, _, _, err := st.AppendEvent(t.Context(), testRoomID, eventID, owner, "blob", roomMade); err != nil {
			t.Fatal(err)
		}
		appendEventsAt(t, st, testRoomID, 1, roomMade)
		if _, err := st.PutSnapshot(t.Context(), testRoomID, owner, 1, "snap", 1, roomMade); err != nil {
			t.Fatal(err)
		}
		webID, err := st.CreateToken(t.Context(), testRoomID, owner, token(newHash(t)), 10, roomMade)
		if err != nil {
			t.Fatal(err)
		}
		if err := change(t.Context(), st, owner, webID); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if _, err := st.DeleteRoomIf(t.Context(), testRoomID, func(m RoomMeta) bool {
			if m.LastActivityAt != roomUsed {
				t.Errorf("%s: last activity %d, want %d", name, m.LastActivityAt, roomUsed)
			}
			return false
		}); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// TestDeleteRoomIfErrors: a file that cannot be read stays, and the store can be closed during the look.
func TestDeleteRoomIfErrors(t *testing.T) {
	for _, id := range []string{"", "../x", "notes.txt", testRoomID} {
		if deleted, err := newTestStore(t).DeleteRoomIf(t.Context(), id, yes); deleted || !errors.Is(err, ErrRoomNotFound) {
			t.Errorf("DeleteRoomIf(%q) = %t, %v; want ErrRoomNotFound", id, deleted, err)
		}
	}
	st := newTestStore(t)
	if err := os.WriteFile(st.roomPath(testRoomID), []byte("not a database"), 0o600); err != nil {
		t.Fatal(err)
	}
	if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, yes); deleted || err == nil || errors.Is(err, ErrRoomNotFound) {
		t.Errorf("a file that is no room: %t, %v; want an error", deleted, err)
	}
	if left := filesLeft(t, st); !slices.Equal(left, []string{testRoomID + ".db"}) {
		t.Errorf("files: %v", left)
	}

	for _, over := range []bool{true, false} {
		st, err := Open(t.TempDir(), slog.New(slog.NewTextHandler(io.Discard, nil)))
		if err != nil {
			t.Fatal(err)
		}
		createTestRoom(t, st, testRoomID)
		appendEventsAt(t, st, testRoomID, 3, roomUsed) // the -wal file is not empty
		deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, func(RoomMeta) bool {
			if err := st.Close(); err != nil {
				t.Error(err)
			}
			return over
		})
		if deleted != over || err != nil {
			t.Errorf("a store that is closed meanwhile: %t, %v", deleted, err)
		}
		want := []string{testRoomID + ".db"} // closed, with all in one file
		if over {
			want = []string{}
		}
		if left := filesLeft(t, st); !slices.Equal(left, want) {
			t.Errorf("over %t: files %v, want %v", over, left, want)
		}
		if n := openRooms(st); n != 0 {
			t.Errorf("over %t: %d rooms are still open", over, n)
		}
		if _, err := st.DeleteRoomIf(t.Context(), testRoomID, no); !errors.Is(err, ErrClosed) {
			t.Errorf("after Close: %v, want ErrClosed", err)
		}
	}
}

// TestDeleteRoomIfFileStays: for the sweep the room is deleted, also when a file cannot be removed yet.
func TestDeleteRoomIfFileStays(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	unblock := blockRemoval(t, st.roomPath(testRoomID)+"-journal")
	if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, yes); !deleted || err != nil {
		t.Errorf("DeleteRoomIf = %v, %v", deleted, err)
	}
	if left := filesLeft(t, st); len(left) != 1 {
		t.Errorf("files left: %v, want the one that stays", left)
	}
	unblock()
	st.finishDeletes(false)
	wantDeleted(t, st)
}
