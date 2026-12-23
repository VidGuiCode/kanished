package mcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/logging"
)

// loaderRoom is a valid room id (22 base64url characters, 16 bytes).
const loaderRoom = "Qm9hcmQxMjM0NTY3ODkwMQ"

// fakeSource is an EventSource over Go-encrypted envelopes.
type fakeSource struct {
	envs      []events.Envelope
	snapSeq   int64
	snapBlob  string
	older     *StoredSnapshot // the snapshot behind the newest one
	befores   []int64         // the `before` of every Snapshot call
	format    int             // the server's format version (0 → 1)
	formats   int             // number of FormatVersion calls
	formatErr error
	calls     []int64 // the `after` of every Events call
	failAfter int     // when > 0, the Events call with this number (1-based) fails once
	snapErr   error
	lastSeq   int64 // the room's lastSeq when envs is empty

	// late is an event another client stores between the server's read of the events and its read of
	// lastSeq: the next Events call counts it but does not return it.
	late *events.Envelope

	// restore, when set, is called with the number (1-based) of each Events call before it is
	// answered: a test puts another log there, as an operator who restores a backup does.
	restore func(call int)
}

func (f *fakeSource) Snapshot(_ context.Context, before int64) (StoredSnapshot, error) {
	f.befores = append(f.befores, before)
	if f.snapErr != nil {
		return StoredSnapshot{}, f.snapErr
	}
	if f.snapBlob != "" && (before == 0 || f.snapSeq < before) {
		return StoredSnapshot{UpToSeq: f.snapSeq, Blob: f.snapBlob, FormatVersion: 1}, nil
	}
	if f.older != nil && f.older.UpToSeq < before {
		return *f.older, nil
	}
	return StoredSnapshot{}, ErrNoSnapshot
}

func (f *fakeSource) FormatVersion(_ context.Context) (int, error) {
	f.formats++
	return max(f.format, 1), f.formatErr
}

func (f *fakeSource) Events(_ context.Context, after int64, limit int) ([]events.Envelope, int64, error) {
	f.calls = append(f.calls, after)
	if f.restore != nil {
		f.restore(len(f.calls))
	}
	if f.failAfter > 0 && len(f.calls) == f.failAfter {
		f.failAfter = 0
		return nil, 0, errors.New("connection reset")
	}
	last := f.lastSeq
	if n := len(f.envs); n > 0 {
		last = f.envs[n-1].Seq
	}
	envs := f.envs
	if f.late != nil {
		last, f.envs, f.late = f.late.Seq, append(envs[:len(envs):len(envs)], *f.late), nil
	}
	var out []events.Envelope
	for _, e := range envs {
		if e.Seq > after && len(out) < limit {
			out = append(out, e)
		}
	}
	return out, last, nil
}

func testKey(t *testing.T) crypto.Key {
	t.Helper()
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// payloads returns n payloads: room.created then n-1 cards (all text is fixture text).
func payloads(n int) []events.Payload {
	ps := []events.Payload{{V: 1, Type: events.TypeRoomCreated, By: "memberAna01", At: 1,
		Data: []byte(`{"name":"Secret room","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)}}
	for i := 1; i < n; i++ {
		ps = append(ps, events.Payload{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"card%07d","columnId":"colTodo0001","title":"Secret card %d","after":null}`, i, i)})
	}
	return ps
}

// seal encrypts payloads as envelopes seq from..from+len-1.
func seal(t *testing.T, k crypto.Key, from int64, ps []events.Payload) []events.Envelope {
	t.Helper()
	out := make([]events.Envelope, 0, len(ps))
	for i, p := range ps {
		blob, err := events.Encrypt(k, loaderRoom, p)
		if err != nil {
			t.Fatal(err)
		}
		seq := from + int64(i)
		out = append(out, events.Envelope{Seq: seq, ID: fmt.Sprintf("evt%019d", seq), Actor: events.ActorLinkOwner, TS: 1795770000000 + seq, Blob: blob})
	}
	return out
}

// replay applies payloads directly, as the reference state.
func replay(t *testing.T, envs []events.Envelope, k crypto.Key) *events.State {
	t.Helper()
	st := events.NewState(events.Limits{})
	for _, e := range envs {
		p, err := events.Decrypt(k, loaderRoom, e)
		if err != nil {
			t.Fatal(err)
		}
		st.Apply(e, p)
	}
	return st
}

func canon(t *testing.T, st *events.State) string {
	t.Helper()
	b, err := st.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func newTestLoader(src EventSource, k crypto.Key, buf *bytes.Buffer) *Loader {
	return NewLoader(src, k, loaderRoom, events.Limits{}, logging.New(buf, "debug"))
}

// noContent fails when a log line holds fixture content.
func noContent(t *testing.T, buf *bytes.Buffer) {
	t.Helper()
	for _, s := range []string{"Secret", "memberAna01"} {
		if strings.Contains(buf.String(), s) {
			t.Fatalf("log holds content %q: %s", s, buf.String())
		}
	}
}

func TestLoaderFromEvents(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(5))
	src := &fakeSource{envs: all[:3]}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	st, err := l.Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.LastSeq != 3 || len(st.Cards) != 2 {
		t.Fatalf("after 3 events: lastSeq %d cards %d", st.LastSeq, len(st.Cards))
	}
	src.envs = all
	src.calls = nil
	st, err = l.Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.LastSeq != 5 || len(st.Cards) != 4 {
		t.Fatalf("after 5 events: lastSeq %d cards %d", st.LastSeq, len(st.Cards))
	}
	// From the last applied event on, which comes again so that its id can be compared.
	if fmt.Sprint(src.calls) != "[2]" {
		t.Fatalf("second refresh asked after=%v, want [2]", src.calls)
	}
	if canon(t, st) != canon(t, replay(t, all, k)) {
		t.Fatal("state differs from a full replay")
	}
	noContent(t, &buf)
}

func TestLoaderPaging(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(2500))
	src := &fakeSource{envs: all}
	var buf bytes.Buffer
	st, err := newTestLoader(src, k, &buf).Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprint(src.calls); got != "[0 1000 2000]" {
		t.Fatalf("Events calls after=%s, want [0 1000 2000]", got)
	}
	if st.LastSeq != 2500 {
		t.Fatalf("lastSeq %d", st.LastSeq)
	}
}

// TestLoaderRestoredBackup loads a room, then cuts its log back as a restored backup does and adds
// other events under the same seqs: the state must be that of a fresh load, with and without a
// snapshot in the backup.
func TestLoaderRestoredBackup(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(10))
	for name, snapSeq := range map[string]int64{"no snapshot": 0, "snapshot": 4} {
		t.Run(name, func(t *testing.T) {
			src := &fakeSource{envs: all}
			var buf bytes.Buffer
			l := newTestLoader(src, k, &buf)
			if _, err := l.Refresh(t.Context()); err != nil {
				t.Fatal(err)
			}
			other := events.Payload{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
				Data: []byte(`{"cardId":"cardOther01","columnId":"colTodo0001","title":"Other","after":null}`)}
			src.envs = append(slices.Clone(all[:5]), seal(t, k, 6, []events.Payload{other})...)
			if snapSeq > 0 {
				src.snapSeq, src.snapBlob = snapSeq, snapshotOf(t, k, all[:snapSeq], k)
			}
			src.snapErr = errors.New("connection reset")
			if _, err := l.Refresh(t.Context()); err == nil {
				t.Fatal("a failed reload reported no error")
			}
			src.snapErr = nil
			st, err := l.Refresh(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if got, want := canon(t, st), canon(t, replay(t, src.envs, k)); got != want {
				t.Errorf("state after the restore:\n%s\nwant\n%s", got, want)
			}
			if l.snapUpTo != snapSeq {
				t.Errorf("snapUpTo = %d, want %d", l.snapUpTo, snapSeq)
			}
		})
	}
}

// TestLoaderRestoredBackupSameLastEvent: after the restore the last event was sent again. It has its
// old id and its old seq, but the event before it is another one.
func TestLoaderRestoredBackupSameLastEvent(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(10))
	src := &fakeSource{envs: all}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	if _, err := l.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	other := events.Payload{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
		Data: []byte(`{"cardId":"cardOther01","columnId":"colTodo0001","title":"Other","after":null}`)}
	again := all[9]
	again.TS += 60_000
	src.envs = append(slices.Clone(all[:8]), append(seal(t, k, 9, []events.Payload{other}), again)...)
	st, err := l.Refresh(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, st), canon(t, replay(t, src.envs, k)); got != want {
		t.Errorf("state after the restore:\n%s\nwant\n%s", got, want)
	}
}

// snapshotOf seals the state of envs as a snapshot blob.
func snapshotOf(t *testing.T, k crypto.Key, envs []events.Envelope, kr crypto.Key) string {
	t.Helper()
	raw, err := replay(t, envs, kr).CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(k, loaderRoom, crypto.PurposeSnapshot, raw)
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

func TestLoaderSnapshot(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(12))
	src := &fakeSource{envs: all[10:], snapSeq: 10, snapBlob: snapshotOf(t, k, all[:10], k)}
	var buf bytes.Buffer
	st, err := newTestLoader(src, k, &buf).Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// The first page asks for the snapshot's last event as well, so that its id is known.
	if src.calls[0] != 9 {
		t.Fatalf("events asked after %d, want 9", src.calls[0])
	}
	if canon(t, st) != canon(t, replay(t, all, k)) {
		t.Fatal("snapshot + events differ from the full replay")
	}
}

func TestLoaderBadSnapshot(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(4))
	for name, blob := range map[string]string{
		"other key":   snapshotOf(t, testKey(t), all, k),
		"not a state": mustSeal(t, k, crypto.PurposeSnapshot, []byte(`[1,2]`)),
	} {
		t.Run(name, func(t *testing.T) {
			src := &fakeSource{envs: all, snapSeq: 3, snapBlob: blob}
			var buf bytes.Buffer
			st, err := newTestLoader(src, k, &buf).Refresh(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(buf.String(), "snapshot unreadable, loading from events") {
				t.Fatalf("no warning: %s", buf.String())
			}
			if src.calls[0] != 0 || canon(t, st) != canon(t, replay(t, all, k)) {
				t.Fatal("did not replay from the events")
			}
			noContent(t, &buf)
		})
	}
}

func mustSeal(t *testing.T, k crypto.Key, purpose string, pt []byte) string {
	t.Helper()
	b, err := crypto.Seal(k, loaderRoom, purpose, pt)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestLoaderWrongKey(t *testing.T) {
	k, other := testKey(t), testKey(t)
	src := &fakeSource{envs: seal(t, other, 1, payloads(3))}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	if _, err := l.Refresh(context.Background()); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("got %v, want ErrWrongKey", err)
	}
	if _, err := l.Refresh(context.Background()); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("second refresh: got %v, want ErrWrongKey", err)
	}
	noContent(t, &buf)
}

func TestLoaderWrongKeyCompacted(t *testing.T) {
	k, other := testKey(t), testKey(t)
	all := seal(t, other, 1, payloads(12))
	src := &fakeSource{envs: all[10:], snapSeq: 10, snapBlob: snapshotOf(t, other, all[:10], other)}
	var buf bytes.Buffer
	if _, err := newTestLoader(src, k, &buf).Refresh(context.Background()); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("got %v, want ErrWrongKey", err)
	}
}

func TestLoaderWrongKeyNoEvents(t *testing.T) {
	k, other := testKey(t), testKey(t)
	all := seal(t, other, 1, payloads(3))
	src := &fakeSource{snapSeq: 3, snapBlob: snapshotOf(t, other, all, other)}
	var buf bytes.Buffer
	if _, err := newTestLoader(src, k, &buf).Refresh(context.Background()); !errors.Is(err, ErrWrongKey) {
		t.Fatalf("got %v, want ErrWrongKey", err)
	}
}

func TestLoaderDamagedEvent(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(5))
	damaged := append([]events.Envelope(nil), all...)
	raw, err := crypto.DecodeB64U(damaged[2].Blob)
	if err != nil {
		t.Fatal(err)
	}
	raw[len(raw)-1] ^= 1 // flip a bit in the tag: authentication fails
	damaged[2].Blob = crypto.B64U(raw)
	src := &fakeSource{envs: damaged}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	st, err := l.Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if l.Skipped() != 1 || st.LastSeq != 5 || len(st.Cards) != 3 {
		t.Fatalf("skipped %d lastSeq %d cards %d", l.Skipped(), st.LastSeq, len(st.Cards))
	}
	src.calls = nil
	if _, err := l.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(src.calls) != "[4]" || l.Skipped() != 1 {
		t.Fatalf("refetched the damaged event: calls %v skipped %d", src.calls, l.Skipped())
	}
	if !strings.Contains(buf.String(), `"seq":3`) {
		t.Fatalf("no warning with the seq: %s", buf.String())
	}
	noContent(t, &buf)
}

func TestLoaderBadPayloadIsSkipped(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(2))
	bad := mustSeal(t, k, crypto.PurposeEvent, []byte(`{"v":2}`))
	all = append(all, events.Envelope{Seq: 3, ID: "evt0000000000000000003", Actor: events.ActorLinkOwner, TS: 1, Blob: bad})
	var buf bytes.Buffer
	l := newTestLoader(&fakeSource{envs: all}, k, &buf)
	st, err := l.Refresh(context.Background())
	if err != nil || l.Skipped() != 1 || st.LastSeq != 3 {
		t.Fatalf("err %v skipped %d lastSeq %d", err, l.Skipped(), st.LastSeq)
	}
}

func TestLoaderSourceError(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(1500))
	src := &fakeSource{envs: all, failAfter: 2}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	if _, err := l.Refresh(context.Background()); err == nil || err.Error() != "connection reset" {
		t.Fatalf("got %v, want the source error", err)
	}
	st, err := l.Refresh(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(src.calls) != "[0 1000 999]" || st.LastSeq != 1500 {
		t.Fatalf("calls %v lastSeq %d", src.calls, st.LastSeq)
	}
	if canon(t, st) != canon(t, replay(t, all, k)) {
		t.Fatal("resumed state differs from a full replay")
	}
}

func TestLoaderSnapshotSourceError(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{snapErr: errors.New("snapshot down")}
	var buf bytes.Buffer
	if _, err := newTestLoader(src, k, &buf).Refresh(context.Background()); err == nil || err.Error() != "snapshot down" {
		t.Fatalf("got %v", err)
	}
	if NewLoader(src, k, loaderRoom, events.Limits{}, nil) == nil {
		t.Fatal("nil logger")
	}
}

// TestLoaderConcurrentAppend: an event stored while the server answers is counted in lastSeq and not
// in the page yet. That is not missing history: the event is asked for once more.
func TestLoaderConcurrentAppend(t *testing.T) {
	k := testKey(t)
	all := seal(t, k, 1, payloads(8))
	src := &fakeSource{envs: all[:5], snapSeq: 5, snapBlob: snapshotOf(t, k, all[:5], k)}
	var buf bytes.Buffer
	l := newTestLoader(src, k, &buf)
	for n := 6; n <= 8; n++ { // a fresh Loader at the end of its snapshot, then a loaded one
		src.late = &all[n-1]
		st, err := l.Refresh(context.Background())
		if err != nil {
			t.Fatalf("event %d: %v", n, err)
		}
		if canon(t, st) != canon(t, replay(t, all[:n], k)) {
			t.Fatalf("event %d: the board differs from the full replay", n)
		}
	}
	if len(src.befores) != 1 || strings.Contains(buf.String(), "loading it again") {
		t.Fatalf("the board was loaded again: %d snapshot requests", len(src.befores))
	}
}

func TestLoaderWipe(t *testing.T) {
	k := testKey(t)
	src := &fakeSource{envs: seal(t, k, 1, payloads(3))}
	l := newTestLoader(src, k, &bytes.Buffer{})
	if _, err := l.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	if applied, known := l.Applied(3); !applied || !known {
		t.Fatal("the loaded board does not know its last event")
	}
	calls := len(src.calls)
	for range 2 { // a second Wipe changes nothing
		l.Wipe()
		if l.key != (crypto.Key{}) || l.state != nil {
			t.Fatal("the key or the board is still there")
		}
		if st, err := l.Refresh(t.Context()); err == nil || st != nil {
			t.Fatalf("Refresh = %v, %v; want an error", st, err)
		}
		if ok, err := l.SnapshotIfDue(t.Context(), &fakeSink{}); err == nil || ok {
			t.Fatalf("SnapshotIfDue = %v, %v; want an error", ok, err)
		}
		if _, known := l.Applied(3); known {
			t.Fatal("Applied still knows an event")
		}
	}
	if len(src.calls) != calls {
		t.Error("a wiped Loader still reads the room")
	}
	fresh := newTestLoader(src, k, &bytes.Buffer{})
	fresh.Wipe() // before the first load
	if _, err := fresh.Refresh(t.Context()); err == nil {
		t.Error("Refresh works after a Wipe before the first load")
	}
}
