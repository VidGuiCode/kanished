package server

import (
	"context"
	"sync"
	"time"
)

// storageCacheTTL is how long a measured total size is trusted before the data folder is read
// again (FR-LIMIT-01): a request never scans the folder more often than this.
const storageCacheTTL = 10 * time.Second

// storageCache caches the total size of the data folder. Get measures again when the cached value
// is older than ttl; Add bumps the cached value after a write, so the limit holds between
// measurements. A fetch error is returned and not cached.
type storageCache struct {
	mu    sync.Mutex
	ttl   time.Duration
	now   func() time.Time
	fetch func(context.Context) (int64, error)
	value int64
	at    time.Time
	ok    bool
}

// newStorageCache returns a cache that measures with fetch at most once per ttl.
func newStorageCache(ttl time.Duration, now func() time.Time, fetch func(context.Context) (int64, error)) *storageCache {
	return &storageCache{ttl: ttl, now: now, fetch: fetch}
}

// Get returns the cached total size, measuring again when there is none or it is older than ttl.
func (c *storageCache) Get(ctx context.Context) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ok && c.now().Sub(c.at) < c.ttl {
		return c.value, nil
	}
	v, err := c.fetch(ctx)
	if err != nil {
		c.ok = false
		return 0, err
	}
	c.value, c.at, c.ok = v, c.now(), true
	return v, nil
}

// Add adds n bytes to the cached value (after an accepted write). Without a cached value it does
// nothing: the next Get measures anyway.
func (c *storageCache) Add(n int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ok {
		c.value += n
	}
}
