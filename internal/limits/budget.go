package limits

import (
	"context"
	"sync"
)

// Budget shares a fixed amount of something (bytes, open streams) between keys. The total bounds
// the server, the amount per key keeps one client from taking all of it. Safe for concurrent use.
type Budget struct {
	mu      sync.Mutex
	total   int64
	perKey  int64
	used    int64
	keys    map[string]int64
	changed chan struct{} // closed and replaced when something is released; nil without waiters
}

// NewBudget returns a budget of total units, of which one key may hold at most perKey.
func NewBudget(total, perKey int64) *Budget {
	return &Budget{total: total, perKey: min(perKey, total), keys: map[string]int64{}}
}

// TryAcquire takes n units for key, or returns false when they are not free now.
func (b *Budget) TryAcquire(key string, n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.takeLocked(key, n)
}

// Acquire takes n units for key and waits for them until ctx ends. More than one key may hold is
// refused at once.
func (b *Budget) Acquire(ctx context.Context, key string, n int64) bool {
	for {
		b.mu.Lock()
		if n > b.perKey {
			b.mu.Unlock()
			return false
		}
		if b.takeLocked(key, n) {
			b.mu.Unlock()
			return true
		}
		if b.changed == nil {
			b.changed = make(chan struct{})
		}
		changed := b.changed
		b.mu.Unlock()
		select {
		case <-ctx.Done():
			return false
		case <-changed:
		}
	}
}

func (b *Budget) takeLocked(key string, n int64) bool {
	if n > b.total-b.used || n > b.perKey-b.keys[key] {
		return false
	}
	if n > 0 {
		b.used += n
		b.keys[key] += n
	}
	return true
}

// Missing returns how many units have to get free before key can take n, and whether they are missing
// in key's own share: then only what key itself gives back helps. Nothing is missing at 0 or less.
func (b *Budget) Missing(key string, n int64) (missing int64, own bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if missing = n - (b.perKey - b.keys[key]); missing > 0 {
		return missing, true
	}
	return n - (b.total - b.used), false
}

// Release gives back n units that key holds.
func (b *Budget) Release(key string, n int64) {
	if n <= 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= n
	if b.keys[key] -= n; b.keys[key] <= 0 {
		delete(b.keys, key)
	}
	if b.changed != nil {
		close(b.changed)
		b.changed = nil
	}
}

// Used returns the units held by all keys.
func (b *Budget) Used() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.used
}
