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
		if _, _, _, err := st.AppendEvent(ctx, testRoomID, id, linkCred(st, testRoomID, RoleEdit), strings.Repeat("A", n), 1); err != nil {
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

// TestSnapshotPieces reads snapshots piece by piece, as the server sends them.
func TestSnapshotPieces(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	ctx := context.Background()
	if _, err := st.SnapshotInfo(ctx, testRoomID, 0); !errors.Is(err, ErrNoSnapshot) {
		t.Fatalf("no snapshot: %v, want ErrNoSnapshot", err)
	}
	appendEventsAt(t, st, testRoomID, 2, 1)
	blobs := []string{"0123456789", strings.Repeat("abcdefghijklmnopq", 1000)}
	for i, blob := range blobs {
		if _, err := st.PutSnapshot(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), int64(i+1), blob, i+1, 1); err != nil {
			t.Fatal(err)
		}
	}
	for before, newest := range map[int64]int{0: 2, 3: 2, 2: 1} {
		blob := blobs[newest-1]
		want := SnapshotInfo{UpToSeq: int64(newest), FormatVersion: newest, Size: int64(len(blob))}
		info, err := st.SnapshotInfo(ctx, testRoomID, before)
		if err != nil || info != want {
			t.Fatalf("before %d: %+v, %v; want %+v", before, info, err, want)
		}
		var got strings.Builder
		for got.Len() < len(blob) {
			b, err := st.SnapshotPiece(ctx, testRoomID, info.UpToSeq, int64(got.Len()), 4096)
			if err != nil {
				t.Fatal(err)
			}
			got.Write(b)
		}
		if got.String() != blob {
			t.Errorf("before %d: the pieces do not give the blob", before)
		}
	}
	if _, err := st.SnapshotInfo(ctx, testRoomID, 1); !errors.Is(err, ErrNoSnapshot) {
		t.Errorf("before the oldest: %v, want ErrNoSnapshot", err)
	}
	for name, at := range map[string][2]int64{"deleted": {7, 0}, "past the end": {1, 10}} {
		if _, err := st.SnapshotPiece(ctx, testRoomID, at[0], at[1], 10); !errors.Is(err, ErrNoSnapshot) {
			t.Errorf("%s: %v, want ErrNoSnapshot", name, err)
		}
	}
}
