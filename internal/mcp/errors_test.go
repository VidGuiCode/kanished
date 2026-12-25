package mcp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/logging"
)

func TestClientError(t *testing.T) {
	cases := []struct {
		name string
		in   error
		want string
	}{
		{"tool error unchanged", ErrTokenInvalid, "This token is not valid anymore: it was revoked, or the room was burned or has expired."},
		{"wrapped tool error", fmt.Errorf("load: %w", ErrWrongKey), "This token's key does not match this room."},
		{"rate limit", &APIError{Status: 429, Code: "rate_limited", Message: "Too many requests.", RetryAfter: 12}, "Rate limit reached. Try again in 12 seconds."},
		{"room full", &APIError{Status: 507, Code: "room_full", Message: "x"}, "The room has reached its size limit. No more changes can be saved."},
		{"storage full", fmt.Errorf("append: %w", &APIError{Status: 507, Code: "storage_full", Message: "x"}), "The server's storage is full. No changes can be saved right now."},
		{"unknown storage refusal", &APIError{Status: 507, Code: "bad_response"}, "There is not enough storage to save this change."},
		{"rate limit without JSON", &APIError{Status: 429, Code: "bad_response"}, "Rate limit reached. Try again in 5 seconds."},
		{"token limit", &APIError{Status: 403, Code: "token_limit_reached"}, "This room has too many API tokens."},
		{"room limit", &APIError{Status: 403, Code: "room_limit_reached"}, "This server has reached its room limit."},
		{"forbidden passes the message", &APIError{Status: 403, Code: "forbidden", Message: "Only the owner can do this."}, "The Kanished server refused the request: Only the owner can do this."},
		{"deadline", fmt.Errorf("get events: %w", context.DeadlineExceeded), "The Kanished server did not answer in time. Try again."},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var buf bytes.Buffer
			got := clientError(c.in, logging.New(&buf, "debug"))
			var te *ToolError
			if !errors.As(got, &te) || got.Error() != c.want {
				t.Fatalf("got %q, want %q", got, c.want)
			}
			if buf.Len() != 0 {
				t.Fatalf("an expected error was logged: %s", buf.String())
			}
		})
	}
	t.Run("plain error is generic and logged redacted", func(t *testing.T) {
		var buf bytes.Buffer
		secret := "kan_web_x1Yz9AbCdEfSecret"
		got := clientError(errors.New("dial: token "+secret), logging.New(&buf, "debug"))
		if got.Error() != "Could not reach the Kanished server. Try again." {
			t.Fatalf("got %q", got)
		}
		lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
		if len(lines) != 1 || !strings.Contains(lines[0], "room client error") {
			t.Fatalf("want one warn line, got %q", buf.String())
		}
		if strings.Contains(buf.String(), secret) || strings.Contains(buf.String(), "kan_web_x") {
			t.Fatalf("the token reached the log: %s", buf.String())
		}
	})
	t.Run("nil logger", func(t *testing.T) {
		if got := clientError(errors.New("boom"), nil); got.Error() != "Could not reach the Kanished server. Try again." {
			t.Fatalf("got %q", got)
		}
	})
}

func TestAPIErrorText(t *testing.T) {
	e := &APIError{Status: 404, Code: "room_not_found", Message: "Room not found."}
	if got := e.Error(); got != "kanished api: 404 room_not_found: Room not found." {
		t.Fatalf("got %q", got)
	}
}

func TestSentenceHelpers(t *testing.T) {
	if got := errReadOnly(false).Error(); got != "This token is read-only. Its rights cannot be changed: a person who can edit this board can create a new token with Read and edit in Kanished, under Room > API tokens." {
		t.Errorf("read-only: %q", got)
	}
	if got := errReadOnly(true).Error(); got != "This token is read-only. The owner of this board can give this AI app the right to edit in Kanished, under Room > API tokens." {
		t.Errorf("read-only for a web AI app: %q", got)
	}
	if got := errCardNotFound("zzz").Error(); got != "Card zzz not found. Use get_board to see card ids." {
		t.Errorf("card: %q", got)
	}
	if got := errMissing("cardId").Error(); got != "cardId is required." {
		t.Errorf("missing: %q", got)
	}
	if got := errColumnAmbiguous("Doing", []string{"colA0000001", "colB0000001"}).Error(); got != `More than one column is named "Doing"; use a column id: colA0000001, colB0000001.` {
		t.Errorf("ambiguous: %q", got)
	}
}
