package crypto

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
)

func TestLogValueRedacted(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))

	k := Key{}
	for i := range k {
		k[i] = byte(i + 1)
	}
	secret := make([]byte, 32)
	for i := range secret {
		secret[i] = byte(i + 40)
	}
	link := Link{Host: "https://board.example.com", RoomID: "AAAAAAAAAAAAAAAAAAAAAA", Key: k, Secret: secret}
	tok := Token{Kind: "local", URL: "https://board.example.com", RoomID: link.RoomID, TokenID: "abcdefghijk", Secret: secret, Key: k}

	log.Info("values", "key", k, "link", link, "linkPtr", &link, "token", tok)

	out := buf.String()
	if got := strings.Count(out, "[redacted]"); got != 4 {
		t.Errorf("redacted attributes = %d, want 4: %s", got, out)
	}
	for _, text := range []string{B64U(k[:]), B64U(secret)} {
		if strings.Contains(out, text) {
			t.Errorf("log line contains %q: %s", text, out)
		}
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatalf("log line is not JSON: %v: %s", err, out)
	}
}
