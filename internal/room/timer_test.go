package room

import (
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

func TestExpiresAt(t *testing.T) {
	const day = int64(24 * 60 * 60 * 1000)
	const ttl = 6 * time.Hour
	const ttlMillis = int64(6 * 60 * 60 * 1000)
	for name, c := range map[string]struct {
		m    store.RoomMeta
		want int64
	}{
		"used, 30 days":             {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 30, LastSeq: 9}, 5000 + 30*day},
		"used, 7 days":              {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 7, LastSeq: 9}, 5000 + 7*day},
		"used, 180 days":            {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 180, LastSeq: 9}, 5000 + 180*day},
		"no days stored":            {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, LastSeq: 9}, 5000 + 30*day},
		"unused":                    {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 180}, 5000 + ttlMillis},
		"activity before creation":  {store.RoomMeta{CreatedAt: 8000, LastActivityAt: 5000, InactivityDays: 7, LastSeq: 9}, 8000 + 7*day},
		"only the two setup events": {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 7, LastSeq: 2}, 5000 + ttlMillis},
		"one event more":            {store.RoomMeta{CreatedAt: 1000, LastActivityAt: 5000, InactivityDays: 7, LastSeq: 3}, 5000 + 7*day},
	} {
		if got := ExpiresAt(c.m, ttl); got != c.want {
			t.Errorf("%s: %d, want %d", name, got, c.want)
		}
	}
}
