package room

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

// BurnNotifier is told after a room was deleted, so that it ends the room's open streams. *Hub is one.
type BurnNotifier interface{ Burned(roomID string) }

// Lifecycle keeps the inactivity timer of the rooms and is the only place that deletes one (PROTOCOL.md §8).
type Lifecycle struct {
	st        *store.Store
	notify    BurnNotifier
	unusedTTL time.Duration
	log       *slog.Logger
	now       func() time.Time
}

// NewLifecycle returns the Lifecycle of the rooms in st. An unused room lives for unusedTTL.
func NewLifecycle(st *store.Store, notify BurnNotifier, unusedTTL time.Duration, log *slog.Logger, now func() time.Time) *Lifecycle {
	return &Lifecycle{st: st, notify: notify, unusedTTL: unusedTTL, log: log, now: now}
}

// Touch records room activity (PROTOCOL.md §6 "Room activity"): the timer starts again.
func (l *Lifecycle) Touch(ctx context.Context, roomID string) error {
	return l.st.Touch(ctx, roomID, l.now().UnixMilli())
}

// Meta returns the room's metadata with its newest activity.
func (l *Lifecycle) Meta(ctx context.Context, roomID string) (store.RoomMeta, error) {
	return l.st.Room(ctx, roomID)
}

// ExpiresAt returns the time in milliseconds at which the room expires.
func (l *Lifecycle) ExpiresAt(m store.RoomMeta) int64 { return ExpiresAt(m, l.unusedTTL) }

// Burn deletes the room with all its links and tokens and ends its open streams. An unknown room →
// store.ErrRoomNotFound. With store.ErrFilesRemain the room is burned all the same.
func (l *Lifecycle) Burn(ctx context.Context, roomID string) error {
	return l.told(roomID, l.st.DeleteRoom(ctx, roomID))
}

// BurnAt is Burn for a room without an event after lastSeq. With a newer one the room stays → store.ErrConflict.
func (l *Lifecycle) BurnAt(ctx context.Context, roomID string, lastSeq int64) error {
	return l.told(roomID, l.st.DeleteRoomAt(ctx, roomID, lastSeq))
}

// told ends the streams of the room when err says that it is burned, and returns err.
func (l *Lifecycle) told(roomID string, err error) error {
	if err == nil || errors.Is(err, store.ErrFilesRemain) {
		l.burned(roomID)
	}
	return err
}

// BurnIf is Burn for a room of which over says that its time is over (store.DeleteRoomIf). A room that
// somebody uses at the moment stays.
func (l *Lifecycle) BurnIf(ctx context.Context, roomID string, over func(store.RoomMeta) bool) (burned bool, err error) {
	burned, err = l.st.DeleteRoomIf(ctx, roomID, over)
	if burned {
		l.burned(roomID)
	}
	return burned, err
}

// burned tells the open streams of a room that was deleted.
func (l *Lifecycle) burned(roomID string) {
	l.notify.Burned(roomID)
	l.log.Debug("room burned", "room_id", roomID)
}
