package crypto

import "encoding/base64"

// B64U encodes b as base64url without padding (RFC 4648 §5), the encoding of PROTOCOL.md §1.
func B64U(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// DecodeB64U decodes s, which must be base64url without padding. Any character outside the
// alphabet (this also rejects '=', '+', '/', spaces and newlines, which Go's decoder would
// otherwise skip or accept) and any non-canonical trailing bits fail with ErrBadB64U. The empty
// string decodes to an empty slice without error.
func DecodeB64U(s string) ([]byte, error) {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !('A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_') {
			return nil, ErrBadB64U
		}
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, ErrBadB64U
	}
	return b, nil
}
