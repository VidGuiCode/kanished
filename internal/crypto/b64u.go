package crypto

import (
	"encoding/base64"
	"strings"
)

// B64U encodes b as base64url without padding (RFC 4648 §5), the encoding of PROTOCOL.md §1.
func B64U(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// DecodeB64U decodes s, which must be base64url without padding. Any character outside the
// alphabet (also '=', '+', '/', spaces and newlines) and any non-canonical trailing bits fail with
// ErrBadB64U. The empty string decodes to an empty slice without error.
func DecodeB64U(s string) ([]byte, error) {
	// Go's decoder refuses every other character by itself, but it skips these two. A look at each
	// character of a snapshot here would take longer than decrypting it.
	if strings.IndexByte(s, '\n') >= 0 || strings.IndexByte(s, '\r') >= 0 {
		return nil, ErrBadB64U
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, ErrBadB64U
	}
	return b, nil
}
