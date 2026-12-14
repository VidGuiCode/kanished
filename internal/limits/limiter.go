// Package limits holds Kanished's request limits: a token-bucket limiter per key and the client
// address rule (X-Forwarded-For only behind a trusted proxy). P3-12 builds the per-address budget;
// P4-05 and P4-06 add the other limits on top of it.
package limits

import (
	"math"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
)

// DefaultMaxKeys bounds the number of keys a Limiter keeps in memory.
const DefaultMaxKeys = 100_000

// Limiter is a token bucket per key: capacity r.N, refilled continuously with r.N tokens per r.Per.
// A new key starts full. Memory is bounded by maxKeys; when a new key would exceed it and pruning
// frees nothing, the request is refused (fail closed). Safe for concurrent use.
type Limiter struct {
	mu       sync.Mutex
	capacity float64
	refill   float64 // tokens per nanosecond
	now      func() time.Time
	buckets  map[string]*bucket
	maxKeys  int
	nextScan time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

// NewLimiter returns a limiter for the rate r. maxKeys < 1 means DefaultMaxKeys; now nil means
// time.Now. A rate with N < 1 or Per <= 0 is treated as 1 per minute (config already refuses it).
func NewLimiter(r config.RateLimit, maxKeys int, now func() time.Time) *Limiter {
	n, per := r.N, r.Per
	if n < 1 || per <= 0 {
		n, per = 1, time.Minute
	}
	if maxKeys < 1 {
		maxKeys = DefaultMaxKeys
	}
	if now == nil {
		now = time.Now
	}
	return &Limiter{
		capacity: float64(n),
		refill:   float64(n) / float64(per),
		now:      now,
		buckets:  map[string]*bucket{},
		maxKeys:  maxKeys,
	}
}

// Allow takes one token for key. When none is left it returns false and how long until one is
// (whole seconds, at least 1 s).
func (l *Limiter) Allow(key string) (ok bool, retryAfter time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= l.maxKeys {
			// A burst of new keys must not scan the whole table under the
			// lock for every refusal. Known keys still refill normally.
			if now.Before(l.nextScan) {
				return false, time.Second
			}
			if l.pruneLocked(now) == 0 {
				l.nextScan = now.Add(time.Second)
				return false, time.Second
			}
		}
		b = &bucket{tokens: l.capacity, last: now}
		l.buckets[key] = b
	}
	l.fill(b, now)
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	wait := time.Duration(math.Ceil((1-b.tokens)/l.refill/float64(time.Second))) * time.Second
	if wait < time.Second {
		wait = time.Second
	}
	return false, wait
}

// fill adds the tokens refilled since the bucket's last update, up to the capacity.
func (l *Limiter) fill(b *bucket, now time.Time) {
	if el := now.Sub(b.last); el > 0 {
		b.tokens = math.Min(l.capacity, b.tokens+float64(el)*l.refill)
	}
	b.last = now
}

// Prune removes buckets that are full again (idle keys). It returns how many were removed.
func (l *Limiter) Prune() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.pruneLocked(l.now())
}

func (l *Limiter) pruneLocked(now time.Time) int {
	n := 0
	for k, b := range l.buckets {
		l.fill(b, now)
		if b.tokens >= l.capacity {
			delete(l.buckets, k)
			n++
		}
	}
	return n
}

// Len is the number of keys held (tests).
func (l *Limiter) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}
