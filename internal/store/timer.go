package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// ErrBadInactivity is returned by SetInactivity for a number of days that is not allowed.
var ErrBadInactivity = errors.New("inactivity days not allowed")

// inactivityDays are the limits an owner can choose (FR-TTL-02).
var inactivityDays = []int{7, 30, 90, 180}

// SetInactivity changes after how many days without activity the room is deleted: 7, 30, 90 or 180, else
// ErrBadInactivity. by is the caller's credential, the owner link. It is room activity at now: a shorter limit
// must not delete the room under the owner who just chose it.
func (st *Store) SetInactivity(ctx context.Context, roomID string, by Credential, days int, now int64) (err error) {
	defer func() { err = mapDiskFull(err) }()
	if !slices.Contains(inactivityDays, days) {
		return ErrBadInactivity
	}
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return err
	}
	defer st.release(r)
	r.mu.Lock()
	defer r.mu.Unlock()
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := st.checkCredential(ctx, tx, by, RoleOwner); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE room SET inactivity_days = ? WHERE id = 1`, days); err != nil {
		return fmt.Errorf("set inactivity days: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	r.noteActivity(now)
	st.refreshSize(ctx, r, roomID)
	return nil
}

// ListRooms returns what RoomTimer returns for every room. A file that is no readable room is left out and
// left alone; one warning has their number.
func (st *Store) ListRooms(ctx context.Context) ([]RoomMeta, error) {
	entries, err := os.ReadDir(filepath.Join(st.dataDir, "rooms"))
	if err != nil {
		return nil, fmt.Errorf("read rooms: %w", err)
	}
	var rooms []RoomMeta
	unreadable := 0
	for _, e := range entries {
		if e.IsDir() || !roomFileRe.MatchString(e.Name()) {
			continue
		}
		m, err := st.RoomTimer(ctx, strings.TrimSuffix(e.Name(), ".db"))
		switch {
		case err == nil:
			rooms = append(rooms, m)
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case errors.Is(err, ErrClosed):
			return nil, err
		case errors.Is(err, ErrRoomNotFound): // deleted meanwhile
		default:
			unreadable++
		}
	}
	if unreadable > 0 {
		st.log.Warn("room files that cannot be read are left alone", "files", unreadable)
	}
	return rooms, nil
}

// RoomTimer returns the part of the room's metadata that decides when it expires: ID, CreatedAt,
// LastActivityAt, InactivityDays and LastSeq. A room that is not open is read without opening it for
// requests: it takes no place among the open rooms, and its file is not migrated or changed in any way.
func (st *Store) RoomTimer(ctx context.Context, roomID string) (RoomMeta, error) {
	if !roomFileRe.MatchString(roomID + ".db") {
		return RoomMeta{}, ErrRoomNotFound
	}
	if err := st.lockRoom(ctx, roomID); err != nil {
		return RoomMeta{}, err
	}
	if r, ok := st.rooms[roomID]; ok {
		r.refs++
		st.mu.Unlock()
		defer st.release(r)
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.timer(ctx)
	}
	st.takeOutLocked(roomID) // nobody opens the file while it is read here
	st.mu.Unlock()
	defer st.doneClosing(roomID)
	return st.timerAlone(ctx, roomID, nil)
}

// timer is RoomTimer for an open room. The caller holds r.mu or is the only one who has the room.
func (r *roomDB) timer(ctx context.Context) (RoomMeta, error) {
	m, err := readTimer(ctx, r.db, r.id)
	if err != nil {
		return RoomMeta{}, err
	}
	m.LastActivityAt = max(m.LastActivityAt, r.memAct.Load())
	return m, nil
}

// timerAlone is RoomTimer for a room that takeOutLocked took out of the cache. r is nil when it is not open.
func (st *Store) timerAlone(ctx context.Context, roomID string, r *roomDB) (RoomMeta, error) {
	if r != nil {
		return r.timer(ctx)
	}
	path := st.roomPath(roomID)
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return RoomMeta{}, ErrRoomNotFound
	}
	db, err := sql.Open("sqlite", dsnReadOnly(path))
	if err != nil {
		return RoomMeta{}, fmt.Errorf("open room: %w", err)
	}
	defer func() { _ = db.Close() }() // nothing was written
	db.SetMaxOpenConns(1)
	m, err := readTimer(ctx, db, roomID)
	if err != nil {
		return RoomMeta{}, err
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	m.LastActivityAt = max(m.LastActivityAt, st.unsaved[roomID])
	return m, nil
}

// readTimer reads the room row. Every schema version has these columns.
func readTimer(ctx context.Context, db *sql.DB, roomID string) (RoomMeta, error) {
	var m RoomMeta
	var version int
	err := db.QueryRowContext(ctx,
		`SELECT room_id, created_at, last_activity_at, inactivity_days, last_seq, (SELECT user_version FROM pragma_user_version)
		 FROM room WHERE id = 1`).
		Scan(&m.ID, &m.CreatedAt, &m.LastActivityAt, &m.InactivityDays, &m.LastSeq, &version)
	if err != nil {
		return RoomMeta{}, fmt.Errorf("read room timer: %w", err)
	}
	if version < 1 || version > schemaVersion {
		return RoomMeta{}, fmt.Errorf("unsupported room schema version %d", version)
	}
	if m.ID != roomID {
		return RoomMeta{}, errors.New("the file has the name of another room")
	}
	return m, nil
}

// dsnReadOnly is the DSN to look into a room file that none of our connections has open. A read-only
// connection cannot remove the -wal and -shm files that it makes for a room in WAL mode. With immutable
// SQLite makes none, but it reads the room file only. So a file beside it that a server left when it was
// killed is read the normal way: it stays as it is, only its index in -shm is made again.
func dsnReadOnly(path string) string {
	d := "file:" + uriPath.Replace(filepath.ToSlash(path)) + "?mode=ro&_pragma=busy_timeout(5000)"
	for _, suffix := range []string{"-wal", "-journal"} {
		if info, err := os.Stat(path + suffix); err == nil && info.Size() > 0 || err != nil && !os.IsNotExist(err) {
			return d
		}
	}
	return d + "&immutable=1"
}
