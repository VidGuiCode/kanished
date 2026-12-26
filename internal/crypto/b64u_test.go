package crypto

import (
	"crypto/rand"
	"errors"
	"strings"
	"testing"
)

func TestB64URoundTrip(t *testing.T) {
	for n := 0; n <= 40; n++ {
		b := make([]byte, n)
		for i := range b {
			b[i] = byte(i*7 + n)
		}
		s := B64U(b)
		if strings.ContainsAny(s, "=+/") {
			t.Fatalf("B64U(%d bytes) = %q contains =, + or /", n, s)
		}
		back, err := DecodeB64U(s)
		if err != nil {
			t.Fatalf("DecodeB64U(B64U(%d bytes)) error: %v", n, err)
		}
		if string(back) != string(b) {
			t.Fatalf("round trip of %d bytes failed", n)
		}
	}
}

func TestDecodeB64UErrors(t *testing.T) {
	inputs := []string{
		"Zg==",   // padding
		"Zm9v+",  // standard base64
		"Zm9v/",  // standard base64
		"Zm 9v",  // space
		"Zm9v\n", // newline (Go's decoder would skip it)
		"Zm9v\r", // carriage return
		"Zm9v\t", // tab
		"Z",      // length 1 mod 4
		"Zh",     // non-zero trailing bits
		"Zm9v=",  // padding at the end
		"\x00",   // control character
	}
	for _, in := range inputs {
		if _, err := DecodeB64U(in); !errors.Is(err, ErrBadB64U) {
			t.Errorf("DecodeB64U(%q) error = %v, want ErrBadB64U", in, err)
		}
	}
	// The empty string is valid and decodes to an empty slice.
	b, err := DecodeB64U("")
	if err != nil || len(b) != 0 {
		t.Errorf("DecodeB64U(\"\") = %v, %v, want empty slice, nil", b, err)
	}
}

// TestDecodeB64UAlphabet tries every byte at every place of a quad, and in a text longer than any that
// the decoder reads in one step: only the 64 characters of the alphabet are taken.
func TestDecodeB64UAlphabet(t *testing.T) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	for c := range 256 {
		for at := range 64 {
			s := []byte(strings.Repeat("A", 64))
			s[at] = byte(c)
			_, err := DecodeB64U(string(s))
			if want := strings.IndexByte(alphabet, byte(c)) >= 0; (err == nil) != want {
				t.Fatalf("byte %#x at %d: %v", c, at, err)
			}
		}
	}
}

// BenchmarkDecodeB64U reads a text of the size of a snapshot.
func BenchmarkDecodeB64U(b *testing.B) {
	raw := make([]byte, 256<<10)
	if _, err := rand.Read(raw); err != nil { // real text: a processor learns a pattern
		b.Fatal(err)
	}
	s := B64U(raw)
	b.SetBytes(int64(len(s)))
	for b.Loop() {
		if _, err := DecodeB64U(s); err != nil {
			b.Fatal(err)
		}
	}
}
