package store

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// TestEventsPageBytes reads a log in pages bounded by bytes: no page is over the bound unless one
// event alone is, and following lastSeq returns every event once.
func TestEventsPageBytes(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	ctx := context.Background()
	sizes := []int{400, 400, 400, 5000, 100, 900, 1}
	for _, n := range sizes {
		id, _ := crypto.NewID(16)
		if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, "link:edit", strings.Repeat("A", n), 1); err != nil {
			t.Fatal(err)
		}
	}
	var after int64
	var pages []int
	for {
		envs, lastSeq, err := st.EventsPage(ctx, testRoomID, after, 1000, 1000)
		if err != nil {
			t.Fatal(err)
		}
		total := 0
		for _, env := range envs {
			if env.Seq != after+1 {
				t.Fatalf("seq %d after %d", env.Seq, after)
			}
			after = env.Seq
			total += len(env.Blob)
		}
		if total > 1000 && len(envs) != 1 {
			t.Errorf("page of %d events has %d bytes, want at most 1000", len(envs), total)
		}
		pages = append(pages, len(envs))
		if len(envs) == 0 || after >= lastSeq {
			break
		}
	}
	if after != int64(len(sizes)) {
		t.Errorf("read up to seq %d, want %d", after, len(sizes))
	}
	if want := []int{2, 1, 1, 2, 1}; len(pages) != len(want) {
		t.Errorf("events per page = %v, want %v", pages, want)
	}
}

func TestSnapshotSize(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	ctx := context.Background()
	if _, err := st.SnapshotSize(ctx, testRoomID, 0); !errors.Is(err, ErrNoSnapshot) {
		t.Fatalf("no snapshot: %v, want ErrNoSnapshot", err)
	}
	appendEventsAt(t, st, testRoomID, 2, 1)
	for i, n := range []int{10, 20} {
		if err := st.PutSnapshot(ctx, testRoomID, int64(i+1), strings.Repeat("A", n), 1, 1); err != nil {
			t.Fatal(err)
		}
	}
	for before, want := range map[int64]int64{0: 20, 3: 20, 2: 10} {
		if n, err := st.SnapshotSize(ctx, testRoomID, before); err != nil || n != want {
			t.Errorf("before %d: size %d, %v; want %d", before, n, err, want)
		}
	}
	if _, err := st.SnapshotSize(ctx, testRoomID, 1); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("before the oldest: %v, want ErrNoSnapshot", err)
	}
}
