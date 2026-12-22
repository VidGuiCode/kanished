package mcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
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
	if src.calls[0] != 500 || canon(t, fresh) != canon(t, st) {
		t.Fatalf("fresh loader: first after = %d, want 500, or state differs", src.calls[0])
	}
}

func TestSnapshotSkippedEvents(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{}
	grow(t, k, src, 500)
	src.envs[10].Blob = src.envs[10].Blob[:len(src.envs[10].Blob)-4] + "AAAA" // damaged
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	sink := &fakeSink{}
	if snapshotDue(t, l, sink) || len(sink.puts) != 0 {
		t.Fatal("a snapshot was written although an event was unreadable")
	}
	if !strings.Contains(buf.String(), "snapshot skipped: unreadable events") {
		t.Fatalf("no warn line: %s", buf.String())
	}
	noContent(t, &buf)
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
