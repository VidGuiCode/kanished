package crypto

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestParseToken(t *testing.T) {
	k := testKey1()
	secret := seqBytes(0x40, 32)
	room1 := "AAAAAAAAAAAAAAAAAAAAAA"
	tok := Token{
		Kind:    "local",
		URL:     "https://board.example.com",
		RoomID:  room1,
		TokenID: "tokAAAAAAAA",
		Secret:  secret,
		Key:     k,
	}
	s := tok.String()
	if !strings.HasPrefix(s, "kan_local_") {
		t.Errorf("token does not start with kan_local_: %q…", s[:20])
	}
	// The JSON payload has the exact key order u, r, t, s, k and no spaces.
	body, err := DecodeB64U(strings.TrimPrefix(s, "kan_local_"))
	if err != nil {
		t.Fatal(err)
	}
	wantJSON := `{"u":"https://board.example.com","r":"` + room1 + `","t":"tokAAAAAAAA","s":"` + B64U(secret) + `","k":"` + B64U(k[:]) + `"}`
	if string(body) != wantJSON {
		t.Errorf("payload = %s, want %s", body, wantJSON)
	}
	for _, kind := range []string{"local", "web"} {
		t.Run(kind, func(t *testing.T) {
			tok.Kind = kind
			parsed, err := ParseToken(tok.String())
			if err != nil {
				t.Fatalf("ParseToken error: %v", err)
			}
			if parsed.Kind != kind || parsed.URL != tok.URL || parsed.RoomID != tok.RoomID ||
				parsed.TokenID != tok.TokenID || parsed.Key != k || string(parsed.Secret) != string(secret) {
				t.Errorf("parsed token mismatch: %+v", parsed)
			}
			if parsed.String() != tok.String() {
				t.Error("String() round trip mismatch")
			}
		})
	}
	// Host normalisation: uppercase host is lowercased.
	upper := Token{Kind: "web", URL: "https://BOARD.example.COM:8443", RoomID: room1, TokenID: "tokAAAAAAAA", Secret: secret, Key: k}
	parsed, err := ParseToken(upper.String())
	if err != nil {
		t.Fatal(err)
	}
	if parsed.URL != "https://board.example.com:8443" {
		t.Errorf("URL normalised to %q", parsed.URL)
	}
}

func TestParseTokenErrors(t *testing.T) {
	k := testKey1()
	secret := seqBytes(0x40, 32)
	room1 := "AAAAAAAAAAAAAAAAAAAAAA"
	tok := Token{Kind: "local", URL: "https://board.example.com", RoomID: room1, TokenID: "tokAAAAAAAA", Secret: secret, Key: k}
	good := tok.String()

	payload := func(mod func(map[string]any)) string {
		m := map[string]any{"u": "https://board.example.com", "r": room1, "t": "tokAAAAAAAA", "s": B64U(secret), "k": B64U(k[:])}
		mod(m)
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return "kan_local_" + B64U(b)
	}
	inputs := []string{
		strings.Replace(good, "kan_local_", "kan_x_", 1),                             // prefix kan_x_
		strings.TrimPrefix(good, "kan_local_"),                                       // no prefix
		"kan_local_!!!",                                                              // body not base64url
		"kan_local_" + B64U([]byte("[1,2]")),                                         // body is a JSON array
		"kan_local_" + B64U([]byte("not json")),                                      // body is not JSON
		payload(func(m map[string]any) { delete(m, "k") }),                           // missing k
		payload(func(m map[string]any) { m["x"] = "1" }),                             // extra key x
		payload(func(m map[string]any) { m["U"] = m["u"]; delete(m, "u") }),          // key U instead of u
		payload(func(m map[string]any) { m["t"] = 42 }),                              // t is a number
		payload(func(m map[string]any) { m["u"] = "https://board.example.com/" }),    // url with trailing slash
		payload(func(m map[string]any) { m["u"] = "https://board.example.com/mcp" }), // url with path
		payload(func(m map[string]any) { m["r"] = "short" }),                         // bad room id
		payload(func(m map[string]any) { m["t"] = "tokAAAAAAA" }),                    // token id of 10 chars
		payload(func(m map[string]any) { m["s"] = B64U(seqBytes(0, 31)) }),           // secret of 31 bytes
		"",                                     // empty string
		"kan_web_" + strings.Repeat("A", 2100), // longer than 2048 chars
	}
	for _, in := range inputs {
		if _, err := ParseToken(in); !errors.Is(err, ErrBadToken) {
			t.Errorf("ParseToken(%q…) error = %v, want ErrBadToken", in[:min(60, len(in))], err)
		}
	}
}

// TestErrorsNeverContainInput checks that no error message leaks the offending input (AGENTS.md
// rule 10): no full input and no 8-character substring of it.
func TestErrorsNeverContainInput(t *testing.T) {
	k := testKey1()
	secret := seqBytes(0x40, 32)
	room1 := "AAAAAAAAAAAAAAAAAAAAAA"
	blob, err := Seal(k, room1, PurposeEvent, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	link := "https://board.example.com/r/" + room1 + "#k=" + B64U(k[:]) + "&t=" + B64U(secret)
	token := Token{Kind: "web", URL: "https://board.example.com", RoomID: room1, TokenID: "tokAAAAAAAA", Secret: secret, Key: k}.String()

	inputs := map[string]func(string) error{
		"blob":  func(s string) error { _, err := Open(k, room1, PurposeEvent, s); return err },
		"link":  func(s string) error { _, err := ParseLink(s); return err },
		"token": func(s string) error { _, err := ParseToken(s); return err },
	}
	bad := map[string][]string{
		"blob":  {"", "+" + blob[1:], B64U([]byte{0x02}), link, token},
		"link":  {link + "&x=1", "ftp://h/r/" + room1 + "#k=a&t=b", link[:len(link)-1]},
		"token": {token[:len(token)-1], "kan_x_" + token[8:], strings.Replace(token, "kan_web_", "kan_local_", 1) + "x"},
	}
	for kind, fn := range inputs {
		for _, in := range bad[kind] {
			err := fn(in)
			if err == nil {
				t.Errorf("%s: no error for input", kind)
				continue
			}
			msg := err.Error()
			if in != "" && strings.Contains(msg, in) {
				t.Errorf("%s error %q contains the full input", kind, msg)
			}
			for i := 0; i+8 <= len(in); i++ {
				if strings.Contains(msg, in[i:i+8]) {
					t.Errorf("%s error %q contains input substring %q", kind, msg, in[i:i+8])
				}
			}
		}
	}
}
