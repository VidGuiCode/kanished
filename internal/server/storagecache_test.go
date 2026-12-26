package server

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

func TestStorageCache(t *testing.T) {
	ctx := context.Background()
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { return clock }
	scans := 0
	var size int64 = 1000
	var scanErr, currentErr error
	c := newStorageCache(10*time.Second, now, func(context.Context) (int64, error) {
		scans++
		return size, scanErr
	}, func() (int64, error) { return size + 24, currentErr }, nil)
	want := func(what string, n int64, wantScans int) {
		t.Helper()
		if v, err := c.Get(ctx); err != nil || v != n || scans != wantScans {
			t.Errorf("%s: %d, %v, %d scans; want %d, nil, %d", what, v, err, scans, n, wantScans)
		}
	}

	want("first", 1000, 1)
	size = 5000 // written by the server itself: known without a scan
	clock = clock.Add(9 * time.Second)
	want("within the time", 5024, 1)
	clock = clock.Add(time.Second)
	want("after the time", 5000, 2)
	clock = clock.Add(-time.Hour)
	want("the clock was set back", 5000, 3)

	// An error is returned and not kept: the next Get scans again.
	clock = clock.Add(11 * time.Second)
	scanErr = errors.New("read rooms: boom")
	if _, err := c.Get(ctx); err == nil || scans != 4 {
		t.Errorf("Get with a scan error: %v, %d scans; want an error, 4", err, scans)
	}
	if _, err := c.Reserve(ctx, 1<<40, 1); !errors.Is(err, scanErr) {
		t.Errorf("Reserve with a scan error: %v", err)
	}
	scanErr = nil
	want("after the error", 5000, 6)
	currentErr = errors.New("stat data file: boom")
	if _, err := c.Get(ctx); err == nil {
		t.Error("the error of the quick way is lost")
	}
	want("after that error", 5000, 7)
}

// TestStorageReserve: requests that write at the same time cannot pass the limit together.
func TestStorageReserve(t *testing.T) {
	var size, freed int64
	get := func(context.Context) (int64, error) { return size, nil }
	var shrinks []int64
	c := newStorageCache(time.Hour, time.Now, get, func() (int64, error) { return size, nil }, func(_ context.Context, most int64) {
		shrinks = append(shrinks, most)
		size -= freed
	})
	reserve := func(limit, growth int64) func() {
		t.Helper()
		release, err := c.Reserve(t.Context(), limit, growth)
		if err != nil {
			t.Fatal(err)
		}
		return release
	}
	mustWait := func(what string) <-chan struct{} {
		t.Helper()
		wait, err := c.tryReserve(t.Context(), 100, 1)
		if err != nil || wait == nil {
			t.Fatalf("%s: a request goes on beside one that can fill the storage (%v)", what, err)
		}
		return wait
	}
	size = 90
	first := reserve(100, 9) // 99 at most: one more fits beside it
	second := reserve(100, 50)
	wait := mustWait("beside two")
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.Reserve(gone, 100, 1); !errors.Is(err, context.Canceled) {
		t.Errorf("a request that is over meanwhile: %v", err)
	}
	first()
	<-wait
	wait = mustWait("beside the second")
	got := make(chan error, 1)
	go func() {
		release, err := c.Reserve(t.Context(), 100, 1)
		if err == nil {
			release()
		}
		got <- err
	}()
	second() // it wrote less than it could have
	<-wait
	if err := <-got; err != nil {
		t.Errorf("after the others: %v", err)
	}

	size = 100
	if _, err := c.Reserve(t.Context(), 100, 1); !errors.Is(err, store.ErrStorageFull) {
		t.Errorf("at the limit: %v, want store.ErrStorageFull", err)
	}
	const limit = 1 << 20
	size, freed, shrinks = limit, 1, nil
	reserve(limit, 5)()
	// What remains must be enough for several changes, whatever this one needs.
	if len(shrinks) != 1 || shrinks[0] != limit-256<<10 {
		t.Errorf("at the limit the data was asked to shrink to %d, want once to %d", shrinks, limit-256<<10)
	}
	size, freed, shrinks = 99, 0, nil
	reserve(100, 1<<40)() // a single one is never too large
	if len(shrinks) != 0 {
		t.Error("the data was asked to shrink below the limit")
	}
	if c.pending != 0 {
		t.Errorf("%d bytes are still reserved", c.pending)
	}
}
