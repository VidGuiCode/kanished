package crypto

import (
	"crypto/sha256"
	"log/slog"
	"strings"
)

// The personal code (PROTOCOL.md §9.3): 128 random bits and 12 check bits as 28 characters.
const (
	codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // Crockford base32: no I, L, O, U
	codeSalt     = "kanished code v1"
	codeInfoAuth = "auth"
	codeInfoKey  = "key"
	codeLen      = 28
	codeGroup    = 4
)

// Code is the secret P of a personal code. The server never sees one; Go reads and writes it to
// prove that both languages do it the same way.
type Code [16]byte

// ParseCode reads a personal code as a person may type it: any case, O for 0, I and L for 1, spaces
// and "-" anywhere. Anything else, another length or wrong check bits returns ErrBadCode; the error
// never contains the input.
func ParseCode(s string) (Code, error) {
	digits := make([]byte, 0, codeLen)
	for i := 0; i < len(s); i++ {
		if s[i] == ' ' || s[i] == '-' {
			continue
		}
		v := codeDigit(s[i])
		if v < 0 || len(digits) == codeLen {
			return Code{}, ErrBadCode
		}
		digits = append(digits, byte(v))
	}
	if len(digits) != codeLen {
		return Code{}, ErrBadCode
	}
	// 140 bits: 128 of the secret, then 12 check bits.
	var c Code
	var acc uint32
	var bits, n int
	for _, d := range digits {
		acc = acc<<5 | uint32(d)
		bits += 5
		if bits >= 8 && n < len(c) {
			bits -= 8
			c[n] = byte(acc >> bits)
			n++
		}
	}
	if acc&0xfff != c.check() {
		return Code{}, ErrBadCode
	}
	return c, nil
}

// codeDigit returns the value of one character of a code, or -1.
func codeDigit(c byte) int {
	if 'a' <= c && c <= 'z' {
		c -= 'a' - 'A'
	}
	switch c {
	case 'O':
		c = '0'
	case 'I', 'L':
		c = '1'
	}
	return strings.IndexByte(codeAlphabet, c)
}

// check returns the 12 check bits: the first 12 bits of SHA-256("kanished code v1" || P).
func (c Code) check() uint32 {
	sum := sha256.Sum256(append([]byte(codeSalt), c[:]...))
	return uint32(sum[0])<<4 | uint32(sum[1])>>4
}

// String formats the code as it is shown: 7 groups of 4 characters joined by "-".
func (c Code) String() string {
	check := c.check()
	var b strings.Builder
	var acc uint32
	var bits, n int
	put := func(v uint32, width int) {
		acc = acc<<width | v
		for bits += width; bits >= 5; n++ {
			bits -= 5
			if n > 0 && n%codeGroup == 0 {
				b.WriteByte('-')
			}
			b.WriteByte(codeAlphabet[acc>>bits&31])
		}
	}
	for _, v := range c {
		put(uint32(v), 8)
	}
	put(check, 12)
	return b.String()
}

// Auth derives the bearer secret of /api/v1/my-boards. The server stores its hash.
func (c Code) Auth() ([]byte, error) { return derive32(c[:], codeSalt, codeInfoAuth) }

// ListKey derives the key of the person's list of boards.
func (c Code) ListKey() (Key, error) { return deriveKey(c[:], codeSalt, codeInfoKey) }

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (c Code) LogValue() slog.Value { return slog.StringValue("[redacted]") }
