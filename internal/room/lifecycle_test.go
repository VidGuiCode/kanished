package room

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// burnedIDs is a BurnNotifier that notes what it is told.
type burnedIDs []string

func (b *burnedIDs) Burned(roomID string) { *b = append(*b, roomID) }

// rig is a store with a Sweeper, a Lifecycle and a clock that the test moves.
type rig struct {
	dir     string
	st      *store.Store
	lc      *Lifecycle
	sweeper *Sweeper
	log     *lockedLog
	burned  burnedIDs
	reasons []BurnReason // as OnBurned tells them
	trusted func() bool

	mu  sync.Mutex
	now time.Time
}

type lockedLog struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func (r *rig) clock() time.Time {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.now
}

func (r *rig) pass(d time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.now = r.now.Add(d)
}

// testTTL is how long an unused room of a rig lives.
const testTTL = 24 * time.Hour

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{dir: t.TempDir(), log: &lockedLog{}, trusted: func() bool { return true }, now: time.UnixMilli(1_800_000_000_000)}
	r.openStore(t)
	return r
}

// openStore opens the store of the rig's folder and makes what uses it.
func (r *rig) openStore(t *testing.T) {
	t.Helper()
	log := slog.New(slog.NewJSONHandler(r.log, nil)) // info and above
	st, err := store.Open(r.dir, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	r.st = st
	r.lc = NewLifecycle(st, &r.burned, testTTL, log, r.clock)
	r.lc.OnBurned(func(reason BurnReason) { r.reasons = append(r.reasons, reason) })
	r.sweeper = NewSweeper(r.lc, st, time.Hour, func() bool { return r.trusted() }, log, r.clock)
}

// room creates a room with n events at the rig's time.
func (r *rig) room(t *testing.T, n int) string {
	t.Helper()
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	hashes := map[store.Role]string{}
	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		secret, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		hashes[role] = crypto.HashSecret(secret)
	}
	now := r.clock().UnixMilli()
	if err := r.st.CreateRoom(t.Context(), id, hashes, 1, now); err != nil {
		t.Fatal(err)
	}
	cred, err := r.st.Authenticate(t.Context(), id, hashes[store.RoleEdit])
	if err != nil {
		t.Fatal(err)
	}
	for range n {
		eventID, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := r.st.AppendEvent(t.Context(), id, eventID, cred, "blob", now); err != nil {
			t.Fatal(err)
		}
	}
	return id
}

// files returns the names of the files that belong to the room.
func (r *rig) files(t *testing.T, id string) []string {
	t.Helper()
	names, err := filepath.Glob(filepath.Join(r.dir, "rooms", id+"*"))
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func TestLifecycleBurn(t *testing.T) {
	r := newRig(t)
	id, other := r.room(t, 3), r.room(t, 3)
	if len(r.files(t, id)) == 0 {
		t.Fatal("the room has no files: the test proves nothing")
	}
	if err := r.lc.Burn(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	if left := r.files(t, id); len(left) != 0 {
		t.Errorf("files left: %v", left)
	}
	if err := r.lc.Touch(t.Context(), id); !errors.Is(err, store.ErrRoomNotFound) {
		t.Errorf("Touch after the burn = %v, want ErrRoomNotFound", err)
	}
	if err := r.lc.Burn(t.Context(), id); !errors.Is(err, store.ErrRoomNotFound) {
		t.Errorf("second Burn = %v, want ErrRoomNotFound", err)
	}
	if !slices.Equal(r.burned, []string{id}) {
		t.Errorf("notified %v, want once %s", r.burned, id)
	}
	if !slices.Equal(r.reasons, []BurnReason{ReasonBurn}) {
		t.Errorf("counted %v, want one burn", r.reasons)
	}
	if _, err := r.lc.Meta(t.Context(), other); err != nil {
		t.Errorf("the other room: %v", err)
	}
}

// TestLifecycleBurnAt: a room with a newer event stays, and its streams go on.
func TestLifecycleBurnAt(t *testing.T) {
	r := newRig(t)
	id := r.room(t, 3)
	if err := r.lc.BurnAt(t.Context(), id, 2); !errors.Is(err, store.ErrConflict) {
		t.Errorf("BurnAt an older event = %v, want ErrConflict", err)
	}
	if m, err := r.lc.Meta(t.Context(), id); err != nil || m.LastSeq != 3 || len(r.burned) != 0 {
		t.Errorf("the room that stays: %+v, %v, notified %v", m, err, r.burned)
	}
	if err := r.lc.BurnAt(t.Context(), id, 3); err != nil {
		t.Errorf("BurnAt = %v", err)
	}
	if left := r.files(t, id); len(left) != 0 || !slices.Equal(r.burned, []string{id}) {
		t.Errorf("files left: %v, notified %v", left, r.burned)
	}
	if !slices.Equal(r.reasons, []BurnReason{ReasonBurn}) {
		t.Errorf("counted %v, want one burn", r.reasons)
	}
}

// TestLifecycleBurnFilesRemain: a room is burned for everybody, and its streams are told, also when a file
// cannot be removed yet. The caller hears of it.
func TestLifecycleBurnFilesRemain(t *testing.T) {
	r := newRig(t)
	id, expired := r.room(t, 3), r.room(t, 3)
	for _, room := range []string{id, expired} {
		if err := os.MkdirAll(filepath.Join(r.dir, "rooms", room+".db-journal", "x"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.lc.Burn(t.Context(), id); !errors.Is(err, store.ErrFilesRemain) {
		t.Errorf("Burn = %v, want ErrFilesRemain", err)
	}
	if err := r.lc.Burn(t.Context(), id); !errors.Is(err, store.ErrRoomNotFound) {
		t.Errorf("second Burn = %v, want ErrRoomNotFound", err)
	}
	burned, err := r.lc.BurnIf(t.Context(), expired, func(store.RoomMeta) bool { return true })
	if !burned || err != nil {
		t.Errorf("BurnIf = %v, %v", burned, err)
	}
	if !slices.Equal(r.burned, []string{id, expired}) {
		t.Errorf("notified %v, want each once", r.burned)
	}
	if !slices.Equal(r.reasons, []BurnReason{ReasonBurn, ReasonExpired}) {
		t.Errorf("counted %v, want a burn and an expired room", r.reasons)
	}
}

func TestLifecycleTouch(t *testing.T) {
	r := newRig(t)
	id := r.room(t, 3)
	r.pass(10 * 24 * time.Hour)
	if err := r.lc.Touch(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	m, err := r.lc.Meta(t.Context(), id)
	if err != nil || r.lc.ExpiresAt(m) != 1_800_000_000_000+40*86_400_000 {
		t.Errorf("expires at %d, %v; want 40 days after the creation", r.lc.ExpiresAt(m), err)
	}
}

// sweep runs SweepOnce and compares the rooms that were burned.
func (r *rig) sweep(t *testing.T, checked int, burned ...string) {
	t.Helper()
	r.burned = nil
	n, b, err := r.sweeper.SweepOnce(t.Context())
	if err != nil || n != checked || b != len(burned) {
		t.Errorf("SweepOnce = %d, %d, %v; want %d and %d", n, b, err, checked, len(burned))
	}
	slices.Sort(r.burned)
	slices.Sort(burned)
	if !slices.Equal(r.burned, burned) {
		t.Errorf("burned %v, want %v", r.burned, burned)
	}
}

func TestSweepOnce(t *testing.T) {
	r := newRig(t)
	usedOld, unusedOld := r.room(t, 3), r.room(t, 2)
	touched := r.room(t, 3)
	r.pass(29 * 24 * time.Hour)
	usedNew := r.room(t, 3)
	if err := r.lc.Touch(t.Context(), touched); err != nil {
		t.Fatal(err)
	}
	r.pass(24*time.Hour - time.Millisecond)
	unusedNew := r.room(t, 2)
	r.sweep(t, 5, unusedOld) // the used one has one more millisecond
	r.pass(time.Millisecond)
	r.sweep(t, 4, usedOld)
	r.sweep(t, 3)
	for _, id := range []string{usedOld, unusedOld} {
		if left := r.files(t, id); len(left) != 0 {
			t.Errorf("files left: %v", left)
		}
	}
	for _, id := range []string{touched, usedNew, unusedNew} {
		if _, err := r.lc.Meta(t.Context(), id); err != nil {
			t.Errorf("a room whose time is not over: %v", err)
		}
	}
}

// TestSweepLeavesWhatItDoesNotKnow: a file that is no readable room stays, however old it is.
func TestSweepLeavesWhatItDoesNotKnow(t *testing.T) {
	r := newRig(t)
	path := filepath.Join(r.dir, "rooms", strings.Repeat("A", 22)+".db")
	if err := os.WriteFile(path, []byte("not a database"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.pass(1000 * 24 * time.Hour)
	r.sweep(t, 0)
	if b, err := os.ReadFile(path); err != nil || string(b) != "not a database" {
		t.Errorf("the file: %q, %v", b, err)
	}
}

// hooked runs a function after the list was made.
type hooked struct {
	roomLister
	afterList func()
}

func (h hooked) ListRooms(ctx context.Context) ([]store.RoomMeta, error) {
	rooms, err := h.roomLister.ListRooms(ctx)
	h.afterList()
	return rooms, err
}

// TestSweepLooksAgain: a room that was used after the list was made stays, and one that is gone is no error.
func TestSweepLooksAgain(t *testing.T) {
	r := newRig(t)
	used, gone, expired := r.room(t, 3), r.room(t, 3), r.room(t, 3)
	r.pass(31 * 24 * time.Hour)
	owner := NewLifecycle(r.st, new(burnedIDs), testTTL, slog.New(slog.DiscardHandler), r.clock)
	r.sweeper.st = hooked{r.st, func() {
		if err := errors.Join(r.lc.Touch(t.Context(), used), owner.Burn(t.Context(), gone)); err != nil {
			t.Error(err)
		}
	}}
	r.sweep(t, 3, expired)
	if _, err := r.lc.Meta(t.Context(), used); err != nil {
		t.Errorf("the room that was used: %v", err)
	}
	if !strings.Contains(r.log.String(), `"expired":1,"failed":0`) {
		t.Errorf("log: %s", r.log)
	}
}

func TestSweepGoesOnAfterAFailure(t *testing.T) {
	r := newRig(t)
	ids := []string{r.room(t, 3), r.room(t, 3), r.room(t, 3)}
	slices.Sort(ids) // the order of the list
	r.pass(31 * 24 * time.Hour)
	// The store gets a new start, so that no room is open, and the first file breaks after the list was made.
	if err := r.st.Close(); err != nil {
		t.Fatal(err)
	}
	r.openStore(t)
	r.sweeper.st = hooked{r.st, func() {
		if err := os.WriteFile(filepath.Join(r.dir, "rooms", ids[0]+".db"), []byte("not a database"), 0o600); err != nil {
			t.Error(err)
		}
	}}
	r.sweep(t, 3, ids[1], ids[2])
	if left := r.files(t, ids[0]); len(left) != 1 {
		t.Errorf("files of the broken room: %v, want one", left)
	}
	var line struct {
		Level, Msg               string
		Checked, Expired, Failed int
	}
	if err := json.Unmarshal([]byte(r.log.String()), &line); err != nil { // one line
		t.Fatalf("%v: %s", err, r.log)
	}
	if line.Level != "INFO" || line.Msg != "sweep" || line.Checked != 3 || line.Expired != 2 || line.Failed != 1 {
		t.Errorf("log: %s", r.log)
	}
}

// TestSweepLogNoRoomID: the log has numbers only, and nothing when there was nothing to do.
func TestSweepLogNoRoomID(t *testing.T) {
	r := newRig(t)
	r.sweep(t, 0)
	id := r.room(t, 3)
	r.sweep(t, 1)
	if got := r.log.String(); got != "" {
		t.Errorf("log of a sweep without a burn: %s", got)
	}
	r.pass(31 * 24 * time.Hour)
	r.sweep(t, 1, id)
	if got := r.log.String(); !strings.Contains(got, `"expired":1`) || strings.Contains(got, id) {
		t.Errorf("log: %s", got)
	}
}

// TestSweepClockInDoubt: while the clock is in doubt nothing is burned, also when the doubt begins in the
// middle of a sweep.
func TestSweepClockInDoubt(t *testing.T) {
	r := newRig(t)
	id := r.room(t, 3)
	r.pass(400 * 24 * time.Hour)
	r.trusted = func() bool { return false }
	r.sweep(t, 0)
	asked := 0
	r.trusted = func() bool { asked++; return asked < 3 } // when the sweep begins and for the list, not after it
	r.sweep(t, 1)
	if asked != 3 {
		t.Errorf("asked %d times, want 3", asked)
	}
	r.trusted = func() bool { return true }
	r.sweep(t, 1, id)
}

// TestSweepReadsTheClockFirst: a clock that is set ahead after the sweeper looked at the time of a room and
// before the next look for a step burns nothing.
func TestSweepReadsTheClockFirst(t *testing.T) {
	r := newRig(t)
	r.room(t, 3)
	asked := 0
	r.trusted = func() bool {
		if asked++; asked > 1 { // the step comes right after the look
			r.pass(400 * 24 * time.Hour)
		}
		return true
	}
	r.sweep(t, 1)
}

func TestSweepErrors(t *testing.T) {
	r := newRig(t)
	id := r.room(t, 3)
	r.room(t, 3) // so that something is left to do when the first one is stopped
	r.pass(31 * 24 * time.Hour)
	ctx, cancel := context.WithCancel(t.Context())
	r.sweeper.st = hooked{r.st, cancel}
	if _, burned, err := r.sweeper.SweepOnce(ctx); burned != 0 || !errors.Is(err, context.Canceled) {
		t.Errorf("a sweep that is stopped: %d burned, %v", burned, err)
	}
	if _, err := r.lc.Meta(t.Context(), id); err != nil {
		t.Errorf("the room: %v", err)
	}
	// Stopped while it burns: that is no failure to tell of.
	ctx, cancel = context.WithCancel(t.Context())
	r.sweeper.st = r.st
	asked := 0
	r.trusted = func() bool {
		if asked++; asked == 2 {
			cancel()
		}
		return true
	}
	r.sweeper.Run(ctx)
	if asked != 2 {
		t.Errorf("asked %d times, want 2", asked)
	}
	if got := r.log.String(); got != "" {
		t.Errorf("log of sweeps that were stopped: %s", got)
	}

	if err := r.st.Close(); err != nil {
		t.Fatal(err)
	}
	r.trusted = func() bool { return true }
	if _, _, err := r.sweeper.SweepOnce(t.Context()); !errors.Is(err, store.ErrClosed) {
		t.Errorf("after the store was closed: %v, want ErrClosed", err)
	}
	ctx, cancel = context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.sweeper.Run(ctx)
	}()
	for deadline := time.Now().Add(10 * time.Second); !strings.Contains(r.log.String(), `"level":"WARN","msg":"look for expired rooms"`); {
		if time.Now().After(deadline) {
			t.Fatalf("Run does not say that it failed: %s", r.log)
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
}

// TestSweeperRunStops: Run sweeps at once and again after the interval, and ends with its context.
func TestSweeperRunStops(t *testing.T) {
	r := newRig(t)
	r.sweeper.interval = time.Millisecond
	lists := make(chan struct{})
	r.sweeper.st = hooked{r.st, func() { lists <- struct{}{} }}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.sweeper.Run(ctx)
	}()
	for range 3 {
		<-lists
	}
	cancel()
	for {
		select {
		case <-lists: // one that had begun
		case <-done:
			return
		case <-time.After(10 * time.Second):
			t.Fatal("Run does not end")
		}
	}
}
