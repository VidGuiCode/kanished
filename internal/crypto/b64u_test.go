package crypto

import (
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
