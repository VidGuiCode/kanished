package mcp

import "testing"

func TestLimitMessage(t *testing.T) {
	for _, tt := range []struct {
		code string
		text string
	}{
		{"room_full", "The room has reached its size limit. No more changes can be saved."},
		{"storage_full", "The server's storage is full. No changes can be saved right now."},
		{"token_limit_reached", "This room has too many API tokens."},
		{"room_limit_reached", "This server has reached its room limit."},
		{"rate_limited", "Rate limit reached. Try again in 5 seconds."},
		{"not_found", ""},
		{"", ""},
	} {
		t.Run(tt.code, func(t *testing.T) {
			got, ok := LimitMessage(tt.code)
			if got != tt.text || ok != (tt.text != "") {
				t.Fatalf("LimitMessage(%q) = %q, %t; want %q, %t", tt.code, got, ok, tt.text, tt.text != "")
			}
		})
	}
}

func TestRateLimitMessage(t *testing.T) {
	for _, tc := range []struct {
		seconds int
		want    string
	}{
		{-1, "Rate limit reached. Try again in 5 seconds."},
		{0, "Rate limit reached. Try again in 5 seconds."},
		{12, "Rate limit reached. Try again in 12 seconds."},
	} {
		if got := RateLimitMessage(tc.seconds); got != tc.want {
			t.Errorf("RateLimitMessage(%d) = %q, want %q", tc.seconds, got, tc.want)
		}
	}
}
