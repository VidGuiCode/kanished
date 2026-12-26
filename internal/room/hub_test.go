package room

import (
	"errors"
	"sync"
	"testing"
	"time"
)

// msg is a short test message.
func msg(seq int64) Message {
	return Message{Event: "event", Seq: seq, Data: []byte(`{"seq":` + itoa(seq) + `}`)}
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

// recv reads one message with a timeout; it fails the test when none arrives in time.
func recv(t *testing.T, s *Subscription) Message {
	t.Helper()
	select {
	case m, ok := <-s.C():
		if !ok {
			t.Fatal("subscription channel closed unexpectedly")
		}
		return m
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for a message")
		return Message{}
	}
}

// closedWithin fails the test unless the channel is closed within the timeout. Buffered messages
// are drained first: a closed channel delivers them with ok=true before ok=false.
func closedWithin(t *testing.T, s *Subscription, d time.Duration) {
	t.Helper()
	deadline := time.After(d)
	for {
		select {
		case _, ok := <-s.C():
			if !ok {
				return
			}
		case <-deadline:
			t.Fatal("channel not closed in time")
		}
	}
}

func TestHubPublishDelivers(t *testing.T) {
	h := NewHub(DefaultBuffer)
	a := h.Subscribe("A", "link:edit")
	b := h.Subscribe("A", "link:view")
	defer h.Unsubscribe(a)
	defer h.Unsubscribe(b)

	for i := int64(1); i <= 3; i++ {
		h.Publish("A", msg(i))
	}
	for i := int64(1); i <= 3; i++ {
		if m := recv(t, a); m.Seq != i {
			t.Errorf("a: seq = %d, want %d", m.Seq, i)
		}
		if m := recv(t, b); m.Seq != i {
			t.Errorf("b: seq = %d, want %d", m.Seq, i)
		}
	}
	if n := h.Subscribers("A"); n != 2 {
		t.Errorf("Subscribers(A) = %d, want 2", n)
	}
}

func TestHubRoomsIsolated(t *testing.T) {
	h := NewHub(DefaultBuffer)
	a := h.Subscribe("A", "link:edit")
	b := h.Subscribe("B", "link:edit")
	defer h.Unsubscribe(a)
	defer h.Unsubscribe(b)

	h.Publish("A", msg(1))
	if m := recv(t, a); m.Seq != 1 {
		t.Errorf("a: seq = %d, want 1", m.Seq)
	}
	select {
	case m := <-b.C():
		t.Errorf("b received a message of room A: %+v", m)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestHubSlowSubscriberDropped(t *testing.T) {
	h := NewHub(2)
	slow := h.Subscribe("A", "link:view") // never reads
	fast := h.Subscribe("A", "link:edit") // reads every message as it is published
	defer h.Unsubscribe(slow)
	defer h.Unsubscribe(fast)

	got := make(chan int64, 1)
	go func() {
		for m := range fast.C() {
			got <- m.Seq
		}
	}()
	for i := int64(1); i <= 3; i++ {
		h.Publish("A", msg(i))
		// Consume fast's message before the next publish, so its buffer never fills.
		select {
		case g := <-got:
			if g != i {
				t.Errorf("fast: got seq %d, want %d", g, i)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("fast subscriber missed seq %d", i)
		}
	}
	// slow's buffer (2) filled on the third publish: it was dropped.
	closedWithin(t, slow, 2*time.Second)
	if n := h.Subscribers("A"); n != 1 {
		t.Fatalf("Subscribers(A) = %d, want 1 (only the fast one)", n)
	}
}

func TestHubUnsubscribeIdempotent(t *testing.T) {
	h := NewHub(2)
	s := h.Subscribe("A", "link:view")
	h.Unsubscribe(s)
	h.Unsubscribe(s) // second call: no panic, no double close
	closedWithin(t, s, time.Second)

	// Unsubscribe after a drop (the slow-subscriber path) must not panic either.
	slow := h.Subscribe("A", "link:view")
	h.Publish("A", msg(1))
	h.Publish("A", msg(2))
	h.Publish("A", msg(3)) // buffer 2 is full → drop
	closedWithin(t, slow, 2*time.Second)
	h.Unsubscribe(slow)
	if n := h.Subscribers("A"); n != 0 {
		t.Errorf("Subscribers(A) = %d, want 0", n)
	}
}

func TestHubCloseAll(t *testing.T) {
	h := NewHub(DefaultBuffer)
	a := h.Subscribe("A", "link:view")
	b := h.Subscribe("B", "link:edit")
	h.CloseAll()
	closedWithin(t, a, time.Second)
	closedWithin(t, b, time.Second)
	if n := h.Subscribers("A"); n != 0 {
		t.Errorf("Subscribers(A) = %d, want 0", n)
	}
	// Subscribe after CloseAll returns an already-closed channel.
	late := h.Subscribe("C", "link:view")
	closedWithin(t, late, time.Second)
	// Publish after CloseAll is a no-op and must not panic.
	h.Publish("A", msg(1))
}

func TestHubEmptyRoomRemoved(t *testing.T) {
	h := NewHub(DefaultBuffer)
	s1 := h.Subscribe("A", "link:view")
	s2 := h.Subscribe("A", "link:edit")
	h.Unsubscribe(s1)
	if len(h.subs["A"]) != 1 {
		t.Fatalf("inner map len = %d, want 1", len(h.subs["A"]))
	}
	h.Unsubscribe(s2)
	if _, ok := h.subs["A"]; ok {
		t.Error("room A's map entry still present after the last Unsubscribe")
	}
	if n := h.Subscribers("A"); n != 0 {
		t.Errorf("Subscribers(A) = %d, want 0", n)
	}
}

func TestHubWithRoomLockSerialises(t *testing.T) {
	h := NewHub(DefaultBuffer)
	var mu sync.Mutex
	appended := []int{}
	const workers = 50
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(i int) {
			defer wg.Done()
			err := h.WithRoomLock("A", func() error {
				mu.Lock()
				appended = append(appended, i)
				mu.Unlock()
				return nil
			})
			if err != nil {
				t.Errorf("WithRoomLock: %v", err)
			}
		}(i)
	}
	wg.Wait()
	if len(appended) != workers {
		t.Errorf("appended %d entries, want %d (lost update)", len(appended), workers)
	}

	// fn's error is returned unchanged.
	want := errors.New("boom")
	if err := h.WithRoomLock("A", func() error { return want }); !errors.Is(err, want) {
		t.Errorf("WithRoomLock error = %v, want %v", err, want)
	}

	// The lock map is empty afterwards.
	h.mu.Lock()
	n := len(h.locks)
	h.mu.Unlock()
	if n != 0 {
		t.Errorf("locks map has %d entries after all calls, want 0", n)
	}

	// Different rooms do not block each other: hold A's lock, then run B's fn.
	inA := make(chan struct{})
	releaseA := make(chan struct{})
	doneA := make(chan struct{})
	go func() {
		defer close(doneA)
		_ = h.WithRoomLock("A", func() error {
			close(inA)
			<-releaseA
			return nil
		})
	}()
	<-inA // A's fn is running and holds the room lock
	doneB := make(chan struct{})
	go func() {
		defer close(doneB)
		_ = h.WithRoomLock("B", func() error { return nil })
	}()
	select {
	case <-doneB:
		// B ran while A holds its lock: rooms are independent.
	case <-time.After(2 * time.Second):
		t.Fatal("room B's WithRoomLock blocked while room A held its lock")
	}
	close(releaseA)
	<-doneA
}

func TestHubPublishInsideLock(t *testing.T) {
	h := NewHub(DefaultBuffer)
	s := h.Subscribe("A", "link:edit")
	defer h.Unsubscribe(s)

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.WithRoomLock("A", func() error {
			h.Publish("A", msg(1)) // must not deadlock: Publish takes only h.mu
			return nil
		})
	}()
	select {
	case <-done:
	case <-time.After(1 * time.Second):
		t.Fatal("Publish inside WithRoomLock deadlocked")
	}
	if m := recv(t, s); m.Seq != 1 {
		t.Errorf("seq = %d, want 1", m.Seq)
	}
}

func TestHubDisconnectActor(t *testing.T) {
	h := NewHub(4)
	e1 := h.Subscribe("A", "link:edit")
	e2 := h.Subscribe("A", "link:edit")
	v := h.Subscribe("A", "link:view")
	other := h.Subscribe("B", "link:edit")

	if n := h.DisconnectActor("A", "link:edit"); n != 2 {
		t.Errorf("DisconnectActor(A, link:edit) = %d, want 2", n)
	}
	// The two edit streams of A are closed, and only those.
	closedWithin(t, e1, time.Second)
	closedWithin(t, e2, time.Second)

	// The view stream and the other room keep receiving.
	h.Publish("A", msg(7))
	if m := recv(t, v); m.Seq != 7 {
		t.Errorf("view stream seq = %d, want 7", m.Seq)
	}
	h.Publish("B", msg(8))
	if m := recv(t, other); m.Seq != 8 {
		t.Errorf("other room seq = %d, want 8", m.Seq)
	}
	if got := h.Subscribers("A"); got != 1 {
		t.Errorf("subscribers of A = %d, want 1", got)
	}

	// Nothing left to disconnect.
	if n := h.DisconnectActor("A", "link:edit"); n != 0 {
		t.Errorf("second DisconnectActor(A, link:edit) = %d, want 0", n)
	}
	// A room without subscriptions is a no-op.
	if n := h.DisconnectActor("C", "link:edit"); n != 0 {
		t.Errorf("DisconnectActor(C, link:edit) = %d, want 0", n)
	}
}

func TestHubPublishRoom(t *testing.T) {
	h := NewHub(4)
	a := h.Subscribe("r1", "link:edit")
	other := h.Subscribe("r2", "link:edit")
	h.PublishRoom("r1", RoomEvent{ExpiresAt: 99, InactivityDays: 30, WebConnectorActive: true, WebConnectorSince: 7})
	select {
	case m := <-a.C():
		want := `{"expiresAt":99,"inactivityDays":30,"webConnectorActive":true,"webConnectorSince":7}`
		if m.Event != "room" || m.Seq != 0 || string(m.Data) != want {
			t.Errorf("message = %q %d %s, want room 0 %s", m.Event, m.Seq, m.Data, want)
		}
	case <-time.After(time.Second):
		t.Fatal("no room message")
	}
	h.PublishRoom("r1", RoomEvent{ExpiresAt: 1, InactivityDays: 7})
	m := <-a.C()
	if want := `{"expiresAt":1,"inactivityDays":7,"webConnectorActive":false,"webConnectorSince":null}`; string(m.Data) != want {
		t.Errorf("never had a web token: %s, want %s", m.Data, want)
	}
	select {
	case m := <-other.C():
		t.Errorf("other room got %v", m)
	default:
	}
}

// TestHubQueuedBytes fills the hub's queue: a message that several subscriptions hold counts once,
// Done frees it, and over the bound the subscription furthest behind is dropped, in any room.
func TestHubQueuedBytes(t *testing.T) {
	h := NewHub(DefaultBuffer)
	h.maxQueued = 100
	data := func(n int) Message { return Message{Event: "event", Data: make([]byte, n)} }
	queued := func() int64 {
		h.mu.Lock()
		defer h.mu.Unlock()
		return h.queued
	}
	a1, a2 := h.Subscribe("A", "link:view"), h.Subscribe("A", "link:edit")
	h.Publish("A", data(60))
	if got := queued(); got != 60 {
		t.Fatalf("queued = %d for one message with two readers, want 60", got)
	}
	a1.Done(recv(t, a1))
	if got := queued(); got != 60 {
		t.Errorf("queued = %d while one reader still has the message, want 60", got)
	}
	a2.Done(recv(t, a2))
	if got := queued(); got != 0 {
		t.Errorf("queued = %d after both finished, want 0", got)
	}

	b := h.Subscribe("B", "link:view")
	h.Publish("B", data(70)) // b is furthest behind
	h.Publish("A", data(40))
	if !b.Ended() {
		t.Error("the subscription furthest behind was kept")
	}
	closedWithin(t, b, time.Second)
	if a1.Ended() || a2.Ended() {
		t.Error("a subscription with less data was dropped")
	}
	if got := queued(); got != 40 {
		t.Errorf("queued = %d, want 40", got)
	}
	held := recv(t, a1)
	h.Unsubscribe(a1)
	h.Unsubscribe(a2)
	if got := queued(); got != 40 {
		t.Errorf("queued = %d while a reader still writes the message, want 40", got)
	}
	a1.Done(held)
	if got := queued(); got != 0 {
		t.Errorf("queued = %d at the end, want 0", got)
	}
}

// TestHubWithRoomLockPanic: a panic in fn reaches the caller, and the room can be locked again.
func TestHubWithRoomLockPanic(t *testing.T) {
	h := NewHub(4)
	func() {
		defer func() {
			if recover() == nil {
				t.Error("the panic did not reach the caller")
			}
		}()
		_ = h.WithRoomLock("A", func() error { panic("boom") })
	}()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.WithRoomLock("A", func() error { return nil })
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the room stays locked after a panic")
	}
	if len(h.locks) != 0 {
		t.Errorf("%d room locks are left", len(h.locks))
	}
}

// TestHubBurned: every stream of the room gets "burned" as its last message, also one that is far behind, and
// ends. Other rooms go on, and the room can have streams again (a new one gets 404 before that).
func TestHubBurned(t *testing.T) {
	h := NewHub(2)
	a, b := h.Subscribe("A", "link:edit"), h.Subscribe("A", "link:view")
	other := h.Subscribe("B", "link:edit")
	h.Publish("A", msg(1))
	h.Publish("A", msg(2))
	b.Done(recv(t, b))
	h.Burned("A")
	h.Burned("no such room")
	for name, s := range map[string]*Subscription{"with a full buffer": a, "with space": b} {
		if m := recv(t, s); m.Event != "burned" || string(m.Data) != "{}" {
			t.Errorf("%s: got %+v, want burned", name, m)
		}
		if _, ok := <-s.C(); ok || !s.Ended() {
			t.Errorf("%s: the stream goes on", name)
		}
		h.Unsubscribe(s) // as the handler does; nothing closes twice
	}
	if n := h.Subscribers("A"); n != 0 {
		t.Errorf("%d streams left", n)
	}
	if h.queued != 0 {
		t.Errorf("%d bytes of the burned room are still counted", h.queued)
	}
	h.Publish("B", msg(3))
	if m := recv(t, other); m.Seq != 3 {
		t.Errorf("the other room got %+v", m)
	}
	h.Unsubscribe(other)
}
