// Package room holds room lifecycle helpers; in Phase 2 the Hub that fans out live messages to
// a room's open streams (docs/PROTOCOL.md §7). It knows nothing about events or encryption: data
// arrives as ready JSON, so this package imports only the standard library.
package room

import (
	"encoding/json"
	"sync"
)

// Message is one Server-Sent Events message for a room (PROTOCOL.md §7).
type Message struct {
	Event string // "event" | "presence" | "room" (P3-01; Phase 4 adds "burned")
	Seq   int64  // the envelope seq when Event == "event"; 0 otherwise
	Data  []byte // one line of JSON, no newline
}

// DefaultBuffer is the per-subscriber channel size used by the server (PROTOCOL.md §7: more than
// 256 queued messages disconnect the client, which reconnects with after=lastSeq).
const DefaultBuffer = 256

// Hub fans live messages out to the open streams of each room. Publish never blocks: a subscriber
// whose buffer is full is dropped (its channel is closed) and reconnects with catch-up.
type Hub struct {
	mu     sync.Mutex
	subs   map[string]map[*Subscription]struct{}
	locks  map[string]*roomLock
	buffer int
	closed bool
}

// roomLock is the per-room mutex serialising append-and-publish (WithRoomLock).
type roomLock struct {
	mu   sync.Mutex
	refs int
}

// Subscription is one open stream of a room. Its channel is closed exactly once, by whoever
// removes it from the hub's map while holding h.mu (Unsubscribe, the slow-drop in Publish,
// CloseAll); a subscription that was never added (Subscribe after CloseAll) is closed at
// creation. Readers must treat a closed channel as "stream ended".
type Subscription struct {
	roomID string
	actor  string
	ch     chan Message
}

// NewHub returns a Hub with the given per-subscriber buffer size; buffer < 1 becomes 1.
func NewHub(buffer int) *Hub {
	if buffer < 1 {
		buffer = 1
	}
	return &Hub{
		subs:   map[string]map[*Subscription]struct{}{},
		locks:  map[string]*roomLock{},
		buffer: buffer,
	}
}

// Subscribe adds a subscription for roomID and returns it. After CloseAll the returned
// subscription's channel is already closed.
func (h *Hub) Subscribe(roomID, actor string) *Subscription {
	s := &Subscription{roomID: roomID, actor: actor, ch: make(chan Message, h.buffer)}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		// Never added to the map, so nobody else can close it: close it here, once.
		close(s.ch)
		return s
	}
	m, ok := h.subs[roomID]
	if !ok {
		m = map[*Subscription]struct{}{}
		h.subs[roomID] = m
	}
	m[s] = struct{}{}
	return s
}

// C returns the subscription's channel; it is closed when the hub drops the subscription.
func (s *Subscription) C() <-chan Message { return s.ch }

// Actor returns the credential id of the stream's owner.
func (s *Subscription) Actor() string { return s.actor }

// Unsubscribe removes the subscription and closes its channel. It is idempotent and safe after a
// drop or CloseAll.
func (h *Hub) Unsubscribe(s *Subscription) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(s)
}

// removeLocked removes s from its room's map and closes its channel while holding h.mu. It is a
// no-op when s is not in the map — this is what makes double-close impossible.
func (h *Hub) removeLocked(s *Subscription) {
	m, ok := h.subs[s.roomID]
	if !ok {
		return
	}
	if _, ok := m[s]; !ok {
		return
	}
	delete(m, s)
	if len(m) == 0 {
		delete(h.subs, s.roomID)
	}
	close(s.ch)
}

// Publish sends m to every subscription of roomID without blocking. A subscription whose buffer
// is full is dropped (removed and its channel closed): the client sees its stream end and
// reconnects with after=<its lastSeq>, so nothing is lost (PROTOCOL.md §7). Publishing to a room
// with no subscribers is a no-op.
func (h *Hub) Publish(roomID string, m Message) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	for s := range h.subs[roomID] {
		select {
		case s.ch <- m:
		default:
			h.removeLocked(s) // slow subscriber: drop
		}
	}
}

// RoomEvent is the data of a "room" stream message (PROTOCOL.md §7): the room's timer and
// web-connector state. WebConnectorSince 0 is sent as null (the room never had a web token).
type RoomEvent struct {
	ExpiresAt          int64
	InactivityDays     int
	WebConnectorActive bool
	WebConnectorSince  int64
}

// MarshalJSON writes the PROTOCOL.md §7 shape with webConnectorSince null when 0.
func (e RoomEvent) MarshalJSON() ([]byte, error) {
	var since *int64
	if e.WebConnectorSince != 0 {
		since = &e.WebConnectorSince
	}
	return json.Marshal(struct {
		ExpiresAt          int64  `json:"expiresAt"`
		InactivityDays     int    `json:"inactivityDays"`
		WebConnectorActive bool   `json:"webConnectorActive"`
		WebConnectorSince  *int64 `json:"webConnectorSince"`
	}{e.ExpiresAt, e.InactivityDays, e.WebConnectorActive, since})
}

// PublishRoom sends an "event: room" message with info to every stream of roomID (P3-01: after a
// web connector token is created or revoked).
func (h *Hub) PublishRoom(roomID string, info RoomEvent) {
	data, err := json.Marshal(info)
	if err != nil {
		return // a struct of numbers and a bool always marshals
	}
	h.Publish(roomID, Message{Event: "room", Data: data})
}

// WithRoomLock runs fn while holding the room's mutex, so concurrent callers for the same room
// are serialised (events are appended and published in seq order). Different rooms do not block
// each other. Publish only takes h.mu, never the room mutex, so it is safe to call from inside fn.
// fn's error is returned unchanged.
func (h *Hub) WithRoomLock(roomID string, fn func() error) error {
	h.mu.Lock()
	l, ok := h.locks[roomID]
	if !ok {
		l = &roomLock{}
		h.locks[roomID] = l
	}
	l.refs++
	h.mu.Unlock()

	l.mu.Lock()
	err := fn()
	l.mu.Unlock()

	h.mu.Lock()
	l.refs--
	if l.refs == 0 {
		delete(h.locks, roomID)
	}
	h.mu.Unlock()
	return err
}

// DisconnectActor removes and closes every subscription of roomID whose actor is actor ("link:view",
// "link:edit", "link:owner"; PROTOCOL.md §4.1) and returns how many it closed. A reset link uses it
// so the old link's open streams end at once: they reconnect, get 401 and the client shows the
// replaced page (P2-18). Subscriptions of other actors and other rooms keep receiving.
func (h *Hub) DisconnectActor(roomID, actor string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for s := range h.subs[roomID] {
		if s.actor != actor {
			continue
		}
		h.removeLocked(s)
		n++
	}
	return n
}

// Subscribers returns the number of open subscriptions of roomID.
func (h *Hub) Subscribers(roomID string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs[roomID])
}

// CloseAll closes and removes every subscription (server shutdown). Later Subscribe calls return
// a subscription whose channel is already closed.
func (h *Hub) CloseAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for roomID, m := range h.subs {
		for s := range m {
			close(s.ch)
		}
		delete(h.subs, roomID)
	}
}
