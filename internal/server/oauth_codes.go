package server

import (
	"crypto/sha256"
	"log/slog"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// codeLife is how long an AI app can exchange the code of a consent.
const codeLife = 60 * time.Second

// pendingCode is a consent whose code the AI app has not exchanged yet. Its wrap key W opens the list of
// the connection only together with the server's file. The call token T is not here.
type pendingCode struct {
	connectionID  string
	wrapKey       crypto.Key
	clientHash    [32]byte // SHA-256 of the client id
	returnAddress string
	challenge     string
	made          time.Time
}

// LogValue keeps the value out of every log line.
func (pendingCode) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// codeStore holds the pending codes, in memory only: at most one for every AI connection, so
// KANISHED_MAX_RECORDS bounds them. It is the only place that keeps a key after a request, and a timer
// wipes it, so that a quiet server does not hold one for weeks.
type codeStore struct {
	mu   sync.Mutex
	held map[[32]byte]*heldCode // by the SHA-256 of the code
}

type heldCode struct {
	pendingCode
	timer *time.Timer
}

func newCodeStore() *codeStore { return &codeStore{held: map[[32]byte]*heldCode{}} }

// put keeps p for codeLife and returns its code. An earlier code of the same connection ends.
func (c *codeStore) put(p pendingCode) (code string, err error) {
	secret, err := crypto.NewSecret()
	if err != nil {
		return "", err
	}
	code = crypto.B64U(secret)
	key, h := sha256.Sum256([]byte(code)), &heldCode{pendingCode: p}
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, earlier := range c.held {
		if earlier.connectionID == p.connectionID {
			c.drop(k)
		}
	}
	c.held[key] = h
	h.timer = time.AfterFunc(codeLife, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.drop(key)
	})
	return code, nil
}

// take returns what a code stands for and ends the code. The caller wipes the key. ok is false for an
// unknown or used code and for one that is too old.
func (c *codeStore) take(code string, now time.Time) (p pendingCode, ok bool) {
	key := sha256.Sum256([]byte(code))
	c.mu.Lock()
	defer c.mu.Unlock()
	h := c.held[key]
	if h == nil {
		return pendingCode{}, false
	}
	if now.Sub(h.made) < codeLife {
		p, ok = h.pendingCode, true
	}
	c.drop(key)
	return p, ok
}

// drop wipes and removes a code, if it is still there. The caller holds mu.
func (c *codeStore) drop(key [32]byte) {
	if h := c.held[key]; h != nil {
		h.timer.Stop()
		clear(h.wrapKey[:])
		delete(c.held, key)
	}
}
