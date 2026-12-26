package store

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// newBatch returns n new events with blobs of size bytes.
func newBatch(t *testing.T, n, size int) []NewEvent {
	t.Helper()
	evs := make([]NewEvent, n)
	for i := range evs {
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		evs[i] = NewEvent{ID: id, Blob: strings.Repeat("x", size)}
	}
	return evs
}

// wantLog checks that the room holds exactly these events, with seq 1, 2, ….
func wantLog(t *testing.T, st *Store, want ...NewEvent) {
	t.Helper()
	rows, last, err := st.Events(t.Context(), testRoomID, 0, 1000)
	if err != nil || last != int64(len(want)) || len(rows) != len(want) {
		t.Fatalf("log: %d events, lastSeq %d, %v; want %d", len(rows), last, err, len(want))
	}
	for i, row := range rows {
		if row.Seq != int64(i+1) || row.ID != want[i].ID || row.Blob != want[i].Blob || row.Actor != "link:edit" {
			t.Errorf("event %d is seq %d, id %s, actor %s; want id %s", i+1, row.Seq, row.ID, row.Actor, want[i].ID)
		}
	}
}

// TestAppendEventsAtomic: an event that cannot be written in the middle leaves none of the others.
func TestAppendEventsAtomic(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	edit := linkCred(st, testRoomID, RoleEdit)
	evs := newBatch(t, 5, 100)
	evs[3].Blob = "poison"
	r, err := st.acquire(ctx, testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	if _, err := r.db.ExecContext(ctx, `CREATE TRIGGER fails BEFORE INSERT ON events WHEN NEW.blob = 'poison'
		BEGIN SELECT RAISE(ABORT, 'no'); END`); err != nil {
		t.Fatal(err)
	}
	if res, err := st.AppendEvents(ctx, testRoomID, edit, evs, 7); err == nil || res != nil {
		t.Fatalf("AppendEvents = %v, %v; want an error", res, err)
	}
	wantLog(t, st)
	if _, err := r.db.ExecContext(ctx, `DROP TRIGGER fails`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvents(ctx, testRoomID, edit, evs, 8); err != nil {
		t.Fatal(err)
	}
	wantLog(t, st, evs...)
}

func TestAppendEventsIdempotent(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	edit := linkCred(st, testRoomID, RoleEdit)
	evs := newBatch(t, 4, 100)
	first, err := st.AppendEvents(ctx, testRoomID, edit, evs[:2], 10)
	if want := []AppendResult{{Seq: 1, TS: 10}, {Seq: 2, TS: 10}}; err != nil || !reflect.DeepEqual(first, want) {
		t.Fatalf("first = %+v, %v; want %+v", first, err, want)
	}
	again, err := st.AppendEvents(ctx, testRoomID, edit, evs[:2], 20)
	if want := []AppendResult{{1, 10, true}, {2, 10, true}}; err != nil || !reflect.DeepEqual(again, want) {
		t.Errorf("again = %+v, %v; want %+v", again, err, want)
	}
	// Only a part is there already, in the middle and at the end.
	mixed := []NewEvent{evs[2], evs[1], evs[3], evs[0]}
	part, err := st.AppendEvents(ctx, testRoomID, edit, mixed, 30)
	if want := []AppendResult{{3, 30, false}, {2, 10, true}, {4, 30, false}, {1, 10, true}}; err != nil || !reflect.DeepEqual(part, want) {
		t.Errorf("part = %+v, %v; want %+v", part, err, want)
	}
	wantLog(t, st, evs...)
}

func TestAppendEventsBadInput(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	evs := newBatch(t, 2, 10)
	twice := NewEvent{ID: evs[0].ID, Blob: "other"}
	for name, bad := range map[string][]NewEvent{
		"no event":      nil,
		"bad id":        {evs[0], {ID: "short", Blob: "b"}},
		"empty blob":    {evs[0], {ID: evs[1].ID}},
		"an id twice":   {evs[0], evs[1], twice},
		"the same pair": {twice, twice},
	} {
		if _, err := st.AppendEvents(t.Context(), testRoomID, linkCred(st, testRoomID, RoleEdit), bad, 1); !errors.Is(err, ErrBadInput) {
			t.Errorf("%s: %v, want ErrBadInput", name, err)
		}
	}
	wantLog(t, st)
}

func TestAppendEventsRoomFull(t *testing.T) {
	ctx := t.Context()
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	const maxBytes = 1 << 20
	st.SetLimits(maxBytes)
	edit := linkCred(st, testRoomID, RoleEdit)
	evs := newBatch(t, 34, 32<<10) // 1088 KiB; each event alone would fit
	if _, err := st.AppendEvents(ctx, testRoomID, edit, evs, 1); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("a batch over the limit: %v, want ErrRoomFull", err)
	}
	wantLog(t, st)

	if _, err := st.AppendEvents(ctx, testRoomID, edit, evs[:16], 2); err != nil {
		t.Fatal(err)
	}
	// The room is over the limit with its WAL only, and only the new part of the batch fits.
	size, wal := checkedRoomSize(t, st), sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
	if all, part := int64(26*32<<10), int64(10*32<<10); size+part <= maxBytes || size-wal+part > maxBytes || size-wal+all <= maxBytes {
		t.Fatalf("size %d with a WAL of %d does not test it", size, wal)
	}
	res, err := st.AppendEvents(ctx, testRoomID, edit, evs[:26], 3)
	if err != nil || res[25] != (AppendResult{Seq: 26, TS: 3}) {
		t.Fatalf("a batch whose new part fits: %v", err)
	}
	if _, err := st.AppendEvents(ctx, testRoomID, edit, evs, 4); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("a batch whose new part does not fit: %v, want ErrRoomFull", err)
	}
	// A retry adds nothing, so a full room answers it.
	st.SetLimits(1)
	if res, err = st.AppendEvents(ctx, testRoomID, edit, evs[:26], 5); err != nil || res[25] != (AppendResult{26, 3, true}) {
		t.Errorf("a retry in a full room: %v", err)
	}
	st.SetLimits(maxBytes)
	wantLog(t, st, evs[:26]...)
}

// TestAppendEventsCountsPages: the limit is for what the room really needs, also with rows that take
// clearly more than their blobs, and a batch refused for it leaves nothing in the WAL file.
func TestAppendEventsCountsPages(t *testing.T) {
	for name, size := range map[string]int{"small events": 40, "one event per page": 2100} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			evs := newBatch(t, 500, size)
			room := func(limit int64) (*Store, error) {
				st := newTestStore(t)
				createTestRoom(t, st, testRoomID)
				st.SetLimits(limit)
				_, err := st.AppendEvents(ctx, testRoomID, linkCred(st, testRoomID, RoleEdit), evs, 1)
				return st, err
			}
			wal := func(st *Store) int64 {
				return sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
			}
			st, err := room(0)
			if err != nil {
				t.Fatal(err)
			}
			need := checkedRoomSize(t, st) - wal(st)
			if st, err = room(need); err != nil {
				t.Errorf("a batch that just fits: %v", err)
			}
			wantLog(t, st, evs...)

			if st, err = room(need - 1); !errors.Is(err, ErrRoomFull) {
				t.Errorf("one byte over the limit: %v, want ErrRoomFull", err)
			}
			wantLog(t, st)
			if n := wal(st); n != 0 {
				t.Errorf("the refused batch left %d bytes in the WAL file", n)
			}
			if left := checkedRoomSize(t, st); left >= need/2 {
				t.Errorf("the empty room has %d bytes", left)
			}
		})
	}
}

// TestDropFailedWriteCancelled: a request that ended does not keep the space of its failed write.
func TestDropFailedWriteCancelled(t *testing.T) {
	st := newTestStore(t)
	createTestRoom(t, st, testRoomID)
	evs := newBatch(t, 1, 1000)
	if _, err := st.AppendEvents(t.Context(), testRoomID, linkCred(st, testRoomID, RoleEdit), evs, 1); err != nil {
		t.Fatal(err)
	}
	r, err := st.acquire(t.Context(), testRoomID)
	if err != nil {
		t.Fatal(err)
	}
	defer st.release(r)
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	drop := func(known int64) int64 {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.walBytes = known
		st.dropFailedWrite(cancelled, r, testRoomID)
		return sumFiles(t, filepath.Join(st.dataDir, "rooms"), testRoomID+".db-wal")
	}
	size := r.walBytes
	if n := drop(size); n != size || n == 0 {
		t.Errorf("a WAL that did not grow went from %d to %d bytes", size, n)
	}
	if n := drop(size - 1); n != 0 {
		t.Errorf("a WAL that grew still has %d bytes", n)
	}
	wantLog(t, st, evs...)
}
