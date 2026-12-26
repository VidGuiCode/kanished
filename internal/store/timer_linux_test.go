package store

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestListRoomsMeanwhile stops a listing while it reads a file: nobody can open that room, and a room that is
// deleted meanwhile is no unreadable file.
func TestListRoomsMeanwhile(t *testing.T) {
	var log strings.Builder
	st, err := Open(t.TempDir(), slog.New(slog.NewTextHandler(&log, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	next := strings.Repeat("B", 21) + "A" // after testRoomID in the folder
	createTestRoom(t, st, next)
	pipe := st.roomPath(testRoomID)
	if err := syscall.Mkfifo(pipe, 0o600); err != nil { // who opens it to read waits for a writer
		t.Fatal(err)
	}
	listed := make(chan error, 1)
	var rooms []RoomMeta
	go func() {
		var err error
		rooms, err = st.ListRooms(context.Background())
		listed <- err
	}()
	waitFor(t, st, "the look into the file", func() bool { return st.closing[testRoomID] != nil })
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := st.Touch(ctx, testRoomID, 1); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "wait for the room file") {
		t.Errorf("a request for the room while its file is read: %v, want a wait", err)
	}
	if err := st.DeleteRoom(t.Context(), next); err != nil {
		t.Error(err)
	}
	writer := -1
	for deadline := time.Now().Add(10 * time.Second); writer < 0; time.Sleep(time.Millisecond) {
		if writer, err = syscall.Open(pipe, syscall.O_WRONLY|syscall.O_NONBLOCK, 0); err != nil { // works once there is a reader
			writer = -1
			if time.Now().After(deadline) {
				t.Fatalf("nobody reads the file: %v", err)
			}
		}
	}
	if err := syscall.Close(writer); err != nil {
		t.Fatal(err)
	}
	within(t, "ListRooms", func() { err = <-listed })
	if err != nil || len(rooms) != 0 {
		t.Errorf("ListRooms = %v, %v; want none", rooms, err)
	}
	if got := log.String(); !strings.Contains(got, "files=1") { // the pipe
		t.Errorf("log: %s", got)
	}
	if err := os.Remove(pipe); err != nil {
		t.Error(err)
	}
}
