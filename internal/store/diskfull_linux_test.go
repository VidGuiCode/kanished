package store

import (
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

// fullDiskEnv marks the child process of TestClosedRoomOnFullDisk.
const fullDiskEnv = "KANISHED_TEST_FULL_DISK"

// TestClosedRoomOnFullDisk: a room that is not open can still be read when the disk is full, a
// change answers ErrStorageFull, and the room takes changes again once there is space. It needs a
// real full file system, so it runs itself again in a user namespace with a 1 MB tmpfs.
func TestClosedRoomOnFullDisk(t *testing.T) {
	if os.Getenv(fullDiskEnv) != "" {
		closedRoomOnFullDisk(t)
		return
	}
	if err := exec.Command("unshare", "-Urm", "mount", "-t", "tmpfs", "tmpfs", t.TempDir()).Run(); err != nil {
		t.Skipf("no user namespace with a mount here: %v", err)
	}
	cmd := exec.Command("unshare", "-Urm", os.Args[0], "-test.run=^TestClosedRoomOnFullDisk$", "-test.v")
	cmd.Env = append(os.Environ(), fullDiskEnv+"=1")
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "--- PASS: TestClosedRoomOnFullDisk") {
		t.Fatalf("on the full disk: %v\n%s", err, out)
	}
}

func closedRoomOnFullDisk(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	if err := syscall.Mount("tmpfs", dir, "tmpfs", 0, "size=1m"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := syscall.Unmount(dir, 0); err != nil {
			t.Error(err)
		}
	})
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
