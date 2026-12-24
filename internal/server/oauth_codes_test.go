package server

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

func newPending(t *testing.T, connectionID string, now time.Time) pendingCode {
	t.Helper()
	w, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return pendingCode{connectionID: connectionID, wrapKey: w, made: now}
}

func putCode(t *testing.T, c *codeStore, p pendingCode) string {
	t.Helper()
	code, err := c.put(p)
	if err != nil {
		t.Fatal(err)
	}
	return code
}

// heldKeys returns the entries of a store, to look at their keys later.
func heldKeys(c *codeStore) (out []*heldCode) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, h := range c.held {
		out = append(out, h)
	}
	return out
}

func TestCodeStore(t *testing.T) {
	c, now := newCodeStore(), time.Unix(1_800_000_000, 0)
	first, other := newPending(t, connection, now), newPending(t, otherConn, now)
	code, otherCode := putCode(t, c, first), putCode(t, c, other)
	if _, ok := c.take("x", now); ok {
		t.Error("an unknown code is taken")
	}
	held := heldKeys(c)
	if got, ok := c.take(code, now.Add(codeLife-1)); !ok || got != first {
		t.Error("the code does not give what was kept")
	}
	if _, ok := c.take(code, now); ok {
		t.Error("the code works twice")
	}
	// A second consent for the same connection ends the first one, and leaves the others.
	one := putCode(t, c, first)
	held = append(held, heldKeys(c)...)
	two := putCode(t, c, first)
	if _, ok := c.take(one, now); ok {
		t.Error("the code of the earlier consent still works")
	}
	if _, ok := c.take(two, now); !ok {
		t.Error("the code of the later consent does not work")
	}
	if _, ok := c.take(otherCode, now.Add(codeLife)); ok {
		t.Error("a code works after 60 seconds")
	}
	if len(c.held) != 0 {
		t.Errorf("%d codes are left", len(c.held))
	}
	for _, h := range held {
		if h.wrapKey != (crypto.Key{}) {
			t.Error("a code that ended still has its key")
		}
	}
}

// TestCodesAreWiped: without any further request the key of a code that nobody takes is gone in time.
func TestCodesAreWiped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newCodeStore()
		putCode(t, c, newPending(t, connection, time.Now()))
		held := heldKeys(c)
		time.Sleep(codeLife - time.Second)
		synctest.Wait()
		if len(held) != 1 || held[0].wrapKey == (crypto.Key{}) {
			t.Fatal("the code ended too early")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if held[0].wrapKey != (crypto.Key{}) || len(heldKeys(c)) != 0 {
			t.Error("the key is still there after 60 seconds")
		}
	})
}
