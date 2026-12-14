package limits

import (
	"fmt"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
)

// clock is a fake clock for the limiter tests; tests never sleep.
type clock struct{ t time.Time }

func (c *clock) now() time.Time      { return c.t }
func (c *clock) add(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *clock               { return &clock{t: time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)} }
func perMin(n int) config.RateLimit  { return config.RateLimit{N: n, Per: time.Minute} }
func perSec(n int) config.RateLimit  { return config.RateLimit{N: n, Per: time.Second} }

func TestLimiterAllow(t *testing.T) {
	c := newClock()
	l := NewLimiter(perMin(60), 10, c.now)
	for i := 0; i < 60; i++ {
		if ok, _ := l.Allow("a"); !ok {
			t.Fatalf("request %d refused", i+1)
		}
	}
	ok, retry := l.Allow("a")
	if ok || retry != time.Second {
		t.Fatalf("61st: ok %v retry %v, want refused with 1s", ok, retry)
	}
	if ok, _ := l.Allow("b"); !ok {
		t.Fatal("another key is affected")
	}
	c.add(time.Second)
	if ok, _ := l.Allow("a"); !ok {
		t.Fatal("no token after 1 s")
	}
	if ok, _ := l.Allow("a"); ok {
		t.Fatal("two tokens after 1 s")
	}
	c.add(10 * time.Minute)
	n := 0
	for {
		ok, _ := l.Allow("a")
		if !ok {
			break
		}
		n++
	}
	if n != 60 {
		t.Fatalf("after a long idle time %d tokens, want the capacity 60", n)
	}

	s := NewLimiter(perSec(5), 10, c.now)
	for i := 0; i < 5; i++ {
		if ok, _ := s.Allow("x"); !ok {
			t.Fatalf("5/sec request %d refused", i+1)
		}
	}
	if ok, retry := s.Allow("x"); ok || retry != time.Second {
		t.Fatalf("6th of 5/sec: %v %v", ok, retry)
	}
	c.add(200 * time.Millisecond)
	if ok, _ := s.Allow("x"); !ok {
		t.Fatal("5/sec: no token after 200 ms")
	}
}

func TestLimiterRetryAfterRoundsUp(t *testing.T) {
	c := newClock()
	l := NewLimiter(config.RateLimit{N: 2, Per: time.Hour}, 10, c.now)
	l.Allow("k")
	l.Allow("k")
	if ok, retry := l.Allow("k"); ok || retry != 30*time.Minute {
		t.Fatalf("2/hour empty: %v %v, want 30m", ok, retry)
	}
	c.add(29*time.Minute + 59*time.Second + 500*time.Millisecond)
	if ok, retry := l.Allow("k"); ok || retry != time.Second {
		t.Fatalf("half a second left: %v %v, want 1s", ok, retry)
	}
}

func TestLimiterMaxKeys(t *testing.T) {
	c := newClock()
	l := NewLimiter(perMin(2), 3, c.now)
	for i := 0; i < 3; i++ {
		if ok, _ := l.Allow(fmt.Sprintf("k%d", i)); !ok {
			t.Fatalf("key %d refused", i)
		}
	}
	if ok, retry := l.Allow("k3"); ok || retry != time.Second {
		t.Fatalf("4th key: %v %v, want refused (fail closed)", ok, retry)
	}
	if l.Len() != 3 {
		t.Fatalf("%d keys held, max 3", l.Len())
	}
	if ok, _ := l.Allow("k0"); !ok {
		t.Fatal("a known key is refused when the map is full")
	}
	c.add(time.Minute)
	if ok, _ := l.Allow("k3"); !ok {
		t.Fatal("a new key is refused after the old buckets refilled")
	}
	if l.Len() > 3 {
		t.Fatalf("%d keys held, max 3", l.Len())
	}
	c.add(time.Minute)
	if n := l.Prune(); n != 1 || l.Len() != 0 {
		t.Fatalf("prune removed %d, %d left", n, l.Len())
	}
}

func TestNewLimiterDefaults(t *testing.T) {
	l := NewLimiter(config.RateLimit{}, 0, nil)
	if l.maxKeys != DefaultMaxKeys || l.capacity != 1 {
		t.Fatalf("defaults: maxKeys %d capacity %v", l.maxKeys, l.capacity)
	}
	if ok, _ := l.Allow("a"); !ok {
		t.Fatal("first request refused")
	}
}

func TestFullLimiterBoundsScans(t *testing.T) {
	c := newClock()
	l := NewLimiter(perSec(2), 2, c.now)
	l.Allow("active")
	l.Allow("idle")
	if ok, retry := l.Allow("new"); ok || retry != time.Second {
		t.Fatal("expected a refusal for a full table")
	}
	scanned := l.buckets["idle"].last
	c.add(200 * time.Millisecond)
	for i := 0; i < 50; i++ {
		if ok, retry := l.Allow(fmt.Sprint(i)); ok || retry != time.Second {
			t.Fatal("new key admitted during cooldown")
		}
	}
	if !l.buckets["idle"].last.Equal(scanned) {
		t.Fatal("scanned all buckets during cooldown")
	}
	if ok, _ := l.Allow("active"); !ok {
		t.Fatal("an existing key lost its remaining token")
	}
	c.add(800 * time.Millisecond)
	if ok, _ := l.Allow("new"); !ok || l.Len() > 2 {
		t.Fatal("idle capacity was not reclaimed at the retry deadline")
	}
}
