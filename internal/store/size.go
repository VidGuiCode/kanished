package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"modernc.org/sqlite"
)

// ErrStorageFull is returned when the disk (or SQLite) has no space left for a write. The room
// stays readable: the failed transaction is rolled back (FR-LIMIT-01).
var ErrStorageFull = errors.New("storage full")

const (
	// sqliteFull is the primary result code SQLITE_FULL.
	sqliteFull = 13
	// sqliteShmSize is the extended code SQLITE_IOERR_SHMSIZE: the -shm file could not grow, which
	// is how a full disk shows when a closed room is opened.
	sqliteShmSize = 4874
)

// diskFullCode reports whether a SQLite result code means that the disk is full.
func diskFullCode(code int) bool {
	return code&0xff == sqliteFull || code == sqliteShmSize
}

// roomFileRe matches a room database file name: a 22-character room id plus ".db".
var roomFileRe = regexp.MustCompile(`^[A-Za-z0-9_-]{22}\.db$`)

// mapDiskFull turns a disk-full error into ErrStorageFull: a SQLite error with the result code
// SQLITE_FULL (also as the primary part of an extended code) or SQLITE_IOERR_SHMSIZE, the message "database or disk is
// full", and ENOSPC from a file operation. Every other error is returned unchanged.
func mapDiskFull(err error) error {
	if err == nil {
		return nil
	}
	var se *sqlite.Error
	if errors.As(err, &se) && diskFullCode(se.Code()) {
		return fmt.Errorf("%w: %w", ErrStorageFull, err)
	}
	if errors.Is(err, syscall.ENOSPC) || strings.Contains(err.Error(), "database or disk is full") {
		return fmt.Errorf("%w: %w", ErrStorageFull, err)
	}
	return err
}

// SetLimits sets the maximum room usage for new events in bytes. A nonpositive
// value leaves the store uncapped. The server supplies its configured limit at startup.
func (st *Store) SetLimits(maxRoomSize int64) {
	st.maxRoomSize.Store(maxRoomSize)
}

// sizeReader can be the room database or the append transaction, which holds
// the room's only connection until it commits or rolls back.
type sizeReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// usedPages measures the live pages in bytes. In a transaction it counts what that has written.
func usedPages(ctx context.Context, db sizeReader) (int64, error) {
	var size int64
	const q = `SELECT (page_count - freelist_count) * page_size
		FROM pragma_page_count, pragma_freelist_count, pragma_page_size`
	if err := db.QueryRowContext(ctx, q).Scan(&size); err != nil {
		return 0, fmt.Errorf("read used room pages: %w", err)
	}
	return size, nil
}

// loadSize measures live pages (including those visible only in WAL mode) and
// the WAL file itself. Unlike TotalSize this excludes free pages and the shared
// memory index. The caller holds r.mu or has not yet published the room.
func (st *Store) loadSize(ctx context.Context, r *roomDB, roomID string, db sizeReader) error {
	size, err := usedPages(ctx, db)
	if err != nil {
		return err
	}
	var wal int64
	info, err := os.Stat(st.roomPath(roomID) + "-wal")
	if err == nil {
		wal = info.Size()
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("stat room WAL: %w", err)
	}
	r.sizeBytes, r.walBytes = size+wal, wal
	return nil
}

// reclaimWAL makes room for n more bytes under the room size limit: when the room is over the limit
// only because of its WAL file, it moves the WAL into the room file and empties it. The WAL holds
// copies of pages that are counted already and grows to about 4 MB before SQLite does this itself,
// so without this step a small limit would refuse a nearly empty room. It runs before the
// transaction that writes, because SQLite cannot checkpoint inside one. A failure is logged only:
// the write then meets checkRoomSize with the old size. The caller holds r.mu.
func (st *Store) reclaimWAL(ctx context.Context, r *roomDB, roomID string, n int64) {
	maxBytes := st.maxRoomSize.Load()
	if maxBytes <= 0 {
		return
	}
	if r.sizeBytes == 0 {
		if err := st.loadSize(ctx, r, roomID, r.db); err != nil {
			return // checkRoomSize measures again and reports the error
		}
	}
	if n <= maxBytes-r.sizeBytes || n > maxBytes-(r.sizeBytes-r.walBytes) {
		return // fits already, or would not fit with an empty WAL either
	}
	st.emptyWAL(ctx, r, roomID)
}

// emptyWAL moves the WAL into the room file and gives its space back. A failure is logged only. The
// caller holds r.mu and has no transaction open.
func (st *Store) emptyWAL(ctx context.Context, r *roomDB, roomID string) {
	if _, err := r.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		st.log.Warn("empty the WAL of a room", "room", roomID, "err", err)
		return
	}
	st.refreshSize(ctx, r, roomID)
}

// largeWrite is the size of the page cache (dsn). A transaction with more than that goes to the WAL
// before its commit. It starts with an empty WAL, so that dropFailedWrite needs no space of its own.
const largeWrite = 128 << 10

// dropFailedWrite gives back the space that a write took in the WAL before it was rolled back: SQLite
// leaves the file at that size, and on a full disk no other room could be changed. The caller holds r.mu
// and has ended the transaction, whose context may be cancelled.
func (st *Store) dropFailedWrite(ctx context.Context, r *roomDB, roomID string) {
	info, err := os.Stat(st.roomPath(roomID) + "-wal")
	if err != nil || info.Size() <= r.walBytes {
		return
	}
	st.emptyWAL(context.WithoutCancel(ctx), r, roomID)
}

// checkRoomSize returns ErrRoomFull when n more bytes would exceed the room size limit. It runs
// inside the transaction tx that writes them, under r.mu.
func (st *Store) checkRoomSize(ctx context.Context, r *roomDB, roomID string, tx *sql.Tx, n int64) error {
	maxBytes := st.maxRoomSize.Load()
	if maxBytes <= 0 {
		return nil
	}
	if r.sizeBytes == 0 {
		if err := st.loadSize(ctx, r, roomID, tx); err != nil {
			return err
		}
	}
	// A subtraction, so the sum cannot overflow.
	if n > maxBytes-r.sizeBytes {
		return ErrRoomFull
	}
	return nil
}

// checkUsedPages returns ErrRoomFull when the room with everything that tx wrote is over the size limit.
// checkRoomSize knows only the content; many small events need clearly more than that.
func (st *Store) checkUsedPages(ctx context.Context, tx *sql.Tx) error {
	maxBytes := st.maxRoomSize.Load()
	if maxBytes <= 0 {
		return nil
	}
	used, err := usedPages(ctx, tx)
	if err != nil {
		return err
	}
	if used > maxBytes {
		return ErrRoomFull
	}
	return nil
}

// refreshSize runs after a committed write under r.mu. A failed measurement
// must not turn a successful write into an error. Invalidate the cache so the
// next metadata read or capped append must remeasure before proceeding.
func (st *Store) refreshSize(ctx context.Context, r *roomDB, roomID string) {
	if err := st.loadSize(ctx, r, roomID, r.db); err != nil {
		r.sizeBytes = 0
		st.log.Warn("refresh room size", "room", roomID, "err", err)
	}
}

// TotalSize returns the bytes used by Kanished's data: every *.db, *.db-wal and *.db-shm file in
// <dataDir>/rooms plus <dataDir>/instance.db* when present. It opens no database. A file removed
// while the folder is read (a burn) is skipped.
func (st *Store) TotalSize(ctx context.Context) (int64, error) {
	var total int64
	add := func(dir string, match func(name string) bool) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return fmt.Errorf("read %s: %w", filepath.Base(dir), err)
		}
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			if e.IsDir() || !match(e.Name()) {
				continue
			}
			info, err := e.Info()
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return fmt.Errorf("stat data file: %w", err)
			}
			total += info.Size()
		}
		return nil
	}
	isDBFile := func(name string) bool {
		return strings.HasSuffix(name, ".db") || strings.HasSuffix(name, ".db-wal") || strings.HasSuffix(name, ".db-shm")
	}
	if err := add(filepath.Join(st.dataDir, "rooms"), isDBFile); err != nil {
		return 0, err
	}
	isInstance := func(name string) bool {
		return name == "instance.db" || name == "instance.db-wal" || name == "instance.db-shm"
	}
	if err := add(st.dataDir, isInstance); err != nil {
		return 0, err
	}
	return total, nil
}

// CountRooms returns the number of room files (<roomId>.db) in <dataDir>/rooms. Other files
// (-wal, -shm, foreign names) are not counted.
func (st *Store) CountRooms(ctx context.Context) (int, error) {
	entries, err := os.ReadDir(filepath.Join(st.dataDir, "rooms"))
	if err != nil {
		return 0, fmt.Errorf("read rooms: %w", err)
	}
	n := 0
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if !e.IsDir() && roomFileRe.MatchString(e.Name()) {
			n++
		}
	}
	return n, nil
}
