package room

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

// DefaultSweepInterval is how often the server looks for expired rooms.
const DefaultSweepInterval = 10 * time.Minute

// roomLister is the part of the store that says when rooms expire; tests wrap it.
type roomLister interface {
	ListRooms(ctx context.Context) ([]store.RoomMeta, error)
}

// Sweeper burns rooms whose time is over.
type Sweeper struct {
	lc       *Lifecycle
	st       roomLister
	interval time.Duration
	trusted  func() bool
	log      *slog.Logger
	now      func() time.Time
}

// NewSweeper returns a Sweeper that burns through lc. trusted says whether the clock is right; it is asked
// before every burn, and while it says no, no room is burned.
func NewSweeper(lc *Lifecycle, st *store.Store, interval time.Duration, trusted func() bool, log *slog.Logger, now func() time.Time) *Sweeper {
	return &Sweeper{lc: lc, st: st, interval: interval, trusted: trusted, log: log, now: now}
}

// Run sweeps at once and then every interval, until ctx ends.
func (s *Sweeper) Run(ctx context.Context) {
	t := time.NewTicker(s.interval)
	defer t.Stop()
	for ctx.Err() == nil {
		if _, _, err := s.SweepOnce(ctx); err != nil && ctx.Err() == nil {
			s.log.Warn("look for expired rooms", "error", err)
		}
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
}

// SweepOnce burns every room that has expired and returns how many it checked and burned. A room that
// fails does not stop the others. The log gets numbers only.
func (s *Sweeper) SweepOnce(ctx context.Context) (checked, burned int, err error) {
	if !s.trusted() {
		return 0, 0, nil
	}
	rooms, err := s.st.ListRooms(ctx)
	if err != nil {
		return 0, 0, err
	}
	failed := 0
	for _, m := range rooms {
		if err = ctx.Err(); err != nil {
			break
		}
		checked++
		if !s.expired(m) {
			continue
		}
		// It asks again: the room may have been used since the list was made.
		done, burnErr := s.lc.BurnIf(ctx, m.ID, s.expired)
		switch {
		case done:
			burned++
		case errors.Is(burnErr, store.ErrRoomNotFound): // deleted meanwhile
		case burnErr != nil && ctx.Err() == nil:
			failed++
		}
	}
	if burned > 0 || failed > 0 {
		s.log.Info("sweep", "checked", checked, "expired", burned, "failed", failed)
	}
	return checked, burned, err
}

// expired reports whether the room's time is over by a clock that can be trusted. The clock is read before
// trusted looks at it, so a step in between is seen.
func (s *Sweeper) expired(m store.RoomMeta) bool {
	return s.lc.ExpiresAt(m) <= s.now().UnixMilli() && s.trusted()
}
