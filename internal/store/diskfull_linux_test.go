package store

import (
	"bytes"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fullDiskEnv marks the child process of onFullDisk.
const fullDiskEnv = "KANISHED_TEST_FULL_DISK"

// TestClosedRoomOnFullDisk: a room that is not open can still be read when the disk is full, a
// change answers ErrStorageFull, and the room takes changes again once there is space.
func TestClosedRoomOnFullDisk(t *testing.T) { onFullDisk(t, closedRoomOnFullDisk) }

// TestInstanceOnFullDisk: the same for instance.db, so that a server with a full disk starts and
// keeps the records it has.
func TestInstanceOnFullDisk(t *testing.T) { onFullDisk(t, instanceOnFullDisk) }

// onFullDisk runs test with a folder that has its own file system of 1 MB. It needs one that can be
// really full, so it runs the calling test again in a user namespace with a tmpfs.
func onFullDisk(t *testing.T, test func(t *testing.T, dir string)) {
	t.Helper()
	if os.Getenv(fullDiskEnv) != "" {
		dir := t.TempDir()
		if err := syscall.Mount("tmpfs", dir, "tmpfs", 0, "size=1m"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := syscall.Unmount(dir, 0); err != nil {
				t.Error(err)
			}
		})
		test(t, dir)
		return
	}
	if err := exec.Command("unshare", "-Urm", "mount", "-t", "tmpfs", "tmpfs", t.TempDir()).Run(); err != nil {
		t.Skipf("no user namespace with a mount here: %v", err)
	}
	cmd := exec.Command("unshare", "-Urm", os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
	cmd.Env = append(os.Environ(), fullDiskEnv+"=1")
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "--- PASS: "+t.Name()) {
		t.Fatalf("on the full disk: %v\n%s", err, out)
	}
}

// fillDisk writes a file until the disk of dir is full, and returns its path.
func fillDisk(t *testing.T, dir string) string {
	t.Helper()
	filler := filepath.Join(dir, "filler")
	f, err := os.Create(filler)
	if err != nil {
		t.Fatal(err)
	}
	for err == nil {
		_, err = f.Write(make([]byte, 4096))
	}
	if !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("filling the disk: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return filler
}

// TestReplaceLinkOnFullDisk: a reset that cannot be stored says why and leaves the old link, and the same
// reset works once there is space.
func TestReplaceLinkOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		ctx := t.Context()
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		hashes := createTestRoom(t, st, testRoomID)
		owner, next := linkCred(st, testRoomID, RoleOwner), newHash(t)
		st.closeIdle(time.Now().Add(time.Hour), time.Minute) // no space is left over in the -wal file
		filler := fillDisk(t, dir)
		if err := st.ReplaceLink(ctx, testRoomID, owner, RoleEdit, next, 1); !errors.Is(err, ErrStorageFull) {
			t.Errorf("ReplaceLink on a full disk: %v, want ErrStorageFull", err)
		}
		if _, err := st.Authenticate(ctx, testRoomID, hashes[RoleEdit]); err != nil {
			t.Errorf("the old link: %v", err)
		}
		if _, err := st.Authenticate(ctx, testRoomID, next); !errors.Is(err, ErrUnauthorized) {
			t.Errorf("the link that was not stored: %v, want ErrUnauthorized", err)
		}
		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		if err := st.ReplaceLink(ctx, testRoomID, owner, RoleEdit, next, 1); err != nil {
			t.Errorf("the same reset with space again: %v", err)
		}
		if _, err := st.Authenticate(ctx, testRoomID, next); err != nil {
			t.Errorf("the new link: %v", err)
		}
	})
}

// TestCreateRoomOnFullDisk: a room that cannot be made leaves no file, however far it came.
func TestCreateRoomOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		hashes := map[Role]string{RoleView: newHash(t), RoleEdit: newHash(t), RoleOwner: newHash(t)}
		filler := fillDisk(t, dir)
		info, err := os.Stat(filler)
		if err != nil {
			t.Fatal(err)
		}
		made := false
		for space := int64(0); space <= 256<<10 && !made; space += 4 << 10 {
			if err := os.Truncate(filler, info.Size()-space); err != nil {
				t.Fatal(err)
			}
			err := st.CreateRoom(t.Context(), testRoomID, hashes, 1, 1)
			if made = err == nil; made {
				break
			}
			if !errors.Is(err, ErrStorageFull) {
				t.Errorf("with %d KiB: %v, want ErrStorageFull", space>>10, err)
			}
			if left, err := os.ReadDir(filepath.Join(dir, "rooms")); err != nil || len(left) != 0 {
				t.Errorf("with %d KiB these files are left: %v, %v", space>>10, left, err)
			}
		}
		if !made {
			t.Fatal("no room could be made")
		}
		if _, err := st.Authenticate(t.Context(), testRoomID, hashes[RoleOwner]); err != nil {
			t.Errorf("the room that was made: %v", err)
		}
	})
}

func closedRoomOnFullDisk(t *testing.T, dir string) {
	ctx := t.Context()
	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	hashes := createTestRoom(t, st, testRoomID)
	appendNEvents(t, st, testRoomID, 5, 400)
	if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), 5, "snap", 1, 1); err != nil {
		t.Fatal(err)
	}
	// A second room as a killed server leaves it: its changes are still in the -wal file.
	const killedID = "BBBBBBBBBBBBBBBBBBBBBA"
	for _, suffix := range []string{"", "-wal"} {
		b, err := os.ReadFile(st.roomPath(testRoomID) + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(st.roomPath(killedID)+suffix, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)

	filler := fillDisk(t, dir)

	cred, err := st.Authenticate(ctx, testRoomID, hashes[RoleEdit])
	if err != nil {
		t.Fatalf("Authenticate on a full disk: %v", err)
	}
	for _, id := range []string{testRoomID, killedID} {
		if evs, last, err := st.Events(ctx, id, 0, 100); err != nil || last != 5 || len(evs) != 5 {
			t.Errorf("Events of %s on a full disk: %d of %d, %v", id, len(evs), last, err)
		}
	}
	if snap, err := st.Snapshot(ctx, testRoomID, 0); err != nil || snap.Blob != "snap" {
		t.Errorf("Snapshot on a full disk: %+v, %v", snap, err)
	}
	if _, err := st.Room(ctx, testRoomID); err != nil {
		t.Errorf("Room on a full disk: %v", err)
	}
	const eventID = "EEEEEEEEEEEEEEEEEEEEEA"
	if _, _, _, err := st.AppendEvent(ctx, testRoomID, eventID, cred, "b", 1); !errors.Is(err, ErrStorageFull) {
		t.Errorf("AppendEvent on a full disk: %v, want ErrStorageFull", err)
	}

	if err := os.Remove(filler); err != nil {
		t.Fatal(err)
	}
	if seq, _, _, err := st.AppendEvent(ctx, testRoomID, eventID, cred, "b", 1); err != nil || seq != 6 {
		t.Errorf("AppendEvent with space again: seq %d, %v", seq, err)
	}
	// Opened again, the room holds everything.
	st.closeIdle(time.Now().Add(time.Hour), time.Minute)
	if evs, last, err := st.Events(ctx, testRoomID, 0, 100); err != nil || last != 6 || len(evs) != 6 {
		t.Errorf("Events after reopening: %d of %d, %v", len(evs), last, err)
	}
}

func instanceOnFullDisk(t *testing.T, dir string) {
	ctx := t.Context()
	in := openTestInstance(t, dir)
	hash, rec := addRecord(t, in, MyBoards, day0)
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	filler := fillDisk(t, dir)

	in = openTestInstance(t, dir)
	wantRecord(t, in, MyBoards, hash, day0, stored(rec))
	wantRecord(t, in, MyBoards, hash, days(1), stored(rec)) // the day cannot be written
	next := randomText(t, 20_000)
	if _, err := in.ReplaceList(ctx, MyBoards, hash, 1, next, day0); !errors.Is(err, ErrStorageFull) {
		t.Errorf("ReplaceList on a full disk: %v, want ErrStorageFull", err)
	}
	if err := in.CreateRecord(ctx, MyBoards, randomHash(t), Record{List: next}, day0); !errors.Is(err, ErrStorageFull) {
		t.Errorf("CreateRecord on a full disk: %v, want ErrStorageFull", err)
	}
	wantRecord(t, in, MyBoards, hash, day0, stored(rec))

	if err := os.Remove(filler); err != nil {
		t.Fatal(err)
	}
	if v, err := in.ReplaceList(ctx, MyBoards, hash, 1, next, day0); err != nil || v != 2 {
		t.Errorf("ReplaceList with space again: %d, %v", v, err)
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	in = openTestInstance(t, dir)
	wantRecord(t, in, MyBoards, hash, day0, Record{List: next, Version: 2})
	old := fragments{}
	old.add(rec.List)
	if n := old.in(instanceBytes(t, dir)); n != 0 {
		t.Errorf("%d pieces of the old list are in the file", n)
	}
}

// TestNewInstanceOnFullDisk: instance.db cannot be made on a full disk, and the next start makes it.
func TestNewInstanceOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		filler := fillDisk(t, dir)
		if _, err := OpenInstance(t.Context(), dir, 1, day0, slog.New(slog.DiscardHandler)); !errors.Is(err, ErrStorageFull) {
			t.Errorf("on a full disk: %v, want ErrStorageFull", err)
		}
		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		addRecord(t, openTestInstance(t, dir), MyBoards, day0)
	})
}

// TestSignInOnFullDisk: nobody can sign in while the disk is full, but the sign-in that is there stays, and
// what writes nothing works.
func TestSignInOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		ctx := t.Context()
		in := openTestInstance(t, dir)
		_, rec := addRecord(t, in, AIConnections, day0)
		change := func(to SignIn) error {
			return in.ChangeSignIn(ctx, rec.ConnectionID, day0, func(SignInState) (SignIn, error) { return to, nil })
		}
		want := func(what string, want SignIn) {
			t.Helper()
			if _, got, err := in.SignedInConnection(ctx, rec.ConnectionID, day0); err != nil || got != want {
				t.Errorf("%s: another sign-in is there, %v", what, err)
			}
		}
		first := SignIn{Key: [32]byte{1}, Step: 7}
		if err := change(first); err != nil {
			t.Fatal(err)
		}
		if err := in.Close(); err != nil { // no space is left over in the -wal file
			t.Fatal(err)
		}
		filler := fillDisk(t, dir)
		in = openTestInstance(t, dir)
		for what, to := range map[string]SignIn{"another sign-in": {Key: [32]byte{2}, Step: 9}, "the next step": {Key: first.Key, Step: 8}, "the end": {}} {
			if err := change(to); !errors.Is(err, ErrStorageFull) {
				t.Errorf("%s on a full disk: %v, want ErrStorageFull", what, err)
			}
			want(what, first)
		}
		if err := change(first); err != nil {
			t.Errorf("no change on a full disk: %v", err)
		}
		if in.NoteSignInUse(ctx, rec, first, first.Step+1, day0) {
			t.Error("the use of the next step was noted on a full disk")
		}
		want("after a use of the next step", first)
		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		second := SignIn{Key: [32]byte{2}, Step: 9}
		if err := change(second); err != nil {
			t.Errorf("with space again: %v", err)
		}
		want("with space again", second)
	})
}

// TestInstanceUpgradeOnFullDisk: a file of the version before sign-ins serves its records also when there is
// no space to upgrade it, and the next start upgrades it.
func TestInstanceUpgradeOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		ctx := t.Context()
		recs := oldInstance(t, dir)
		filler := fillDisk(t, dir)
		var log bytes.Buffer
		in, err := OpenInstance(ctx, dir, 100, day0, slog.New(slog.NewTextHandler(&log, nil)))
		if err != nil {
			t.Fatal(err)
		}
		if v := fileVersion(t, in); v != 1 || !strings.Contains(log.String(), "could not be upgraded") {
			t.Errorf("version %d, log %s", v, &log)
		}
		wantOldRecords(t, in, recs, false)
		for _, rec := range recs[AIConnections] {
			if _, err := in.UseAIConnection(ctx, rec.TokenHash, day0); err != nil {
				t.Errorf("UseAIConnection: %v", err)
			}
			if _, _, err := in.SignedInConnection(ctx, rec.ConnectionID, day0); !errors.Is(err, ErrInstanceOld) {
				t.Errorf("SignedInConnection: %v, want ErrInstanceOld", err)
			}
			if err := in.ChangeSignIn(ctx, rec.ConnectionID, day0, nil); !errors.Is(err, ErrInstanceOld) {
				t.Errorf("ChangeSignIn: %v, want ErrInstanceOld", err)
			}
		}
		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		hash, _ := addRecord(t, in, AIConnections, day0) // still version 1, and it takes changes again
		next := randomRecord(t, AIConnections, 5500)
		if _, err := in.ReplaceToken(ctx, hash, 1, next.TokenHash, next.Wrapped, next.Mine, next.List, day0); err != nil {
			t.Errorf("ReplaceToken: %v", err)
		}
		if err := in.Close(); err != nil {
			t.Fatal(err)
		}
		in = openTestInstance(t, dir)
		if v := fileVersion(t, in); v != 2 {
			t.Errorf("version %d after the next start", v)
		}
		wantOldRecords(t, in, recs, false)
	})
}

// TestRoomTimerOnFullDisk: an expired room can be found and deleted when the disk is full, which makes space.
func TestRoomTimerOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		createTestRoom(t, st, testRoomID)
		closeAll(st)
		fillDisk(t, dir)
		if ids := listed(t, st); len(ids) != 1 || ids[0] != testRoomID {
			t.Errorf("listed %v, want the room", ids)
		}
		if err := st.DeleteRoom(t.Context(), testRoomID); err != nil {
			t.Error(err)
		}
		wantDeleted(t, st)
	})
}

// TestActivityOnFullDisk: activity that cannot be written counts all the same, also when the room is closed
// and opened again, and it is written once there is space.
func TestActivityOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		const goneID = "BBBBBBBBBBBBBBBBBBBBBA"
		for _, id := range []string{testRoomID, goneID} {
			createTestRoom(t, st, id)
			appendEventsAt(t, st, id, 3, roomMade)
		}
		closeAll(st)
		want := func(what string, activity int64) {
			t.Helper()
			m, err := st.RoomTimer(t.Context(), testRoomID)
			if err != nil || m.LastActivityAt != activity {
				t.Errorf("%s: last activity %d, %v; want %d", what, m.LastActivityAt, err, activity)
			}
		}
		unsaved := func() int {
			st.mu.Lock()
			defer st.mu.Unlock()
			return len(st.unsaved)
		}
		touch := func(at int64) {
			t.Helper()
			for _, id := range []string{testRoomID, goneID} {
				if err := mapDiskFull(st.Touch(t.Context(), id, at)); !errors.Is(err, ErrStorageFull) {
					t.Errorf("Touch on a full disk: %v, want ErrStorageFull", err)
				}
			}
		}

		filler := fillDisk(t, dir)
		touch(roomUsed)
		want("the open room", roomUsed)
		closeAll(st)
		want("the closed room", roomUsed)
		st.saveActivity() // still no space
		want("after a try in vain", roomUsed)
		if m, err := st.Room(t.Context(), testRoomID); err != nil || m.LastActivityAt != roomUsed {
			t.Errorf("opened again: last activity %d, %v", m.LastActivityAt, err)
		}
		st.saveActivity() // leaves an open room alone
		if n, open := unsaved(), openRooms(st); n != 1 || open != 1 {
			t.Errorf("with one of two rooms open: %d open, %d with activity to write; want 1 and 1", open, n)
		}
		closeAll(st)
		want("closed again", roomUsed)
		if deleted, err := st.DeleteRoomIf(t.Context(), testRoomID, func(m RoomMeta) bool { return m.LastActivityAt < roomUsed }); deleted || err != nil {
			t.Errorf("DeleteRoomIf = %t, %v; want no", deleted, err)
		}
		if n := unsaved(); n != 2 {
			t.Errorf("%d rooms have activity to write, want 2", n)
		}
		if err := st.DeleteRoom(t.Context(), goneID); err != nil {
			t.Error(err)
		}
		if n := unsaved(); n != 1 {
			t.Errorf("%d rooms have activity to write after one was deleted, want 1", n)
		}

		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		st.saveActivity()
		if n := unsaved(); n != 0 {
			t.Errorf("with space again %d rooms have activity to write", n)
		}
		want("with space again", roomUsed)

		// Close is the last chance to write it.
		createTestRoom(t, st, goneID)
		closeAll(st)
		filler = fillDisk(t, dir)
		touch(roomUsed + 86_400_000)
		closeAll(st)
		if err := os.Remove(filler); err != nil {
			t.Fatal(err)
		}
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}
		if st, err = Open(dir, slog.New(slog.DiscardHandler)); err != nil {
			t.Fatal(err)
		}
		want("after a restart", roomUsed+86_400_000)
	})
}

// TestSetInactivityOnFullDisk: the change is refused with the reason, and the old limit stays.
func TestSetInactivityOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		createTestRoom(t, st, testRoomID)
		owner := linkCred(st, testRoomID, RoleOwner)
		closeAll(st)
		fillDisk(t, dir)
		if err := st.SetInactivity(t.Context(), testRoomID, owner, 7, 1); !errors.Is(err, ErrStorageFull) {
			t.Errorf("SetInactivity on a full disk: %v, want ErrStorageFull", err)
		}
		if m, err := st.Room(t.Context(), testRoomID); err != nil || m.InactivityDays != 30 {
			t.Errorf("%d days, %v; want 30", m.InactivityDays, err)
		}
	})
}

// TestRefusedWriteOnFullDisk: a batch or a snapshot that does not fit on the disk gives the space back that
// it took before it was refused, so other rooms still take changes.
func TestRefusedWriteOnFullDisk(t *testing.T) {
	onFullDisk(t, func(t *testing.T, dir string) {
		const otherID = "BBBBBBBBBBBBBBBBBBBBBA"
		ctx := t.Context()
		st, err := Open(dir, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		createTestRoom(t, st, testRoomID)
		createTestRoom(t, st, otherID)
		edit := linkCred(st, testRoomID, RoleEdit)
		big := newBatch(t, 40, 32<<10) // larger than the disk
		var stored []NewEvent
		for name, write := range map[string]func() error{
			"batch": func() error {
				_, err := st.AppendEvents(ctx, testRoomID, edit, big, 1)
				return err
			},
			"snapshot": func() error {
				_, err := st.PutSnapshot(ctx, testRoomID, edit, 1, strings.Repeat("x", 2<<20), 1, 1)
				return err
			},
		} {
			// These changes are in the WAL only, and the room file needs space to take them.
			more := newBatch(t, 4, 30<<10)
			if _, err := st.AppendEvents(ctx, testRoomID, edit, more[:2], 1); err != nil {
				t.Fatal(err)
			}
			if _, err := st.AppendEvents(ctx, testRoomID, edit, more[2:], 1); err != nil {
				t.Fatal(err)
			}
			stored = append(stored, more...)
			if err := write(); !errors.Is(err, ErrStorageFull) {
				t.Errorf("%s: %v, want ErrStorageFull", name, err)
			}
			if wal := sumFiles(t, filepath.Join(dir, "rooms"), testRoomID+".db-wal"); wal != 0 {
				t.Errorf("%s: %d bytes are left in the WAL file", name, wal)
			}
			if _, err := st.AppendEvents(ctx, otherID, linkCred(st, otherID, RoleEdit), newBatch(t, 1, 20<<10), 1); err != nil {
				t.Errorf("another room after the %s: %v", name, err)
			}
			wantLog(t, st, stored...)
		}
	})
}
