package server

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

// storageCacheTTL is how long the server trusts its own count of the data before it reads the data folder
// again (FR-LIMIT-01): a request never scans the folder more often than this. The count is exact for what the
// server writes itself; the scan finds what others did there.
const storageCacheTTL = 10 * time.Second

// What a change can add to the data beside its content: SQLite writes whole pages, and each one first into the
// WAL and later into the file (TestGrowthIsEnough).
const (
	roomGrowth  = 256 << 10 // a new room
	eventGrowth = 64 << 10  // for each event, token or record, and once for each request
)

// growthOf is the most by which a request makes the data grow that stores n things with so many bytes together.
func growthOf(n int, bytes int64) int64 { return int64(n+1)*eventGrowth + 2*bytes }

// storageCache knows the total size of the data and lets requests write that make it grow (Reserve).
type storageCache struct {
	mu      sync.Mutex
	ttl     time.Duration
	now     func() time.Time
	scan    func(context.Context) (int64, error) // reads the data folder
	current func() (int64, error)                // the same without that, after every write
	at      time.Time                            // the last scan
	ok      bool
	shrink  func(ctx context.Context, most int64) // frees space that holds no data, when most is then enough
	pending int64                                 // what the requests that are writing can still add
	done    chan struct{}                         // closed when one of them has ended; nil while nobody waits
}

// newStorageCache returns a cache that calls scan at most once per ttl and current in between. shrink makes the
// data smaller when it can get down to a size.
func newStorageCache(ttl time.Duration, now func() time.Time, scan func(context.Context) (int64, error), current func() (int64, error), shrink func(ctx context.Context, most int64)) *storageCache {
	return &storageCache{ttl: ttl, now: now, scan: scan, current: current, shrink: shrink}
}

// Get returns the total size. An error is not kept: the next call scans again.
func (c *storageCache) Get(ctx context.Context) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.get(ctx)
}

func (c *storageCache) get(ctx context.Context) (n int64, err error) {
	if age := c.now().Sub(c.at); c.ok && age >= 0 && age < c.ttl {
		n, err = c.current()
	} else {
		n, err = c.scan(ctx)
		c.at = c.now()
	}
	c.ok = err == nil
	return n, err
}

// Reserve lets a request write that adds at most growth bytes, while the data is smaller than limit. Otherwise
// → store.ErrStorageFull, but first it looks once whether the data can shrink by enough for several changes, so
// that a server with little content is not full because of its WAL files. Requests that write at the same time
// cannot pass the limit together: when only what the others may still add could reach it, a request waits for
// them. So the data is over the limit by one request at most. The caller calls release when its write is over.
func (c *storageCache) Reserve(ctx context.Context, limit, growth int64) (release func(), err error) {
	for shrunk := false; ; {
		wait, err := c.tryReserve(ctx, limit, growth)
		if errors.Is(err, store.ErrStorageFull) && !shrunk {
			shrunk = true
			c.shrink(ctx, limit-roomGrowth)
			continue
		}
		if err != nil {
			return nil, err
		}
		if wait == nil {
			return func() { c.release(growth) }, nil
		}
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// tryReserve reserves growth, or returns the channel that says when to try again.
func (c *storageCache) tryReserve(ctx context.Context, limit, growth int64) (wait <-chan struct{}, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	used, err := c.get(ctx)
	switch {
	case err != nil:
		return nil, err
	case used >= limit:
		return nil, store.ErrStorageFull
	case c.pending > 0 && c.pending >= limit-used:
		if c.done == nil {
			c.done = make(chan struct{})
		}
		return c.done, nil
	}
	c.pending += growth
	return nil, nil
}

func (c *storageCache) release(growth int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pending -= growth
	if c.done != nil {
		close(c.done)
		c.done = nil
	}
}
