package limits

import (
	"sync"
	"time"
)

// MaxCounterKeys bounds the number of keys kept in memory.
const MaxCounterKeys = 100_000

// DailyCounter reserves creations (rooms, sealed records) in a rolling window. No address is persisted.
type DailyCounter struct {
	mu       sync.Mutex
	max      int
	window   time.Duration
	now      func() time.Time
	hits     map[string][]time.Time
	nextScan time.Time
}

// NewDailyCounter returns a counter with a separate quota for each key.
func NewDailyCounter(max int, window time.Duration, now func() time.Time) *DailyCounter {
	if now == nil {
		now = time.Now
	}
	return &DailyCounter{max: max, window: window, now: now, hits: make(map[string][]time.Time)}
}

// Take reserves a slot or returns the time until a slot may be available.
func (c *DailyCounter) Take(key string) (bool, time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	cutoff := now.Add(-c.window)
	hits := c.hits[key]
	for len(hits) > 0 && !hits[0].After(cutoff) {
		hits = hits[1:]
	}
	if c.max < 1 || c.window <= 0 {
		return false, time.Minute
	}
	if len(hits) >= c.max {
		return false, hits[0].Add(c.window).Sub(now)
	}
	if _, known := c.hits[key]; !known && len(c.hits) >= MaxCounterKeys {
		if now.Before(c.nextScan) {
			return false, time.Minute
		}
		for k, history := range c.hits {
			if !history[len(history)-1].After(cutoff) {
				delete(c.hits, k)
			}
		}
		if len(c.hits) >= MaxCounterKeys {
			c.nextScan = now.Add(time.Minute)
			return false, time.Minute
		}
	}
	c.hits[key] = append(hits, now)
	return true, 0
}

// Release cancels the newest reservation after a failed creation.
func (c *DailyCounter) Release(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	hits := c.hits[key]
	if len(hits) <= 1 {
		delete(c.hits, key)
		return
	}
	c.hits[key] = hits[:len(hits)-1]
}
