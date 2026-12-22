package logging

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRedact(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			"url with fragment",
			"see https://board.example.com/r/abc123#k=roomkey&t=accesstoken for details",
			"see https://board.example.com/r/abc123#[redacted] for details",
		},
		{
			"authorization bearer",
			"Authorization: Bearer abcdef123456",
			"Authorization: Bearer [redacted]",
		},
		{
			"authorization plain",
			"Authorization: tokenvalue",
			"Authorization: [redacted]",
		},
		{
			"web token",
			"token kan_web_abc123-DEF_456 was used",
			"token [redacted] was used",
		},
		{
			"local token",
			"kan_local_Xy9-z was passed",
			"[redacted] was passed",
		},
		{
			"link without a host",
			"open /r/abc123#k=roomkey&t=accesstoken failed",
			"open /r/abc123#[redacted] failed",
		},
		{
			"link with an escaped hash",
			"/r/abc123%23k=roomkey&t=accesstoken and /r/abc123%2523k%253Droomkey",
			"/r/abc123%23[redacted] and /r/abc123%2523[redacted]",
		},
		{
			"nothing to redact",
			"GET /healthz 200 3ms",
			"GET /healthz 200 3ms",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := Redact(c.in); got != c.want {
				t.Errorf("Redact(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

func TestPath(t *testing.T) {
	const id, key, secret = "oLSpip8r6fTKfm0qWD_4LQ", "JGvIb4N0YQX6W_9bklgSBxEUSFvrfoF6HSqXOGkvPSY", "MSxlppeGbLdOm9atvzjX0WQtqrezI-rkRbNdQBqwpio"
	for _, p := range []string{
		"/r/" + id + "#k=" + key + "&t=" + secret,
		"/r/" + id + "%23k=" + key + "&t=" + secret,
		"/r/" + id + "%2523k%253D" + key + "%2526t%253D" + secret,
		"/r/" + id + "?k=" + key + "&t=" + secret,
		"/r/" + id + "k=" + key + "/t=" + secret,
		"/r/" + id + "/" + key + "/" + secret,
		"/r/" + id + "/tokens#t=" + secret + "&k=" + key,
		strings.Repeat("/x", 95) + key,
	} {
		got := Path(p)
		if strings.Contains(got, key[:8]) || strings.Contains(got, secret[:8]) {
			t.Errorf("Path(%q) = %q keeps a secret", p, got)
		}
	}
	for _, p := range []string{"/", "/healthz", "/app.js", "/r/" + id + "/tokens", "/api/v1/rooms/" + id + "/tokens/AAAAAAAAAAA", "/api/v1/rooms/" + id + "/links/view"} {
		if got := Path(p); got != p {
			t.Errorf("Path(%q) = %q, want it unchanged", p, got)
		}
	}
	if got := Path("/" + strings.Repeat("\x01", 100_000)); len(got) > 210 || strings.ContainsRune(got, 1) {
		t.Errorf("a long path of control bytes is logged with %d bytes", len(got))
	}
}

func TestJSONHandlerRedactsStringAttrs(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, "info")
	log.Info("request", "url", "https://board.example.com/r/abc#k=supersecret", "token", "kan_web_zzz999", "status", 200)
	out := buf.String()
	if strings.Contains(out, "supersecret") || strings.Contains(out, "zzz999") {
		t.Errorf("log line contains a secret: %s", out)
	}
	if !strings.Contains(out, "[redacted]") {
		t.Errorf("log line does not contain the redaction placeholder: %s", out)
	}
	if !strings.Contains(out, `"status":200`) {
		t.Errorf("log line lost the non-string attribute: %s", out)
	}
	if !strings.HasPrefix(strings.TrimSpace(out), "{") {
		t.Errorf("log line is not JSON: %s", out)
	}
}

func TestJSONHandlerRedactsErrorAttrs(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, "info")
	log.Error("store error", "error",
		errors.New("open failed: kan_web_abc123, Authorization: Bearer xyz789, see https://h.example/r/AB#k=sec ret"))
	out := buf.String()
	for _, secret := range []string{"kan_web_abc123", "xyz789", "#k=sec"} {
		if strings.Contains(out, secret) {
			t.Errorf("log line contains %q: %s", secret, out)
		}
	}
	if !strings.Contains(out, "[redacted]") {
		t.Errorf("log line does not contain the redaction placeholder: %s", out)
	}
	// The error attribute becomes a redacted string; non-string attributes keep their types.
	log.Info("request", "status", 200, "duration", time.Second)
	out = buf.String()
	if !strings.Contains(out, `"status":200`) || !strings.Contains(out, `"duration":1000000000`) {
		t.Errorf("log line lost or retyped non-string attributes: %s", out)
	}
}

func TestNewLevels(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, "warn")
	log.Info("hidden")
	log.Warn("shown")
	out := buf.String()
	if strings.Contains(out, "hidden") {
		t.Errorf("info message logged at warn level: %s", out)
	}
	if !strings.Contains(out, "shown") {
		t.Errorf("warn message not logged: %s", out)
	}
}

func TestJSONHandlerRedactsBytesAndStructs(t *testing.T) {
	var buf bytes.Buffer
	log := New(&buf, "info")
	type holder struct{ S string }
	log.Info("values",
		"bytes", []byte{1, 2, 3},
		"array", [4]byte{1, 2, 3, 4},
		"struct", holder{"x"},
		"structPtr", &holder{"x"},
		"strings", []string{"a", "b"},
		"count", 42,
		// A nil pointer and a nil value hold nothing, so they stay as they are.
		"nilPtr", (*holder)(nil),
		"nilValue", nil,
	)
	out := buf.String()
	if got := strings.Count(out, "[redacted]"); got != 4 {
		t.Errorf("redacted attributes = %d, want 4: %s", got, out)
	}
	// AQID is the base64 of []byte{1,2,3}; no byte value may reach the line.
	if strings.Contains(out, "AQID") {
		t.Errorf("log line contains a byte value: %s", out)
	}
	// An ordinary slice and a number stay readable.
	if !strings.Contains(out, `["a","b"]`) {
		t.Errorf("log line lost the string slice: %s", out)
	}
	if !strings.Contains(out, `"count":42`) {
		t.Errorf("log line lost the number: %s", out)
	}
	// The nil entries are still logged, as null.
	if !strings.Contains(out, `"nilPtr":null`) || !strings.Contains(out, `"nilValue":null`) {
		t.Errorf("log line lost or redacted the nil attributes: %s", out)
	}
}
