// Package room holds the inactivity timer of the rooms, the one way to delete a room (Lifecycle, Sweeper;
// docs/PROTOCOL.md §8) and the Hub that fans out live messages to a room's open streams (§7). It knows
// nothing about events or encryption: data arrives as ready JSON.
package room

import (
	"cmp"
	"encoding/json"
	"slices"
	"sync"
	"sync/atomic"
)

// Message is one Server-Sent Events message for a room (PROTOCOL.md §7).
type Message struct {
	Event string // "event" | "presence" | "room" | "burned" | Stored
	Seq   int64  // the envelope seq when Event == "event", the last one for Stored; 0 otherwise
	Data  []byte // one line of JSON, no newline

	queued *queuedData // set by Publish: the message's share of the hub's queue
}

// queuedData counts the subscriptions that still hold one published message. They share its data,
// so the hub counts the bytes once. Guarded by Hub.mu.
type queuedData struct {
	size int64
	refs int
}

// Stored is the Event of a message for the streams themselves, never sent to a client: new events up to
// Seq are in the log, and each stream reads them there. So a batch takes one place in a subscriber's
// buffer and no bytes, and nobody who reads at a normal speed is dropped for it.
const Stored = "stored"

// BurnedMessage is the last message of a stream whose room was deleted.
var BurnedMessage = Message{Event: "burned", Data: []byte("{}")}

// DefaultBuffer is the per-subscriber channel size used by the server (PROTOCOL.md §7: more than
// 256 queued messages disconnect the client, which reconnects with after=lastSeq).
const DefaultBuffer = 256

// maxQueuedBytes bounds the message data that all subscriptions together have not finished with
// (D-030). Above it the hub drops the subscriptions that are furthest behind.
const maxQueuedBytes = 8 << 20

// Hub fans live messages out to the open streams of each room. Publish never blocks: a subscriber
// whose buffer is full is dropped (its channel is closed) and reconnects with catch-up.
type Hub struct {
	mu     sync.Mutex
	subs   map[string]map[*Subscription]struct{}
	locks  map[string]*roomLock
	buffer int
	closed bool

	queued    int64 // data bytes held by subscriptions, every message counted once
	maxQueued int64
}

// roomLock is the per-room mutex serialising append-and-publish (WithRoomLock).
type roomLock struct {
	mu   sync.Mutex
	refs int
}

// Subscription is one open stream of a room. Its channel is closed exactly once, by whoever
// removes it from the hub's map while holding h.mu (Unsubscribe, the slow-drop in Publish, Burned,
// CloseAll); a subscription that was never added (Subscribe after CloseAll) is closed at
// creation. Readers must treat a closed channel as "stream ended".
//
// A reader calls Done for every message it received, once it no longer needs the data.
type Subscription struct {
	hub     *Hub
	roomID  string
	actor   string
	ch      chan Message
	backlog int64       // data bytes received by Publish and not Done yet; guarded by hub.mu
	ended   atomic.Bool // set before ch is closed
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

		maxQueued: maxQueuedBytes,
	}
}

// Subscribe adds a subscription for roomID and returns it. After CloseAll the returned
// subscription's channel is already closed.
func (h *Hub) Subscribe(roomID, actor string) *Subscription {
	s := &Subscription{hub: h, roomID: roomID, actor: actor, ch: make(chan Message, h.buffer)}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		// Never added to the map, so nobody else can close it: close it here, once.
		s.ended.Store(true)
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

// Ended reports whether the hub dropped the subscription. A stream that is still sending stored
// events checks it, because it does not read the channel yet: a revoked credential must not
// receive anything more (PROTOCOL.md §6.1).
func (s *Subscription) Ended() bool { return s.ended.Load() }

// Done tells the hub that the reader finished with a message it received from C.
func (s *Subscription) Done(m Message) {
	s.hub.mu.Lock()
	defer s.hub.mu.Unlock()
	s.hub.doneLocked(s, m)
}

// doneLocked takes m out of the backlog of s and, when s was the last holder, out of the hub's
// queue. The caller holds h.mu.
func (h *Hub) doneLocked(s *Subscription, m Message) {
	if m.queued == nil {
		return
	}
	s.backlog -= m.queued.size
	if m.queued.refs--; m.queued.refs == 0 {
		h.queued -= m.queued.size
	}
}

// Actor returns the credential id of the stream's owner.
func (s *Subscription) Actor() string { return s.actor }

// Unsubscribe removes the subscription and closes its channel. It is idempotent and safe after a
// drop or CloseAll.
func (h *Hub) Unsubscribe(s *Subscription) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(s)
}

// removeLocked removes s from its room's map, drops the messages it did not read and closes its
// channel while holding h.mu. It is a no-op when s is not in the map — this is what makes
// double-close impossible.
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
	h.endLocked(s)
}

// endLocked marks s as ended, empties its queue and closes its channel. The caller holds h.mu and
// has taken s out of the map.
func (h *Hub) endLocked(s *Subscription) {
	s.ended.Store(true)
	h.emptyLocked(s)
	close(s.ch)
}

// emptyLocked drops the messages that s did not read yet. The caller holds h.mu.
func (h *Hub) emptyLocked(s *Subscription) {
	for {
		select {
		case m := <-s.ch:
			h.doneLocked(s, m)
		default:
			return
		}
	}
}

// Publish sends m to every subscription of roomID without blocking. A subscription whose buffer
// is full is dropped (removed and its channel closed), and so are the furthest behind when all
// subscriptions together hold more than maxQueued bytes: the client sees its stream end and
// reconnects with after=<its lastSeq>, so nothing is lost (PROTOCOL.md §7). Publishing to a room
// with no subscribers is a no-op.
func (h *Hub) Publish(roomID string, m Message) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	m.queued = &queuedData{size: int64(len(m.Data))}
	for s := range h.subs[roomID] {
		select {
		case s.ch <- m:
			m.queued.refs++
			s.backlog += m.queued.size
		default:
			h.removeLocked(s) // slow subscriber: drop
		}
	}
	if m.queued.refs > 0 {
		h.queued += m.queued.size
	}
	if h.queued > h.maxQueued {
		h.dropFurthestBehindLocked()
	}
}

// dropFurthestBehindLocked drops the subscriptions with the most unfinished data, in any room,
// until the hub is under its bound again. The caller holds h.mu.
func (h *Hub) dropFurthestBehindLocked() {
	var behind []*Subscription
	for _, m := range h.subs {
		for s := range m {
			if s.backlog > 0 {
				behind = append(behind, s)
			}
		}
	}
	slices.SortFunc(behind, func(a, b *Subscription) int { return cmp.Compare(b.backlog, a.backlog) })
	for _, s := range behind {
		if h.queued <= h.maxQueued {
			return
		}
		h.removeLocked(s)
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
// web connector token is created or revoked, and after a link reset).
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
// fn's error is returned unchanged. The room is free again when fn panics, too: the panic ends one
// request, and the next one for this room must not wait for ever.
func (h *Hub) WithRoomLock(roomID string, fn func() error) error {
	h.mu.Lock()
	l, ok := h.locks[roomID]
	if !ok {
		l = &roomLock{}
		h.locks[roomID] = l
	}
	l.refs++
	h.mu.Unlock()

	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if l.refs--; l.refs == 0 {
			delete(h.locks, roomID)
		}
	}()
	l.mu.Lock()
	defer l.mu.Unlock()
	return fn()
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

// Burned ends every stream of roomID after the room was deleted: the last message of each is
// "event: burned" (PROTOCOL.md §7). What it did not read yet is dropped, so there is space for that one.
func (h *Hub) Burned(roomID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for s := range h.subs[roomID] {
		h.emptyLocked(s)
		s.ch <- BurnedMessage // only the hub sends, under h.mu
		s.ended.Store(true)
		close(s.ch)
	}
	delete(h.subs, roomID)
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
			h.endLocked(s)
		}
		delete(h.subs, roomID)
	}
}
