package server

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestStorageCache(t *testing.T) {
	ctx := context.Background()
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { return clock }
	fetches := 0
	size := int64(1000)
	var fetchErr error
	c := newStorageCache(10*time.Second, now, func(context.Context) (int64, error) {
		fetches++
		if fetchErr != nil {
			return 0, fetchErr
		}
		return size, nil
	})

	// Add before any Get does nothing.
	c.Add(50)
	if v, err := c.Get(ctx); err != nil || v != 1000 || fetches != 1 {
		t.Fatalf("first Get = %d, %v, fetches %d; want 1000, nil, 1", v, err, fetches)
	}
	// Within ttl: no fetch; Add bumps.
	size = 5000
	clock = clock.Add(9 * time.Second)
	c.Add(24)
	if v, err := c.Get(ctx); err != nil || v != 1024 || fetches != 1 {
		t.Errorf("Get within ttl = %d, %v, fetches %d; want 1024, nil, 1", v, err, fetches)
	}
	// After ttl: fetch again.
	clock = clock.Add(time.Second)
	if v, err := c.Get(ctx); err != nil || v != 5000 || fetches != 2 {
		t.Errorf("Get after ttl = %d, %v, fetches %d; want 5000, nil, 2", v, err, fetches)
	}
	// A fetch error is returned and not cached: the next Get fetches again.
	clock = clock.Add(11 * time.Second)
	fetchErr = errors.New("read rooms: boom")
	if _, err := c.Get(ctx); err == nil || fetches != 3 {
		t.Errorf("Get with fetch error: %v, fetches %d; want error, 3", err, fetches)
	}
	c.Add(10) // no cached value → ignored
	fetchErr = nil
	size = 7000
	if v, err := c.Get(ctx); err != nil || v != 7000 || fetches != 4 {
		t.Errorf("Get after error = %d, %v, fetches %d; want 7000, nil, 4", v, err, fetches)
	}
}
