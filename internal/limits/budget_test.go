package limits

import (
	"context"
	"testing"
	"time"
)

func TestBudgetTotalAndPerKey(t *testing.T) {
	b := NewBudget(10, 6)
	if !b.TryAcquire("a", 6) {
		t.Fatal("a: 6 of 6 refused")
	}
	if b.TryAcquire("a", 1) {
		t.Error("a got more than one key may hold")
	}
	if b.TryAcquire("b", 5) {
		t.Error("b got more than the total has left")
	}
	if !b.TryAcquire("b", 4) {
		t.Error("b: the rest of the total refused")
	}
	b.Release("a", 6)
	if got := b.Used(); got != 4 {
		t.Errorf("used = %d, want 4", got)
	}
	b.Release("b", 4)
	if got := b.Used(); got != 0 || len(b.keys) != 0 {
		t.Errorf("used = %d with %d keys, want nothing held", got, len(b.keys))
	}
}

func TestBudgetAcquireWaits(t *testing.T) {
	b := NewBudget(2, 2)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if b.Acquire(ctx, "a", 3) {
		t.Fatal("acquired more than the budget holds")
	}
	if !b.Acquire(ctx, "a", 2) {
		t.Fatal("first acquire refused")
	}
	got := make(chan bool, 1)
	go func() { got <- b.Acquire(ctx, "b", 1) }()
	select {
	case <-got:
		t.Fatal("acquire did not wait for a full budget")
	case <-time.After(50 * time.Millisecond):
	}
	b.Release("a", 1)
	if !<-got {
		t.Fatal("the waiter did not get the released unit")
	}

	short, cancelShort := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancelShort()
	if b.Acquire(short, "b", 1) {
		t.Fatal("acquired from a full budget")
	}
	if got := b.Used(); got != 2 {
		t.Errorf("used = %d after a refused wait, want 2", got)
	}
}

func TestBudgetMissing(t *testing.T) {
	b := NewBudget(10, 6)
	if !b.TryAcquire("a", 5) || !b.TryAcquire("b", 3) {
		t.Fatal("budget not free")
	}
	for _, c := range []struct {
		key     string
		n       int64
		missing int64
		own     bool
	}{
		{"a", 1, -1, false}, // free
		{"a", 2, 1, true},   // the share is used up, the total has 2
		{"a", 4, 3, true},   // both are used up: the share counts
		{"b", 3, 1, false},  // the share has 3, the total 2
		{"c", 2, 0, false},
	} {
		if missing, own := b.Missing(c.key, c.n); missing != c.missing || own != c.own {
			t.Errorf("Missing(%s, %d) = %d, %v; want %d, %v", c.key, c.n, missing, own, c.missing, c.own)
		}
		if got := b.TryAcquire(c.key, c.n); got != (c.missing <= 0) {
			t.Errorf("TryAcquire(%s, %d) = %v beside %d missing", c.key, c.n, got, c.missing)
		} else if got {
			b.Release(c.key, c.n)
		}
	}
}
