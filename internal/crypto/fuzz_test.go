package crypto

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Seed loading (P1-14): the fuzz targets start from the shared vectors in testdata/vectors so the
// fuzzer begins at valid inputs; plain `go test` runs every seed as a regular test (check.sh).

// vectorCrypto is the part of testdata/vectors/crypto.json the seeds need.
type vectorCrypto struct {
	Seal []struct {
		Key     string `json:"key"`
		RoomID  string `json:"roomId"`
		Purpose string `json:"purpose"`
		Blob    string `json:"blob"`
	} `json:"seal"`
	OpenErrors []struct {
		Key     string `json:"key"`
		RoomID  string `json:"roomId"`
		Purpose string `json:"purpose"`
		Blob    string `json:"blob"`
	} `json:"openErrors"`
	Links []struct {
		Input string `json:"input"`
	} `json:"links"`
	LinkErrors []struct {
		Input string `json:"input"`
	} `json:"linkErrors"`
	Tokens []struct {
		Input string `json:"input"`
	} `json:"tokens"`
	TokenErrors []struct {
		Input string `json:"input"`
	} `json:"tokenErrors"`
}

func loadCryptoVectors(tb testing.TB) vectorCrypto {
	tb.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "vectors", "crypto.json"))
	if err != nil {
		tb.Fatal(err)
	}
	var v vectorCrypto
	if err := json.Unmarshal(raw, &v); err != nil {
		tb.Fatal(err)
	}
	return v
}

// seedKey decodes a vector's base64url (unpadded) 32-byte key.
func seedKey(tb testing.TB, b64 string) []byte {
	tb.Helper()
	k, err := base64.RawURLEncoding.DecodeString(b64)
	if err != nil || len(k) != 32 {
		tb.Fatalf("bad seed key %q: %v", b64, err)
	}
	return k
}

// FuzzOpen fuzzes Open (PROTOCOL.md §3): never panics; an error is exactly one of the sentinels;
// a success re-seals and re-opens to the same plaintext.
func FuzzOpen(f *testing.F) {
	v := loadCryptoVectors(f)
	for _, s := range v.Seal {
		f.Add(seedKey(f, s.Key), s.RoomID, s.Purpose, s.Blob)
	}
	for _, e := range v.OpenErrors {
		f.Add(seedKey(f, e.Key), e.RoomID, e.Purpose, e.Blob)
	}
	f.Add([]byte{}, "", "", "")
	f.Fuzz(func(t *testing.T, key []byte, roomID, purpose, blob string) {
		var k Key
		copy(k[:], key) // any length: Open only uses it as 32 bytes; short keys zero-pad
		pt, err := Open(k, roomID, purpose, blob)
		if err != nil {
			if !errors.Is(err, ErrBadPurpose) && !errors.Is(err, ErrBadRoomID) &&
				!errors.Is(err, ErrBadBlob) && !errors.Is(err, ErrUnsupportedVersion) &&
				!errors.Is(err, ErrDecrypt) {
				t.Fatalf("Open(roomID=%q, purpose=%q, blob=%q…) returned unexpected error %v", roomID, purpose, blob[:min(len(blob), 40)], err)
			}
			return
		}
		blob2, err := Seal(k, roomID, purpose, pt)
		if err != nil {
			t.Fatalf("Seal after successful Open: %v", err)
		}
		pt2, err := Open(k, roomID, purpose, blob2)
		if err != nil {
			t.Fatalf("re-Open of re-Sealed plaintext: %v", err)
		}
		if string(pt2) != string(pt) {
			t.Fatal("round trip changed the plaintext")
		}
	})
}

// FuzzParseLink fuzzes ParseLink (PROTOCOL.md §2): never panics; an error is ErrBadLink; a success
// is stable under String() → ParseLink → String(), has a lowercase host and 32-byte key/secret.
func FuzzParseLink(f *testing.F) {
	v := loadCryptoVectors(f)
	for _, l := range v.Links {
		f.Add(l.Input)
	}
	for _, e := range v.LinkErrors {
		f.Add(e.Input)
	}
	f.Add("")
	f.Fuzz(func(t *testing.T, s string) {
		l, err := ParseLink(s)
		if err != nil {
			if !errors.Is(err, ErrBadLink) {
				t.Fatalf("ParseLink(%q) returned unexpected error %v", s[:min(len(s), 60)], err)
			}
			return
		}
		if l.Host != asciiLower(l.Host) {
			t.Fatalf("host not lowercase: %q", l.Host)
		}
		if len(l.Key) != 32 || len(l.Secret) != 32 {
			t.Fatalf("key/secret length: %d/%d", len(l.Key), len(l.Secret))
		}
		l2, err := ParseLink(l.String())
		if err != nil {
			// Never print the link itself: it carries the key and secret.
			t.Fatalf("ParseLink(String()) failed for room %q: %v", l.RoomID, err)
		}
		if l2.String() != l.String() || l2.Host != l.Host || l2.RoomID != l.RoomID {
			t.Fatalf("String() not stable for room %q (host %q vs %q)", l.RoomID, l.Host, l2.Host)
		}
		if !strings.Contains(l.String(), "/r/"+l.RoomID+"#k=") {
			t.Fatalf("formatted link lost the shape for room %q", l.RoomID)
		}
	})
}

// FuzzParseToken fuzzes ParseToken (PROTOCOL.md §9): never panics; an error is ErrBadToken; a
// success is stable under String() → ParseToken and has kind local or web.
func FuzzParseToken(f *testing.F) {
	v := loadCryptoVectors(f)
	for _, tk := range v.Tokens {
		f.Add(tk.Input)
	}
	for _, e := range v.TokenErrors {
		f.Add(e.Input)
	}
	f.Add("")
	f.Fuzz(func(t *testing.T, s string) {
		tok, err := ParseToken(s)
		if err != nil {
			if !errors.Is(err, ErrBadToken) {
				t.Fatalf("ParseToken(%q) returned unexpected error %v", s[:min(len(s), 60)], err)
			}
			return
		}
		if tok.Kind != "local" && tok.Kind != "web" {
			t.Fatalf("kind %q", tok.Kind)
		}
		tok2, err := ParseToken(tok.String())
		if err != nil || tok2.String() != tok.String() {
			// Never print the token itself: it carries the secret and the room key.
			t.Fatalf("String() not stable for %s token of room %q (%v)", tok.Kind, tok.RoomID, err)
		}
	})
}

// FuzzParseAIToken fuzzes ParseAIToken (PROTOCOL.md §9.2): never panics; an error is ErrBadToken; a
// success is written back as exactly the same 50 characters.
func FuzzParseAIToken(f *testing.F) {
	v := loadAIVectors(f)
	for _, c := range v.AITokens {
		f.Add(c.Input)
	}
	for _, c := range v.AITokenErrors {
		f.Add(c.Input)
	}
	f.Fuzz(func(t *testing.T, s string) {
		tok, err := ParseAIToken(s)
		if err != nil {
			if !errors.Is(err, ErrBadToken) {
				t.Fatalf("unexpected error %v", err)
			}
			return
		}
		if tok.String() != s || len(s) != 50 {
			t.Fatal("an accepted token has a second form")
		}
	})
}

// FuzzParseCode fuzzes ParseCode (PROTOCOL.md §9.3): never panics; an error is ErrBadCode; a success
// is stable under String() → ParseCode.
func FuzzParseCode(f *testing.F) {
	v := loadAIVectors(f)
	for _, c := range v.Codes {
		f.Add(c.Input)
	}
	for _, c := range v.CodeErrors {
		f.Add(c.Input)
	}
	f.Fuzz(func(t *testing.T, s string) {
		code, err := ParseCode(s)
		if err != nil {
			if !errors.Is(err, ErrBadCode) {
				t.Fatalf("unexpected error %v", err)
			}
			return
		}
		shown := code.String()
		if back, err := ParseCode(shown); err != nil || back != code {
			t.Fatalf("String() is not stable: %v", err)
		}
		if len(shown) != 34 || strings.Count(shown, "-") != 6 {
			t.Fatal("the shown form is not 7 groups of 4 characters")
		}
	})
}
