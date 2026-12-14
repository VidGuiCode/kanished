package limits

import (
	"strconv"
	"testing"
	"time"
)

func TestDailyCounter(t *testing.T) {
	clock := newClock()
	c := NewDailyCounter(2, 24*time.Hour, clock.now)
	take := func(key string, want time.Duration) {
		t.Helper()
		ok, retry := c.Take(key)
		if ok != (want == 0) || retry != want {
			t.Fatalf("take %s: %v %v, want wait %v", key, ok, retry, want)
		}
	}
	take("a", 0)
	clock.add(time.Hour)
	take("a", 0)
	take("a", 23*time.Hour)
	take("b", 0)
	c.Release("a")
	take("a", 0)
	clock.add(23 * time.Hour)
	take("a", 0)
	take("a", time.Hour)
	c.Release("b")
	c.Release("missing")
	c.Release("a")
	c.Release("a")
	for i := 0; i < MaxCounterKeys; i++ {
		take(strconv.Itoa(i), 0)
	}
	take("overflow", time.Minute)
	take("overflow", time.Minute)
	take("1", 0)
	clock.add(24 * time.Hour)
	take("overflow", 0)
	if len(c.hits) != 1 {
		t.Fatalf("retained %d keys", len(c.hits))
	}
	if ok, _ := NewDailyCounter(0, time.Hour, nil).Take("a"); ok {
		t.Fatal("accepted invalid quota")
	}
}
