package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// fileSizes knows the size of every room, so that the total is there without a look at the whole folder. Each
// change of a room is measured at once (measure), and TotalSize measures all of them again.
type fileSizes struct {
	mu    sync.Mutex
	rooms map[string]roomSize // by the path of the .db file
	total int64
	wals  int64 // the part of total that is in WAL files
}

// roomSize is what one room takes. pages is the size that the .db file has once the WAL is moved into it, 0 for a
// room that is not open: SQLite makes the file grow only then, long after the change.
type roomSize struct{ pages, wal, size int64 }

// measure looks at the files of the room at path again. The look and the note of it are one step, so an older
// size never replaces a newer one. pages < 0 keeps what is known of an open room.
func (f *fileSizes) measure(path string, pages int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	old := f.rooms[path]
	if pages < 0 {
		pages = old.pages
	}
	db, err := sizeOf(path)
	if err != nil {
		return err
	}
	wal, err := sizeOf(path + "-wal")
	if err != nil {
		return err
	}
	shm, err := sizeOf(path + "-shm")
	if err != nil {
		return err
	}
	if db == 0 {
		pages = 0 // deleted
	}
	size := max(db, pages) + wal + shm
	f.total += size - old.size
	f.wals += wal - old.wal
	if size == 0 {
		delete(f.rooms, path)
		return nil
	}
	if f.rooms == nil {
		f.rooms = map[string]roomSize{}
	}
	f.rooms[path] = roomSize{pages, wal, size}
	return nil
}

// paths returns the rooms that are known.
func (f *fileSizes) paths() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	paths := make([]string, 0, len(f.rooms))
	for p := range f.rooms {
		paths = append(paths, p)
	}
	return paths
}

// sum returns the size of all rooms.
func (f *fileSizes) sum() int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.total
}

// withWAL returns the size of all WAL files together and the rooms that have one.
func (f *fileSizes) withWAL() (wals int64, paths map[string]bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	paths = map[string]bool{}
	for p, r := range f.rooms {
		if r.wal > 0 {
			paths[p] = true
		}
	}
	return f.wals, paths
}

// sizeOf returns the size of the files together; a missing one and a folder have none.
func sizeOf(paths ...string) (int64, error) {
	var n int64
	for _, p := range paths {
		info, err := os.Lstat(p)
		switch {
		case err == nil && !info.IsDir():
			n += info.Size()
		case err != nil && !errors.Is(err, os.ErrNotExist):
			return 0, fmt.Errorf("stat data file: %w", err)
		}
	}
	return n, nil
}

// measureRoom counts what the room takes now (fileSizes.measure). After an error the old size stays until the next
// TotalSize, which reports it.
func (st *Store) measureRoom(roomID string, pages int64) {
	if err := st.files.measure(st.roomPath(roomID), pages); err != nil {
		st.log.Warn("measure the files of a room", "room", roomID, "err", err)
	}
}

// UsedSize is TotalSize without the look at every room: the rooms as they were after their last change, and
// instance.db as it is now. It is right only after a first TotalSize.
func (st *Store) UsedSize() (int64, error) {
	path := filepath.Join(st.dataDir, "instance.db")
	n, err := sizeOf(path, path+"-wal", path+"-shm")
	return st.files.sum() + n, err
}

// emptyWALsTime bounds the wait in EmptyWALs for one room.
const emptyWALsTime = 5 * time.Second

// EmptyWALs moves the WAL of open rooms into their files until the data has at most so many bytes, and does nothing
// when all of them together are not enough. A WAL grows to about 4 MB, however little the room holds, so rooms with
// little content can fill a small server. A failure is logged only.
func (st *Store) EmptyWALs(ctx context.Context, most int64) {
	used, err := st.UsedSize()
	wals, paths := st.files.withWAL()
	if err != nil || used-wals > most {
		return
	}
	st.mu.Lock()
	ids := slices.Collect(maps.Keys(st.rooms))
	st.mu.Unlock()
	for _, id := range ids {
		if used, err := st.UsedSize(); err != nil || used <= most || ctx.Err() != nil {
			return
		}
		if !paths[st.roomPath(id)] {
			continue
		}
		st.mu.Lock()
		r := st.rooms[id]
		if r != nil {
			r.refs++
		}
		st.mu.Unlock()
		if r != nil {
			st.emptyWALOf(ctx, r)
		}
	}
}

// emptyWALOf is emptyWAL for a room of which the caller has a reference, and lets go of it. The room does not count
// as used.
func (st *Store) emptyWALOf(ctx context.Context, r *roomDB) {
	defer st.letGo(r, false)
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), emptyWALsTime)
	defer cancel()
	r.mu.Lock()
	defer r.mu.Unlock()
	st.emptyWAL(ctx, r, r.id)
}

// besideDB returns the name of the .db file to which a file of SQLite belongs, "" for any other file.
func besideDB(name string) string {
	for _, suffix := range []string{"-wal", "-shm"} {
		name = strings.TrimSuffix(name, suffix)
	}
	if !strings.HasSuffix(name, ".db") {
		return ""
	}
	return name
}
