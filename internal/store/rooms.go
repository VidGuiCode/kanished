package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// hashRe matches a stored secret hash: 64 lowercase hex characters (PROTOCOL.md §2).
var hashRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// validHash reports whether s is a 64-char lowercase hex hash.
func validHash(s string) bool {
	return hashRe.MatchString(s)
}

// linkActors maps a link role to its envelope actor (PROTOCOL.md §4.1).
var linkActors = map[Role]string{
	RoleView:  "link:view",
	RoleEdit:  "link:edit",
	RoleOwner: "link:owner",
}

// CreateRoom creates a new room file with its schema, room row and three link credentials.
// linkVersion (0 or 1, PROTOCOL.md §2) is stored on the view and edit credentials — the owner row
// keeps 0. The file gets its name when it is complete, so a server that is killed meanwhile leaves
// nothing that counts as a room (P3-REVIEW). On any failure the files are removed again. A full
// disk → ErrStorageFull.
func (st *Store) CreateRoom(ctx context.Context, roomID string, hashes map[Role]string, linkVersion int, now int64) (err error) {
	defer func() { err = mapDiskFull(err) }()
	st.mu.Lock()
	closed := st.closed
	st.mu.Unlock()
	if closed {
		return ErrClosed
	}
	if !crypto.ValidRoomID(roomID) {
		return ErrBadInput
	}
	if linkVersion != 0 && linkVersion != 1 {
		return ErrBadInput
	}
	if len(hashes) != 3 {
		return ErrBadInput
	}
	seen := map[string]bool{}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		h, ok := hashes[role]
		if !ok || !validHash(h) || seen[h] {
			return ErrBadInput
		}
		seen[h] = true
	}

	path := st.roomPath(roomID)
	building := path + newRoomSuffix
	f, err := os.OpenFile(building, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if os.IsExist(err) {
			return ErrRoomExists
		}
		return fmt.Errorf("create room file: %w", err)
	}
	_ = f.Close()
	// Only who has the new file can make the room, so this answer holds until the rename, which would
	// replace a room.
	if err := st.roomIDFree(ctx, roomID); err != nil {
		st.removeFiles(roomID, building)
		return err
	}
	if err := buildRoom(ctx, building, roomID, hashes, linkVersion, now); err != nil {
		st.removeFiles(roomID, building)
		return err
	}
	if err := os.Rename(building, path); err != nil {
		st.removeFiles(roomID, building)
		return fmt.Errorf("name the room file: %w", err)
	}
	syncDir(filepath.Dir(path))

	// The room exists now. Its first requests come soon, so it is opened already.
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		st.log.Warn("open the new room", "room", roomID, "err", err)
		st.measureRoom(roomID, 0)
		return nil
	}
	r.memAct.CompareAndSwap(0, now)
	st.release(r)
	return nil
}

// roomIDFree returns nil when there is no room with this id and none that is being deleted: the end of
// that would remove the file of a new one. Otherwise → ErrRoomExists.
func (st *Store) roomIDFree(ctx context.Context, roomID string) error {
	err := st.lockRoom(ctx, roomID)
	if errors.Is(err, ErrRoomNotFound) {
		return ErrRoomExists // deleted, but its files are still there
	}
	if err != nil {
		return err
	}
	defer st.mu.Unlock()
	if _, err := os.Stat(st.roomPath(roomID)); err == nil {
		return ErrRoomExists
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("look for the room file: %w", err)
	}
	return nil
}

// buildRoom writes a complete room into the empty file at path and closes it. Then everything is in
// that one file and nothing in a -wal file, which would not follow when the file is renamed.
func buildRoom(ctx context.Context, path, roomID string, hashes map[Role]string, linkVersion int, now int64) (err error) {
	db, err := sql.Open("sqlite", dsn(path, true))
	if err != nil {
		return fmt.Errorf("open new room: %w", err)
	}
	defer func() {
		if closeErr := db.Close(); closeErr != nil && err == nil {
			err = fmt.Errorf("close new room: %w", closeErr)
		}
	}()
	db.SetMaxOpenConns(1)
	if err := createSchema(ctx, db); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO room (id, room_id, created_at, last_activity_at, inactivity_days, last_seq) VALUES (1, ?, ?, ?, 30, 0)`,
		roomID, now, now); err != nil {
		return fmt.Errorf("insert room row: %w", err)
	}
	for _, role := range []Role{RoleView, RoleEdit, RoleOwner} {
		// Only the view and edit rows carry the link version; the owner row keeps 0.
		lv := 0
		if role == RoleView || role == RoleEdit {
			lv = linkVersion
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO credentials (id, hash, role, link_version, created_at) VALUES (?, ?, ?, ?, ?)`,
			linkActors[role], hashes[role], string(role), lv, now); err != nil {
			return fmt.Errorf("insert credential: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	// Closing does the same but reports no failure.
	var busy, frames, moved int
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &frames, &moved); err != nil {
		return fmt.Errorf("empty the WAL: %w", err)
	}
	if busy != 0 {
		return errors.New("empty the WAL: the new room is in use")
	}
	return nil
}

// Room returns the room's metadata; SizeBytes counts used SQLite pages plus the WAL.
func (st *Store) Room(ctx context.Context, roomID string) (RoomMeta, error) {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return RoomMeta{}, err
	}
	defer st.release(r)

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sizeBytes == 0 {
		if err := st.loadSize(ctx, r, roomID, r.db); err != nil {
			return RoomMeta{}, err
		}
	}
	var m RoomMeta
	var since sql.NullInt64
	err = r.db.QueryRowContext(ctx,
		`SELECT room_id, created_at, last_activity_at, inactivity_days, last_seq, web_connector_since FROM room WHERE id = 1`).
		Scan(&m.ID, &m.CreatedAt, &m.LastActivityAt, &m.InactivityDays, &m.LastSeq, &since)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RoomMeta{}, ErrRoomNotFound
		}
		return RoomMeta{}, fmt.Errorf("read room: %w", err)
	}
	m.WebConnectorSince = since.Int64 // NULL → 0: the room never had a web connector token
	// The disk value lags by at most a minute (Touch throttles writes); report the newest.
	if mem := r.memAct.Load(); mem > m.LastActivityAt {
		m.LastActivityAt = mem
	}
	// Link versions of the view/edit credentials (PROTOCOL.md §2); the server reports them only
	// to the owner (the HTTP layer decides). The two link credentials are selected by their actor
	// ids: P3-01's token rows share the role view/edit, so a role would also match their rows and
	// let a token's link_version 0 hide the version of the link it belongs to.
	viewLink, editLink := linkActors[RoleView], linkActors[RoleEdit]
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, link_version FROM credentials WHERE id IN (?, ?) AND revoked = 0`, viewLink, editLink)
	if err != nil {
		return RoomMeta{}, fmt.Errorf("read link versions: %w", err)
	}
	for rows.Next() {
		var id string
		var lv int
		if err := rows.Scan(&id, &lv); err != nil {
			_ = rows.Close()
			return RoomMeta{}, fmt.Errorf("scan link version: %w", err)
		}
		switch id {
		case viewLink:
			m.LinkVersions.View = lv
		case editLink:
			m.LinkVersions.Edit = lv
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return RoomMeta{}, fmt.Errorf("iterate link versions: %w", err)
	}
	if err := rows.Close(); err != nil {
		return RoomMeta{}, fmt.Errorf("close link versions: %w", err)
	}
	m.SizeBytes = r.sizeBytes
	if err := r.db.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM credentials WHERE kind = 'web' AND token_id IS NOT NULL AND `+activeCredential+`)`,
		st.webTokensEndedAt()).
		Scan(&m.WebConnectorActive); err != nil {
		return RoomMeta{}, fmt.Errorf("read web connector state: %w", err)
	}
	return m, nil
}

// Touch records activity at now: the newest time is kept in memory per open room and written to
// disk at most once per minute per room (PROTOCOL.md §6: newer activity is kept in memory in
// between, and Room reports the in-memory value).
func (st *Store) Touch(ctx context.Context, roomID string, now int64) error {
	r, err := st.acquire(ctx, roomID)
	if err != nil {
		return err
	}
	defer st.release(r)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.noteActivity(now)
	var stored int64
	if err := r.db.QueryRowContext(ctx, `SELECT last_activity_at FROM room WHERE id = 1`).Scan(&stored); err != nil {
		return fmt.Errorf("read last_activity_at: %w", err)
	}
	if now-stored >= 60_000 {
		if _, err := r.db.ExecContext(ctx, `UPDATE room SET last_activity_at = ? WHERE id = 1`, now); err != nil {
			return fmt.Errorf("touch room: %w", err)
		}
		st.refreshSize(ctx, r, roomID)
	}
	return nil
}

// noteActivity keeps the newest activity time in memory. A method whose success counts as room activity
// (PROTOCOL.md §6) calls it before it lets go of the room: DeleteRoomIf then sees the activity from the
// moment of the change on, and not only after the Touch that follows.
func (r *roomDB) noteActivity(now int64) {
	for old := r.memAct.Load(); now > old && !r.memAct.CompareAndSwap(old, now); old = r.memAct.Load() {
	}
}

// flushActivity writes the in-memory activity time to disk when it is newer than the stored
// value (PROTOCOL.md §6 "Room activity"). The caller holds r.mu.
func (r *roomDB) flushActivity(ctx context.Context) error {
	mem := r.memAct.Load()
	if mem == 0 {
		return nil
	}
	if _, err := r.db.ExecContext(ctx,
		`UPDATE room SET last_activity_at = ? WHERE id = 1 AND last_activity_at < ?`, mem, mem); err != nil {
		return fmt.Errorf("flush activity: %w", err)
	}
	return nil
}

// DeleteRoom deletes the room (PROTOCOL.md §8): from now on every method for it returns
// ErrRoomNotFound. Operations in progress finish as usual, and the last of them closes the database and
// removes .db, -wal and -shm; without one they are gone when DeleteRoom returns. A file that cannot be
// removed is logged and tried again every minute and by Close; the error is then ErrFilesRemain. When that
// never works, or the server is killed before the last operation ends, the room is there again after the next
// start.
func (st *Store) DeleteRoom(ctx context.Context, roomID string) error {
	if !crypto.ValidRoomID(roomID) {
		return ErrRoomNotFound
	}
	if err := st.lockRoom(ctx, roomID); err != nil {
		return err
	}
	r := st.rooms[roomID]
	if r == nil {
		if _, err := os.Stat(st.roomPath(roomID)); err != nil {
			st.mu.Unlock()
			return ErrRoomNotFound
		}
	}
	st.markDeletedLocked(roomID, r)
	st.mu.Unlock()
	if !st.finishDelete(roomID, false) {
		return fmt.Errorf("delete room: %w", ErrFilesRemain)
	}
	return nil
}

// markDeletedLocked makes the room unknown to every method. r is nil when it is not open. The caller holds
// st.mu and calls finishDelete after it let the lock go.
func (st *Store) markDeletedLocked(roomID string, r *roomDB) {
	delete(st.rooms, roomID)
	delete(st.unsaved, roomID)
	st.deleted[roomID] = r
}

// DeleteRoomIf is DeleteRoom for a room of which over says that its time is over; over gets what RoomTimer
// returns. From that look until the room is deleted nobody can use it: a request waits, and then the room is
// gone or stays. So a room is never deleted after somebody got the answer that a change is stored. A room that
// an operation uses at the moment stays, without a question to over. over must not call the store. A file that
// cannot be removed is no error here: the room is deleted, and the tries go on.
func (st *Store) DeleteRoomIf(ctx context.Context, roomID string, over func(RoomMeta) bool) (deleted bool, err error) {
	deleted, err = st.deleteIf(ctx, roomID, false, over)
	if errors.Is(err, ErrFilesRemain) {
		err = nil
	}
	return deleted, err
}

// DeleteRoomAt is DeleteRoom for a room whose newest event is lastSeq at most. A room with a newer one stays →
// ErrConflict. It first waits for the operations in progress, and new ones wait for it: so every change that
// somebody gets the answer for that it is stored counts.
func (st *Store) DeleteRoomAt(ctx context.Context, roomID string, lastSeq int64) error {
	deleted, err := st.deleteIf(ctx, roomID, true, func(m RoomMeta) bool { return m.LastSeq <= lastSeq })
	if err == nil && !deleted {
		return ErrConflict
	}
	return err
}

// deleteIf deletes the room when may allows it. wait says what happens when an operation uses the room at the
// moment: it waits for the end, or leaves the room as it is.
func (st *Store) deleteIf(ctx context.Context, roomID string, wait bool, may func(RoomMeta) bool) (deleted bool, err error) {
	if !crypto.ValidRoomID(roomID) {
		return false, ErrRoomNotFound
	}
	if err := st.lockRoom(ctx, roomID); err != nil {
		return false, err
	}
	r := st.rooms[roomID]
	inUse := r != nil && r.refs > 0
	if inUse && !wait {
		st.mu.Unlock()
		return false, nil
	}
	st.takeOutLocked(roomID)
	if inUse {
		unused := make(chan struct{})
		r.unused = unused
		st.mu.Unlock()
		err = st.waitUnused(ctx, unused)
	} else {
		st.mu.Unlock()
	}
	var m RoomMeta
	if err == nil {
		m, err = st.timerAlone(ctx, roomID, r)
	}
	deleted = err == nil && may(m)

	st.mu.Lock()
	if !deleted && r != nil && st.closed { // Close did not see the room
		st.mu.Unlock()
		st.closeRoom(idleRoom{roomID, r})
		return false, err
	}
	if deleted {
		st.markDeletedLocked(roomID, r)
	} else if r != nil {
		r.unused = nil
		st.rooms[roomID] = r
	}
	st.mu.Unlock()
	st.doneClosing(roomID)
	if deleted && !st.finishDelete(roomID, false) {
		err = fmt.Errorf("delete room: %w", ErrFilesRemain)
	}
	return deleted, err
}

// waitUnused waits until the last operation let go of a room (release).
func (st *Store) waitUnused(ctx context.Context, unused <-chan struct{}) error {
	select {
	case <-unused:
		return nil
	case <-st.stop:
		return ErrClosed
	case <-ctx.Done():
		return fmt.Errorf("wait for the operations of the room: %w", ctx.Err())
	}
}
