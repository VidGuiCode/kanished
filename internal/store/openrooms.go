package store

import (
	"context"
	"time"
)

// defaultMaxOpenRooms is how many room files stay open at once (D-030). An open room holds memory
// for its connection and page cache; a closed one opens again on its next use.
const defaultMaxOpenRooms = 50

// idleRoom is a room taken out of the cache that still has to be closed.
type idleRoom struct {
	id string
	r  *roomDB
}

// evictLocked takes the least recently used rooms without an operation in progress out of the
// cache until one more fits under maxOpen. A room in use is never taken, so the cache can be over
// the cap while more rooms than that are busy at the same moment. The caller holds st.mu and
// passes the result to closeRooms after it let the lock go.
func (st *Store) evictLocked() []idleRoom {
	var out []idleRoom
	for len(st.rooms) >= st.maxOpen {
		var oldest idleRoom
		for id, r := range st.rooms {
			if r.refs == 0 && (oldest.r == nil || r.lastUsed.Before(oldest.r.lastUsed)) {
				oldest = idleRoom{id, r}
			}
		}
		if oldest.r == nil {
			break
		}
		delete(st.rooms, oldest.id)
		out = append(out, oldest)
	}
	return out
}

// closeRooms closes rooms that were taken out of the cache. It first writes the activity that
// Touch kept only in memory, so the room does not expire early (P2-FIX-07).
func (st *Store) closeRooms(rooms []idleRoom) {
	for _, e := range rooms {
		e.r.mu.Lock()
		flushCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := e.r.flushActivity(flushCtx); err != nil {
			st.log.Warn("flush activity", "room", e.id, "err", err)
		}
		cancel()
		if err := e.r.db.Close(); err != nil {
			st.log.Warn("close idle room", "room", e.id, "err", err)
		}
		e.r.mu.Unlock()
	}
}
