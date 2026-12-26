package store

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// makeRoomsEnv names the data folder in which the child process of TestKilledWhileMakingRooms makes rooms.
const makeRoomsEnv = "KANISHED_TEST_MAKE_ROOMS"

// makeRooms makes rooms until the process is killed, but not for ever, and prints the id of each one that
// is there.
func makeRooms(t *testing.T, dir string) {
	st, err := Open(dir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	for range 1000 {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		createTestRoom(t, st, id)
		fmt.Printf("room %s\n", id)
	}
}

// TestKilledWhileMakingRooms: a server that is killed while it makes a room leaves no file that counts as
// a room but is none, and every room that it reported is there.
func TestKilledWhileMakingRooms(t *testing.T) {
	if dir := os.Getenv(makeRoomsEnv); dir != "" {
		makeRooms(t, dir)
		return
	}
	dir := t.TempDir()
	var made []string
	for i := range 12 {
		cmd := exec.Command(os.Args[0], "-test.run=^TestKilledWhileMakingRooms$")
		cmd.Env = append(os.Environ(), makeRoomsEnv+"="+dir)
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		lines := bufio.NewScanner(out)
		for lines.Scan() {
			id, ok := strings.CutPrefix(lines.Text(), "room ")
			if !ok {
				t.Fatalf("the child says %q", lines.Text())
			}
			made = append(made, id)
			// Somewhere in the making of the next room, each time a bit later.
			time.AfterFunc(time.Duration(i)*time.Millisecond, func() { _ = cmd.Process.Kill() })
		}
		_ = cmd.Wait() // it was killed
	}

	st, err := Open(dir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	entries, err := os.ReadDir(filepath.Join(dir, "rooms"))
	if err != nil {
		t.Fatal(err)
	}
	var there []string
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".db")
		if !ok {
			if strings.Contains(e.Name(), newRoomSuffix) {
				t.Errorf("%s was not removed", e.Name())
			}
			continue // the -wal and -shm files of a room that was open
		}
		there = append(there, id)
		if m, err := st.Room(t.Context(), id); err != nil || m.ID != id {
			t.Errorf("%s is no room: %v", e.Name(), err)
		}
	}
	for _, id := range made {
		if !slices.Contains(there, id) {
			t.Errorf("the room %s is gone", id)
		}
	}
	if n, err := st.CountRooms(t.Context()); err != nil || n != len(there) || len(made) == 0 {
		t.Errorf("CountRooms = %d, %v; %d files, %d rooms reported", n, err, len(there), len(made))
	}
}

// TestOpenRemovesUnfinishedRooms: what is left of a room that was never complete, or of one that a killed
// server had begun to delete, goes at the start. Every other file stays, above all a room
// whose content is in its -wal file only.
func TestOpenRemovesUnfinishedRooms(t *testing.T) {
	first := newTestStore(t)
	createTestRoom(t, first, testRoomID)
	appendNEvents(t, first, testRoomID, 3, 100)

	const other, deleted = "BBBBBBBBBBBBBBBBBBBBBA", "CCCCCCCCCCCCCCCCCCCCCA"
	dir := t.TempDir()
	rooms := filepath.Join(dir, "rooms")
	if err := os.Mkdir(rooms, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "-wal"} { // as a killed server leaves them
		b, err := os.ReadFile(first.roomPath(testRoomID) + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(rooms, testRoomID+".db"+suffix), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	stays := []string{testRoomID + ".db", testRoomID + ".db-wal", other + ".db", other + ".db-shm", "notes.db.new", "notes.db-wal"}
	goes := []string{other + ".db.new", other + ".db.new-wal", other + ".db.new-shm", other + ".db.new-journal",
		deleted + ".db-wal", deleted + ".db-shm", deleted + ".db-journal"}
	for _, name := range append(stays[2:], goes...) {
		if err := os.WriteFile(filepath.Join(rooms, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	st, err := Open(dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, name := range stays {
		if _, err := os.Stat(filepath.Join(rooms, name)); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, name := range goes {
		if _, err := os.Stat(filepath.Join(rooms, name)); !os.IsNotExist(err) {
			t.Errorf("%s was not removed: %v", name, err)
		}
	}
	if evs, last, err := st.Events(t.Context(), testRoomID, 0, 10); err != nil || last != 3 || len(evs) != 3 {
		t.Errorf("the room with a -wal file has %d of %d events, %v", len(evs), last, err)
	}
}

// TestRoomFileInDoubt: only a room file that is certainly not there counts as gone. After any other error
// its -wal file stays and its id is not free.
func TestRoomFileInDoubt(t *testing.T) {
	const noDir = "\x00" // no system can look into it, and none says "not found"
	if besideNoRoom(noDir, testRoomID+".db-wal") {
		t.Error("the room file counts as gone")
	}
	st := &Store{dataDir: noDir}
	if err := st.roomIDFree(t.Context(), testRoomID); err == nil || errors.Is(err, ErrRoomExists) {
		t.Errorf("roomIDFree = %v, want the error of the system", err)
	}
	if runtime.GOOS == "windows" {
		return // a link needs special rights there
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "rooms", testRoomID+".db")
	if err := os.Mkdir(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "disk-not-mounted", "room"), path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+"-wal", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(dir, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if _, err := os.Stat(path + "-wal"); err != nil {
		t.Errorf("the -wal file beside a link to a room elsewhere: %v", err)
	}
}

// TestNewRoomIsOneFile: a new room is complete in its .db file, and nothing is left of the making.
func TestNewRoomIsOneFile(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	b, err := os.ReadFile(st.roomPath(testRoomID))
	if err != nil {
		t.Fatal(err)
	}
	if left, err := filepath.Glob(st.roomPath("*") + newRoomSuffix + "*"); err != nil || len(left) != 0 {
		t.Errorf("left over: %v, %v", left, err)
	}
	const copied = "BBBBBBBBBBBBBBBBBBBBBA"
	if err := os.WriteFile(st.roomPath(copied), b, 0o600); err != nil {
		t.Fatal(err)
	}
	if m, err := st.Room(t.Context(), copied); err != nil || m.ID != testRoomID {
		t.Errorf("the .db file alone: %+v, %v", m, err)
	}
	if info, err := os.Stat(st.roomPath(testRoomID)); err != nil || info.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Errorf("others can read the room file: %v, %v", info, err)
	}
}
