package mcp

import (
	"context"
	"fmt"
	"sync/atomic"
)

// One read tool can fetch room info, a snapshot and several event pages.
// Share a single retry across those requests. A write tool also loads the
// board first, so the HTTP method alone cannot decide whether to retry.
type readRetryKey struct{}

func readToolContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, readRetryKey{}, new(atomic.Bool))
}

// TakeReadRetry reserves the read tool's single retry after a rate limit.
// A write tool or a call outside a read tool has no such allowance.
func TakeReadRetry(ctx context.Context) bool {
	used, _ := ctx.Value(readRetryKey{}).(*atomic.Bool)
	return used != nil && used.CompareAndSwap(false, true)
}

// RateLimitMessage gives the agent the wait in seconds, defaulting to five
// when the server provided no usable delay.
func RateLimitMessage(seconds int) string {
	if seconds <= 0 {
		seconds = 5
	}
	return fmt.Sprintf("Rate limit reached. Try again in %d seconds.", seconds)
}

// LimitMessage returns the tool text for a server limit code (PROTOCOL.md section 10).
// Server limits apply to the encrypted event log, so archiving cards cannot free space.
func LimitMessage(code string) (string, bool) {
	switch code {
	case "room_full":
		return "The room has reached its size limit. No more changes can be saved.", true
	case "storage_full":
		return "The server's storage is full. No changes can be saved right now.", true
	case "token_limit_reached":
		return "This room has too many API tokens.", true
	case "room_limit_reached":
		return "This server has reached its room limit.", true
	case "rate_limited":
		return RateLimitMessage(0), true
	default:
		return "", false
	}
}
