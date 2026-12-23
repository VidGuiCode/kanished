package mcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// fakeSink records the snapshots it was given and answers with err.
type fakeSink struct {
	puts  []int64
	blobs []string
	err   error
}

func (f *fakeSink) PutSnapshot(_ context.Context, upToSeq int64, blob string) error {
	f.puts = append(f.puts, upToSeq)
	f.blobs = append(f.blobs, blob)
	return f.err
}

// grow appends n more sealed events to the source: room.created first, then cards with ids that
// never repeat.
func grow(t *testing.T, k crypto.Key, src *fakeSource, n int) {
	t.Helper()
	from := int64(1)
	if len(src.envs) > 0 {
		from = src.envs[len(src.envs)-1].Seq + 1
	}
	var ps []events.Payload
	for i := 0; i < n; i++ {
		seq := from + int64(i)
		if seq == 1 {
			ps = append(ps, payloads(1)...)
			continue
		}
		ps = append(ps, events.Payload{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"card%07d","columnId":"colTodo0001","title":"Secret card %d","after":null}`, seq, seq)})
	}
	src.envs = append(src.envs, seal(t, k, from, ps)...)
}

// snapshotDue calls SnapshotIfDue and fails on an error.
func snapshotDue(t *testing.T, l *Loader, sink SnapshotSink) bool {
	t.Helper()
	ok, err := l.SnapshotIfDue(context.Background(), sink)
	if err != nil {
		t.Fatal(err)
	}
	return ok
}

func TestSnapshotIfDueThreshold(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 499)
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if snapshotDue(t, l, sink) {
		t.Fatal("499 events: a snapshot was written")
	}
	grow(t, k, src, 1)
	if !snapshotDue(t, l, sink) {
		t.Fatal("500 events: no snapshot")
	}
	if len(sink.puts) != 1 || sink.puts[0] != 500 {
		t.Fatalf("puts = %v, want [500]", sink.puts)
	}
	if snapshotDue(t, l, sink) {
		t.Fatal("a second call wrote again")
	}
	grow(t, k, src, 499)
	if snapshotDue(t, l, sink) {
		t.Fatal("999 events: a snapshot was written")
	}
	grow(t, k, src, 1)
	if !snapshotDue(t, l, sink) || len(sink.puts) != 2 || sink.puts[1] != 1000 {
		t.Fatalf("1000 events: puts = %v, want [500 1000]", sink.puts)
	}
	noContent(t, &buf)
}

func TestSnapshotIfDueAfterExistingSnapshot(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 799)
	src.snapSeq, src.snapBlob = 300, snapshotOf(t, k, src.envs[:300], k)
	src.envs = src.envs[300:]
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if snapshotDue(t, l, sink) {
		t.Fatal("snapshot at 300, last seq 799: a snapshot was written")
	}
	grow(t, k, src, 1)
	if !snapshotDue(t, l, sink) || len(sink.puts) != 1 || sink.puts[0] != 800 {
		t.Fatalf("last seq 800: puts = %v, want [800]", sink.puts)
	}
}

func TestSnapshotRoundTrip(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if !snapshotDue(t, l, sink) {
		t.Fatal("no snapshot")
	}
	plain, err := crypto.Open(k, loaderRoom, crypto.PurposeSnapshot, sink.blobs[0])
	if err != nil {
		t.Fatalf("the blob does not open with the room key: %v", err)
	}
	st, err := events.LoadState(plain, events.Limits{})
	if err != nil {
		t.Fatalf("LoadState: %v", err)
	}
	if canon(t, st) != canon(t, replay(t, src.envs, k)) {
		t.Fatal("the snapshot state differs from the replayed state")
	}
	// A fresh loader starts from the written snapshot and reaches the same state.
	src.snapSeq, src.snapBlob = sink.puts[0], sink.blobs[0]
	src.calls = nil
	fresh, err := newTestLoader(src, k, &buf).Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if src.calls[0] != 499 || canon(t, fresh) != canon(t, st) {
		t.Fatalf("fresh loader: first after = %d, want 499, or state differs", src.calls[0])
	}
}

// TestSnapshotSkippedEvents: an event that does not decrypt never stops snapshots, because every
// client fails on it in the same way (PROTOCOL.md §4.6).
func TestSnapshotSkippedEvents(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	src.envs[10].Blob = src.envs[10].Blob[:len(src.envs[10].Blob)-4] + "AAAA" // damaged
	src.envs[11].Blob = "AAAA"                                                // not a blob at all
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if !snapshotDue(t, l, sink) || len(sink.puts) != 1 || sink.puts[0] != 500 {
		t.Fatalf("puts = %v, want [500]", sink.puts)
	}
	if l.Skipped() != 2 || src.formats != 0 {
		t.Fatalf("skipped %d, format requests %d; want 2 and 0", l.Skipped(), src.formats)
	}
	noContent(t, &buf)
}

// TestSnapshotUnknownEvent: an event that opened but is unknown stops snapshots until the server
// shows the same format version, and for good when it shows a newer one (PROTOCOL.md §4.6).
func TestSnapshotUnknownEvent(t *testing.T) {
	setup := func(t *testing.T) (*fakeSource, *Loader, *fakeSink, *bytes.Buffer) {
		k := testKey(t)
		src := &fakeSource{}
		grow(t, k, src, 500)
		src.envs[10].Blob = mustSeal(t, k, crypto.PurposeEvent, []byte(`{"v":1,"type":"card.painted","by":"memberAna01","at":1,"data":{}}`))
		buf := &bytes.Buffer{}
		return src, newTestLoader(src, k, buf), &fakeSink{}, buf
	}
	t.Run("same format", func(t *testing.T) {
		src, l, sink, _ := setup(t)
		src.formatErr = errors.New("connection reset")
		if ok, err := l.SnapshotIfDue(context.Background(), sink); ok || err == nil || len(sink.puts) != 0 {
			t.Fatalf("a snapshot was written before the server's format version was known: %v %v", ok, err)
		}
		src.formatErr = nil
		if !snapshotDue(t, l, sink) || len(sink.puts) != 1 {
			t.Fatalf("puts = %v, want one", sink.puts)
		}
	})
	t.Run("newer server", func(t *testing.T) {
		src, l, sink, buf := setup(t)
		src.format = events.FormatVersion + 1
		for range 2 {
			if snapshotDue(t, l, sink) || len(sink.puts) != 0 {
				t.Fatal("a snapshot without the unknown event was written")
			}
		}
		if src.formats != 1 || !strings.Contains(buf.String(), "snapshots stopped") {
			t.Fatalf("format requests %d, log %s", src.formats, buf.String())
		}
	})
}

func TestSnapshotConflict(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	l := newTestLoader(src, k, &bytes.Buffer{})
	sink := &fakeSink{err: ErrSnapshotConflict}
	if snapshotDue(t, l, sink) {
		t.Fatal("a conflict reported a written snapshot")
	}
	grow(t, k, src, 499)
	if snapshotDue(t, l, sink) || len(sink.puts) != 1 {
		t.Fatalf("retried before 500 more events: puts = %v", sink.puts)
	}
	grow(t, k, src, 1)
	sink.err = nil
	if !snapshotDue(t, l, sink) || len(sink.puts) != 2 || sink.puts[1] != 1000 {
		t.Fatalf("after 500 more events: puts = %v, want [500 1000]", sink.puts)
	}
}

func TestSnapshotSinkError(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	l := newTestLoader(src, k, &bytes.Buffer{})
	boom := errors.New("server error")
	sink := &fakeSink{err: boom}
	ok, err := l.SnapshotIfDue(context.Background(), sink)
	if ok || !errors.Is(err, boom) {
		t.Fatalf("SnapshotIfDue = %v, %v; want false, the sink error", ok, err)
	}
	// Not marked as written: the next call tries again.
	sink.err = nil
	if !snapshotDue(t, l, sink) || len(sink.puts) != 2 {
		t.Fatalf("no retry after a sink error: puts = %v", sink.puts)
	}
}

func TestSnapshotRefreshError(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{snapErr: errors.New("connection reset")}
	ok, err := newTestLoader(src, k, &bytes.Buffer{}).SnapshotIfDue(context.Background(), &fakeSink{})
	if ok || err == nil {
		t.Fatalf("SnapshotIfDue = %v, %v; want the refresh error", ok, err)
	}
}

func TestSnapshotTooLarge(t *testing.T) {
	old := maxSnapshotBlob
	maxSnapshotBlob = 100
	t.Cleanup(func() { maxSnapshotBlob = old })
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if snapshotDue(t, l, sink) || len(sink.puts) != 0 {
		t.Fatal("a snapshot over the size limit was written")
	}
	if !strings.Contains(buf.String(), "snapshot too large") {
		t.Fatalf("no warn line: %s", buf.String())
	}
	// The next event does not encode the whole board again; 500 more events do.
	buf.Reset()
	grow(t, k, src, 1)
	if snapshotDue(t, l, sink) || strings.Contains(buf.String(), "snapshot too large") {
		t.Fatalf("a too large snapshot was tried again with the next event: %s", buf.String())
	}
	grow(t, k, src, 499)
	if snapshotDue(t, l, sink) || !strings.Contains(buf.String(), "snapshot too large") {
		t.Fatalf("no new attempt after 500 more events: %s", buf.String())
	}
}

// TestSnapshotTooLargeIsNotEncoded: a board over the limit is not turned into text to find that out.
func TestSnapshotTooLargeIsNotEncoded(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	l := newTestLoader(src, k, &bytes.Buffer{})
	st, err := l.Refresh(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for id := range st.Cards {
		st.Cards[id].Description = strings.Repeat("x", 80_000) // 40 MB together
	}
	sink := &fakeSink{}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	written := snapshotDue(t, l, sink)
	runtime.ReadMemStats(&after)
	if n := after.TotalAlloc - before.TotalAlloc; written || len(sink.puts) != 0 || n > 4<<20 {
		t.Errorf("written %v, %d KB allocated", written, n>>10)
	}
}

// memorySink is a sink that has memory for a snapshot or not.
type memorySink struct {
	fakeSink
	full           bool
	size, released int
}

func (m *memorySink) ReserveSnapshot(size int) (func(), bool) {
	m.size = size
	return func() { m.released++ }, !m.full
}

func TestSnapshotMemory(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	l := newTestLoader(src, k, &bytes.Buffer{})
	sink := &memorySink{full: true}
	if snapshotDue(t, l, sink) || len(sink.puts) != 0 || sink.released != 0 {
		t.Fatalf("without memory: puts %v, released %d", sink.puts, sink.released)
	}
	sink.full = false
	grow(t, k, src, 49)
	if snapshotDue(t, l, sink) {
		t.Fatal("tried again at once")
	}
	grow(t, k, src, 1)
	if !snapshotDue(t, l, sink) || len(sink.puts) != 1 || sink.released != 1 {
		t.Fatalf("with memory: puts %v, released %d", sink.puts, sink.released)
	}
	if sink.size != len(sink.blobs[0]) {
		t.Errorf("asked for %d bytes, the snapshot has %d", sink.size, len(sink.blobs[0]))
	}
}

func TestSnapshotNoSecretsInLogs(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	src.envs[3].Blob = "AAAA" // unreadable: the skipped path logs
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	if _, err := l.SnapshotIfDue(context.Background(), &fakeSink{}); err != nil {
		t.Fatal(err)
	}
	// The written path logs nothing with content either.
	src2 := &fakeSource{}
	grow(t, k, src2, 500)
	sink := &fakeSink{}
	if !snapshotDue(t, newTestLoader(src2, k, &buf), sink) {
		t.Fatal("no snapshot")
	}
	noContent(t, &buf)
	for _, s := range []string{crypto.B64U(k[:]), sink.blobs[0], src.envs[0].Blob} {
		if strings.Contains(buf.String(), s) {
			t.Fatal("log holds the key or a blob")
		}
	}
}

// compacted returns a source whose room has n events, of which only those from first on are still
// stored, with a good snapshot at each given seq (at most two, newest first). It also returns the
// full log for reference.
func compacted(t *testing.T, k crypto.Key, n int, first int64, snaps ...int64) (*fakeSource, []events.Envelope) {
	t.Helper()
	src := &fakeSource{}
	grow(t, k, src, n)
	all := src.envs
	src.envs = all[first-1:]
	if len(snaps) > 0 {
		src.snapSeq, src.snapBlob = snaps[0], snapshotOf(t, k, all[:snaps[0]], k)
	}
	if len(snaps) > 1 {
		src.older = &StoredSnapshot{UpToSeq: snaps[1], Blob: snapshotOf(t, k, all[:snaps[1]], k), FormatVersion: 1}
	}
	return src, all
}

// writtenState opens the last snapshot a sink was given.
func writtenState(t *testing.T, k crypto.Key, sink *fakeSink) *events.State {
	t.Helper()
	plain, err := crypto.Open(k, loaderRoom, crypto.PurposeSnapshot, sink.blobs[len(sink.blobs)-1])
	if err != nil {
		t.Fatal(err)
	}
	st, err := events.LoadState(plain, events.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	return st
}

// TestIdleLoaderAfterCompaction: a Loader that slept while the server compacted events it had not
// seen loads the board again, and the snapshot it writes holds every card.
func TestIdleLoaderAfterCompaction(t *testing.T) {
	k := testKey(t)
	src, all := compacted(t, k, 1100, 101, 600)
	kept := src.envs
	src.envs = all[:50]
	snapBlob := src.snapBlob
	src.snapBlob = ""
	l := newTestLoader(src, k, &bytes.Buffer{})
	if _, err := l.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	src.envs, src.snapBlob = kept, snapBlob
	want := canon(t, replay(t, all, k))
	st, err := l.Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if canon(t, st) != want {
		t.Fatalf("%d cards after the gap, want the full board", len(st.Cards))
	}
	sink := &fakeSink{}
	if !snapshotDue(t, l, sink) || canon(t, writtenState(t, k, sink)) != want {
		t.Fatal("the written snapshot is not the full board")
	}
}

// TestUnreadableNewestSnapshot: the snapshot behind the unreadable one is used (PROTOCOL.md §6.3).
func TestUnreadableNewestSnapshot(t *testing.T) {
	k := testKey(t)
	room, all := compacted(t, k, 1000, 101, 600, 500)
	want := canon(t, replay(t, all, k))
	for name, blob := range map[string]string{
		"junk":        mustSeal(t, k, crypto.PurposeSnapshot, []byte(`[1,2]`)),
		"other key":   snapshotOf(t, testKey(t), all[:600], k),
		"wrong place": snapshotOf(t, k, all[:550], k),
	} {
		t.Run(name, func(t *testing.T) {
			src := &fakeSource{envs: room.envs, snapSeq: 600, snapBlob: blob, older: room.older}
			l := newTestLoader(src, k, &bytes.Buffer{})
			st, err := l.Refresh(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if fmt.Sprint(src.befores) != "[0 600]" || src.calls[0] != 499 {
				t.Fatalf("snapshots asked before %v, events after %v", src.befores, src.calls)
			}
			if canon(t, st) != want {
				t.Fatal("the board differs from the full replay")
			}
			sink := &fakeSink{}
			if !snapshotDue(t, l, sink) || canon(t, writtenState(t, k, sink)) != want {
				t.Fatal("the written snapshot is not the full board")
			}
		})
	}
}

// TestHistoryMissing: with no readable snapshot over a hole there is an error and never a snapshot.
// A later good snapshot heals the Loader.
func TestHistoryMissing(t *testing.T) {
	k := testKey(t)
	src, all := compacted(t, k, 700, 101, 600, 500)
	good := src.snapBlob
	junk := mustSeal(t, k, crypto.PurposeSnapshot, []byte(`{}`))
	src.snapBlob, src.older.Blob = junk, junk
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	for range 2 {
		_, err := l.Refresh(context.Background())
		var te *ToolError
		if !errors.As(err, &te) || !strings.Contains(te.Msg, "the history before #101 is not available") {
			t.Fatalf("err = %v", err)
		}
		if ok, err := l.SnapshotIfDue(context.Background(), sink); ok || err == nil || len(sink.puts) != 0 {
			t.Fatalf("a snapshot was written over the hole: %v %v", ok, err)
		}
	}
	noContent(t, &buf)
	src.snapBlob = good
	st, err := l.Refresh(context.Background())
	if err != nil || canon(t, st) != canon(t, replay(t, all, k)) {
		t.Fatalf("not healed by a good snapshot: %v", err)
	}
	// The end of the log is missing: nothing stored after the snapshot although lastSeq is higher.
	src.envs = nil
	src.lastSeq = 800
	if _, err := newTestLoader(src, k, &buf).Refresh(context.Background()); err == nil || !strings.Contains(err.Error(), "before #801") {
		t.Fatalf("missing end of the log: %v", err)
	}
}

// TestNewerSnapshotFormat: a snapshot of a newer format version is refused with a clear sentence.
func TestNewerSnapshotFormat(t *testing.T) {
	k := testKey(t)
	src, _ := compacted(t, k, 10, 1)
	src.older = &StoredSnapshot{UpToSeq: 9, Blob: "AAAA", FormatVersion: events.FormatVersion + 1}
	src.snapSeq, src.snapBlob = 10, "AAAA"
	if _, err := newTestLoader(src, k, &bytes.Buffer{}).Refresh(context.Background()); !errors.Is(err, ErrOutdated) {
		t.Fatalf("err = %v, want ErrOutdated", err)
	}
}

// TestRestoredBackup: the server's log ends before the cursor, so the board is loaded again and a
// later snapshot holds nothing from before the restore.
func TestRestoredBackup(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	src.envs = seal(t, k, 1, payloads(6))
	l := newTestLoader(src, k, &bytes.Buffer{})
	if _, err := l.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	src.envs = src.envs[:3]
	st, err := l.Refresh(context.Background())
	if err != nil || canon(t, st) != canon(t, replay(t, src.envs, k)) {
		t.Fatalf("the board still holds cards from before the restore: %v", err)
	}
	// Other events than before the restore take the seqs 4, 5, ...
	for i := range 597 {
		seq := int64(4 + i)
		src.envs = append(src.envs, seal(t, k, seq, []events.Payload{{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"after%06d","columnId":"colTodo0001","title":"New","after":null}`, seq)}})...)
	}
	sink := &fakeSink{}
	if !snapshotDue(t, l, sink) || canon(t, writtenState(t, k, sink)) != canon(t, replay(t, src.envs, k)) {
		t.Fatal("the written snapshot mixes the boards before and after the restore")
	}
}

// TestRestoredBackupThatGrewAgain: after the restore other events took the seqs up to the cursor and
// beyond before the next call, so only the id of the last applied event shows that the log changed.
func TestRestoredBackupThatGrewAgain(t *testing.T) {
	for _, total := range []int{6, 7, 600} {
		t.Run(fmt.Sprint(total), func(t *testing.T) {
			k := testKey(t)
			src := &fakeSource{}
			src.envs = seal(t, k, 1, payloads(6))
			l := newTestLoader(src, k, &bytes.Buffer{})
			if _, err := l.Refresh(context.Background()); err != nil {
				t.Fatal(err)
			}
			src.envs = src.envs[:5]
			for seq := int64(6); seq <= int64(total); seq++ {
				env := seal(t, k, seq, []events.Payload{{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
					Data: fmt.Appendf(nil, `{"cardId":"after%06d","columnId":"colTodo0001","title":"New","after":null}`, seq)}})[0]
				env.ID = fmt.Sprintf("new%019d", seq)
				src.envs = append(src.envs, env)
			}
			want := canon(t, replay(t, src.envs, k))
			sink := &fakeSink{}
			if wrote := snapshotDue(t, l, sink); wrote != (total == 600) {
				t.Fatalf("snapshot written: %v", wrote)
			} else if wrote && canon(t, writtenState(t, k, sink)) != want {
				t.Fatal("the written snapshot mixes the boards before and after the restore")
			}
			src.calls = nil
			if st, err := l.Refresh(context.Background()); err != nil || canon(t, st) != want {
				t.Fatalf("the board mixes the time before and after the restore: %v", err)
			}
			if len(src.calls) != 1 {
				t.Fatalf("%d event requests when nothing changed, want 1", len(src.calls))
			}
		})
	}
}

// TestRestoredBackupAtSnapshot: the same for a Loader whose state ends with its snapshot. It learns
// the id of that last event with the load itself, so one call before the restore is enough. A call
// that failed after the snapshot was read knows no id, so the next one starts again.
func TestRestoredBackupAtSnapshot(t *testing.T) {
	for name, calls := range map[string]int{"one call": 1, "two calls": 2, "a failed call": 0} {
		t.Run(name, func(t *testing.T) { restoredAtSnapshot(t, calls) })
	}
}

func restoredAtSnapshot(t *testing.T, calls int) {
	k := testKey(t)
	src, all := compacted(t, k, 10, 1, 10)
	l := newTestLoader(src, k, &bytes.Buffer{})
	if calls == 0 {
		src.failAfter = 1
		if _, err := l.Refresh(context.Background()); err == nil {
			t.Fatal("the failed events request gave no error")
		}
	}
	for range calls {
		if _, err := l.Refresh(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	src.snapSeq, src.snapBlob = 8, snapshotOf(t, k, all[:8], k)
	src.envs = append(all[:8:8], seal(t, k, 9, []events.Payload{
		{V: 1, Type: events.TypeColumnRenamed, By: "memberAna01", At: 1, Data: []byte(`{"columnId":"colTodo0001","title":"Later"}`)},
		{V: 1, Type: events.TypeCardArchived, By: "memberAna01", At: 1, Data: []byte(`{"cardId":"card0000002"}`)},
		{V: 1, Type: events.TypeCardArchived, By: "memberAna01", At: 1, Data: []byte(`{"cardId":"card0000003"}`)},
	})...)
	for i := range src.envs[8:] {
		src.envs[8+i].ID = fmt.Sprintf("new%019d", i)
	}
	st, err := l.Refresh(context.Background())
	if err != nil || canon(t, st) != canon(t, replay(t, src.envs, k)) {
		t.Fatalf("the board mixes the time before and after the restore: %v", err)
	}
	// The next snapshot, which every new client starts from, holds nothing from before the restore.
	grow(t, k, src, 500)
	sink := &fakeSink{}
	if !snapshotDue(t, l, sink) || canon(t, writtenState(t, k, sink)) != canon(t, replay(t, src.envs, k)) {
		t.Fatal("the written snapshot mixes the boards before and after the restore")
	}
}

// afterRestore appends n events to src that only the restored room got: other cards under other ids.
func afterRestore(t *testing.T, k crypto.Key, src *fakeSource, n int) {
	t.Helper()
	for range n {
		seq := src.envs[len(src.envs)-1].Seq + 1
		env := seal(t, k, seq, []events.Payload{{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"after%06d","columnId":"colTodo0001","title":"New","after":null}`, seq)}})[0]
		env.ID = fmt.Sprintf("new%019d", seq)
		src.envs = append(src.envs, env)
	}
}

// TestRestoredDuringFirstLoad: the operator restores a backup between two requests of the very first
// load. That call already answers with the restored board, and nothing from before the restore is in
// a later board or in the snapshot written from it.
func TestRestoredDuringFirstLoad(t *testing.T) {
	for name, tc := range map[string]struct {
		events, snap, backup int
		call                 int // the Events call that meets the restored room
	}{
		"after the snapshot":        {events: 20, snap: 20, backup: 10, call: 1},
		"after a page of events":    {events: 1500, backup: 700, call: 2},
		"after a page, to nearly 0": {events: 1500, snap: 100, backup: 1, call: 2},
	} {
		t.Run(name, func(t *testing.T) {
			k := testKey(t)
			src := &fakeSource{}
			grow(t, k, src, tc.events)
			if tc.snap > 0 {
				src.snapSeq, src.snapBlob = int64(tc.snap), snapshotOf(t, k, src.envs[:tc.snap], k)
			}
			src.restore = func(call int) {
				if call == tc.call {
					src.envs, src.snapSeq, src.snapBlob = src.envs[:tc.backup:tc.backup], 0, ""
				}
			}
			l := newTestLoader(src, k, &bytes.Buffer{})
			for _, more := range []int{0, 30, 1500} {
				afterRestore(t, k, src, more)
				st, err := l.Refresh(context.Background())
				if err != nil || canon(t, st) != canon(t, replay(t, src.envs, k)) {
					t.Fatalf("%d events after the restore: the board is not the restored one: %v", more, err)
				}
			}
			sink := &fakeSink{}
			if !snapshotDue(t, l, sink) || canon(t, writtenState(t, k, sink)) != canon(t, replay(t, src.envs, k)) {
				t.Fatal("the written snapshot mixes the boards before and after the restore")
			}
		})
	}
}

// TestReplacedTwiceInOneCall: when the second load of a call meets another log as well, the call says
// so instead of showing a board that is gone, and the next call loads the present one.
func TestReplacedTwiceInOneCall(t *testing.T) {
	k := testKey(t)
	src, all := compacted(t, k, 20, 1, 20)
	src.restore = func(call int) {
		switch call {
		case 1:
			src.envs, src.snapSeq, src.snapBlob = all[:10:10], 10, snapshotOf(t, k, all[:10], k)
		case 2:
			src.envs, src.snapSeq, src.snapBlob = all[:5:5], 0, ""
		}
	}
	l := newTestLoader(src, k, &bytes.Buffer{})
	var te *ToolError
	if st, err := l.Refresh(context.Background()); st != nil || !errors.As(err, &te) ||
		te.Msg != "The board was replaced on the server while it was read. Try again." {
		t.Fatalf("Refresh = %v, %v", st, err)
	}
	afterRestore(t, k, src, 30)
	st, err := l.Refresh(context.Background())
	if err != nil || canon(t, st) != canon(t, replay(t, src.envs, k)) {
		t.Fatalf("the next call does not show the present board: %v", err)
	}
}

// TestSnapshotLate: a late upload is tried again snapshotPause events later, not with the next event.
func TestSnapshotLate(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	l := newTestLoader(src, k, &bytes.Buffer{})
	sink := &fakeSink{err: ErrSnapshotLate}
	if ok, err := l.SnapshotIfDue(context.Background(), sink); ok || !errors.Is(err, ErrSnapshotLate) {
		t.Fatalf("SnapshotIfDue = %v, %v", ok, err)
	}
	sink.err = nil
	grow(t, k, src, snapshotPause-1)
	if snapshotDue(t, l, sink) {
		t.Fatal("tried again before the pause was over")
	}
	grow(t, k, src, 1)
	if !snapshotDue(t, l, sink) || fmt.Sprint(sink.puts) != "[500 550]" {
		t.Fatalf("puts = %v, want [500 550]", sink.puts)
	}
}
