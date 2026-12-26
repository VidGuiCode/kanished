package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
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
		st.takeOutLocked(oldest.id)
		out = append(out, oldest)
	}
	return out
}

// takeOutLocked takes a room out of the cache and notes that its file is being closed. The caller
// holds st.mu and calls doneClosing when it is done with the file.
func (st *Store) takeOutLocked(roomID string) {
	delete(st.rooms, roomID)
	st.closing[roomID] = make(chan struct{})
}

// doneClosing ends what takeOutLocked began: the room can be opened again.
func (st *Store) doneClosing(roomID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	close(st.closing[roomID])
	delete(st.closing, roomID)
}

// lockRoom locks st.mu at a moment when the room's file is not being closed. A room opened before
// that would have two connections, and what closing writes would make a transaction of the new one
// fail with SQLITE_BUSY at once: the busy timeout does not help a transaction that has read
// already. The wait is outside st.mu, so other rooms go on, and ends with ctx or the store. A deleted
// room → ErrRoomNotFound at once. After an error st.mu is not locked.
func (st *Store) lockRoom(ctx context.Context, roomID string) error {
	for {
		st.mu.Lock()
		if st.closed {
			st.mu.Unlock()
			return ErrClosed
		}
		if _, ok := st.deleted[roomID]; ok {
			st.mu.Unlock()
			return ErrRoomNotFound
		}
		closing, ok := st.closing[roomID]
		if !ok {
			return nil
		}
		st.mu.Unlock()
		select {
		case <-closing:
		case <-st.stop:
			return ErrClosed
		case <-ctx.Done():
			return fmt.Errorf("wait for the room file: %w", ctx.Err())
		}
	}
}

// closeRooms closes rooms that were taken out of the cache.
func (st *Store) closeRooms(rooms []idleRoom) {
	for _, e := range rooms {
		st.closeRoom(e)
	}
}

// closeRoom first writes the activity that is only in memory, so the room does not expire early
// (P2-FIX-07). When that fails, on a full disk for example, the store remembers it.
func (st *Store) closeRoom(e idleRoom) {
	defer st.doneClosing(e.id)
	e.r.mu.Lock()
	defer e.r.mu.Unlock()
	flushCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := e.r.flushActivity(flushCtx); err != nil {
		st.log.Warn("flush activity", "room", e.id, "err", err)
		st.mu.Lock()
		st.unsaved[e.id] = e.r.memAct.Load()
		st.mu.Unlock()
	}
	if err := e.r.db.Close(); err != nil {
		st.log.Warn("close idle room", "room", e.id, "err", err)
	}
	st.measureRoom(e.id, 0) // the WAL is gone
}

// saveActivity writes the activity that closeRoom could not write. After an answer that the disk is still full
// the other rooms wait for the next call. A failure is not logged: closeRoom did that.
func (st *Store) saveActivity() {
	st.mu.Lock()
	ids := slices.Collect(maps.Keys(st.unsaved))
	st.mu.Unlock()
	for _, id := range ids {
		st.mu.Lock()
		at, unsaved := st.unsaved[id]
		_, busy := st.closing[id]
		if !unsaved || busy { // opened or deleted meanwhile, or about to be
			st.mu.Unlock()
			continue
		}
		st.takeOutLocked(id)
		st.mu.Unlock()
		err := mapDiskFull(writeActivity(st.roomPath(id), at))
		st.measureRoom(id, 0)
		if err == nil {
			st.mu.Lock()
			delete(st.unsaved, id)
			st.mu.Unlock()
		}
		st.doneClosing(id)
		if errors.Is(err, ErrStorageFull) {
			return
		}
	}
}

// writeActivity writes the last activity of a room that is not open.
func writeActivity(path string, at int64) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := openRoomFile(ctx, dsn(path, false))
	if err != nil {
		return err
	}
	r := &roomDB{db: db}
	r.noteActivity(at)
	return errors.Join(r.flushActivity(ctx), db.Close())
}

// finishDelete ends what DeleteRoom began, when no operation uses the room any more or evenInUse is set:
// it closes the database, because an open file cannot be removed on Windows, and removes the files. Only
// then the id leaves st.deleted, so nobody opens the room before; when a file stays, the room stays
// deleted, finishDeletes tries again, and the answer is false. A call beside another one waits for it.
func (st *Store) finishDelete(roomID string, evenInUse bool) bool {
	var r *roomDB
	for {
		st.mu.Lock()
		var ok bool
		r, ok = st.deleted[roomID]
		if !ok || r != nil && r.refs > 0 && !evenInUse {
			st.mu.Unlock()
			return true
		}
		closing, busy := st.closing[roomID]
		if !busy {
			break
		}
		st.mu.Unlock()
		<-closing
	}
	st.takeOutLocked(roomID)
	st.mu.Unlock()
	defer st.doneClosing(roomID)
	if r != nil {
		r.mu.Lock()
		_ = r.db.Close() // the files go now, whatever could not be written to them
		r.mu.Unlock()
	}
	gone := st.removeFiles(roomID, st.roomPath(roomID))
	st.measureRoom(roomID, 0)
	syncDir(filepath.Join(st.dataDir, "rooms"))
	st.mu.Lock()
	defer st.mu.Unlock()
	if gone {
		delete(st.deleted, roomID)
	} else {
		st.deleted[roomID] = nil
	}
	return gone
}

// finishDeletes runs finishDelete for every deleted room that still has files.
func (st *Store) finishDeletes(evenInUse bool) {
	st.mu.Lock()
	ids := slices.Collect(maps.Keys(st.deleted))
	st.mu.Unlock()
	for _, id := range ids {
		st.finishDelete(id, evenInUse)
	}
}
