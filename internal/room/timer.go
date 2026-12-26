package room

import (
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

// SetupEventCount is the number of events the web app stores when it creates a room: room.created and the
// creator's member.joined. The server cannot read events, so a room with no more than these counts as
// unused (PROTOCOL.md §8, FR-TTL-04).
const SetupEventCount = 2

const (
	dayMillis             = 86_400_000
	defaultInactivityDays = 30
)

// IsUnused reports whether nobody added anything to the room since it was created.
func IsUnused(m store.RoomMeta) bool { return m.LastSeq <= SetupEventCount }

// ExpiresAt returns the time in milliseconds at which the room expires: unusedTTL after its last activity
// when it is unused, else its inactivity limit after it.
func ExpiresAt(m store.RoomMeta, unusedTTL time.Duration) int64 {
	last := max(m.CreatedAt, m.LastActivityAt)
	if IsUnused(m) {
		return last + unusedTTL.Milliseconds()
	}
	return last + int64(InactivityDays(m))*dayMillis
}

// InactivityDays returns the room's inactivity limit; a row without one has the default.
func InactivityDays(m store.RoomMeta) int {
	if m.InactivityDays <= 0 {
		return defaultInactivityDays
	}
	return m.InactivityDays
}
