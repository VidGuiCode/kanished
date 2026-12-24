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
			"token of an AI connection",
			"token kan_ai_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8 was used",
			"token [redacted] was used",
		},
		{
			"tokens of an app that signed in",
			"kan_oa_AAECAwQFBgcICQoLDA0ODwAcjJys and kan_or_AAECAwQFBgcICQoLDA0ODwAdzd3t_g4e",
			"[redacted] and [redacted]",
		},
		{
			"link with a personal code",
			"see https://board.example.com/my-boards#c=208H44RM2MB1E60S38DHR78Y3WYP for details",
			"see https://board.example.com/my-boards#[redacted] for details",
		},
		{
			"personal code without a host",
			"open /my-boards#c=208H44RM2MB1E60S38DHR78Y3WYP failed",
			"open /my-boards#[redacted] failed",
		},
		{
			"personal code with an escaped hash",
			"/my-boards%23c=208H44RM and /my-boards%2523C%253D208H44RM",
			"/my-boards%23[redacted] and /my-boards%2523[redacted]",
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

func TestPathPersonalCode(t *testing.T) {
	const code, shown = "208H44RM2MB1E60S38DHR78Y3WYP", "208H-44RM-2MB1-E60S-38DH-R78Y-3WYP"
	const spaced = "208H 44RM 2MB1 E60S 38DH R78Y 3WYP"
	for _, p := range []string{
		"/my-boards", "/my-boards/", "/my-boards#c=" + code, "/my-boards%23c=" + code, "/my-boards%2523c%253D" + shown,
		"/my-boards/" + shown, "/my-boards" + code, "/My-Boards/" + code, "/my-boards\x00" + code,
	} {
		if got := Path(p); got != "/my-boards" {
			t.Errorf("Path(%q) = %q, want /my-boards", p, got)
		}
	}
	for _, p := range []string{
		"/x/c=" + code, "/r/abc#c=" + code, "/r/abc%23c=" + shown, "/r/abc%2523C%253D" + code, "/x?c=" + shown,
		"/r/abc#c=" + spaced, "/r/abc%23c=" + spaced, "/x/my-boards#c= " + spaced, "/x/c=" + spaced,
		"/mcp/kan_ai_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
	} {
		got := Path(p)
		for _, part := range []string{code[:8], shown[:9], "AAECAwQF", "44RM", "3WYP"} {
			if strings.Contains(got, part) {
				t.Errorf("Path(%q) = %q keeps a secret", p, got)
			}
		}
	}
	// The routes that serve the lists stay readable, and so does a path with c, k or t in a word.
	for _, p := range []string{"/api/v1/my-boards", "/api/v1/my-boards/code", "/api/v1/ai-connection/token", "/mcp", "/my-board", "/abc=1"} {
		if got := Path(p); got != p {
			t.Errorf("Path(%q) = %q, want it unchanged", p, got)
		}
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
		"structs", []holder{{"x"}},
		"structPtrs", []*holder{{"x"}},
		"strings", []string{"a", "b"},
		"count", 42,
		// A nil pointer and a nil value hold nothing, so they stay as they are.
		"nilPtr", (*holder)(nil),
		"nilValue", nil,
	)
	out := buf.String()
	if got := strings.Count(out, "[redacted]"); got != 6 {
		t.Errorf("redacted attributes = %d, want 6: %s", got, out)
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

func TestJSONHandlerRedactsNestedBytesAndStructs(t *testing.T) {
	type secret [4]byte
	type board struct{ Name string }
	type endless []endless
	b := board{"NAME"}
	for name, v := range map[string]any{
		"list of byte arrays":         []secret{{1, 2, 3, 4}},
		"list of pointers to them":    []*secret{{1, 2, 3, 4}},
		"list of byte slices":         [][]byte{{1, 2, 3}},
		"map of byte arrays":          map[string]secret{"a": {1, 2, 3, 4}},
		"map of structs":              map[string]board{"a": b},
		"map of lists of structs":     map[string][]board{"a": {b}},
		"list of lists of structs":    [][]board{{b}},
		"list of any":                 []any{b},
		"map of any":                  map[string]any{"a": b},
		"pointer to a list of arrays": &[]secret{{1, 2, 3, 4}},
		"endless type":                endless{nil},
	} {
		var buf bytes.Buffer
		New(&buf, "info").Info("value", "v", v)
		if !strings.Contains(buf.String(), `"v":"[redacted]"`) {
			t.Errorf("%s is logged: %s", name, buf.String())
		}
	}
	for want, v := range map[string]any{
		`"v":{"a":["b"]}`: map[string][]string{"a": {"b"}},
		`"v":[[1],[2]]`:   [][]int{{1}, {2}},
		`"v":7`:           uint8(7),
	} {
		var buf bytes.Buffer
		New(&buf, "info").Info("value", "v", v)
		if !strings.Contains(buf.String(), want) {
			t.Errorf("log line does not contain %s: %s", want, buf.String())
		}
	}
}
