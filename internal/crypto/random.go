package crypto

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
)

// Key is a 256-bit room key (PROTOCOL.md §2).
type Key [32]byte

// NewKey returns a fresh random room key.
func NewKey() (Key, error) {
	var k Key
	if _, err := rand.Read(k[:]); err != nil {
		return Key{}, fmt.Errorf("read random: %w", err)
	}
	return k, nil
}

// NewSecret returns a fresh random 32-byte access secret (PROTOCOL.md §2).
func NewSecret() ([]byte, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return nil, fmt.Errorf("read random: %w", err)
	}
	return b, nil
}

// NewID returns a random id: n random bytes encoded as base64url. n must be 8 (member, column,
// card, … ids, 11 characters) or 16 (room and event ids, 22 characters).
func NewID(n int) (string, error) {
	if n != 8 && n != 16 {
		return "", errors.New("invalid id length")
	}
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("read random: %w", err)
	}
	return B64U(b), nil
}

// KeyFromBytes converts a 32-byte slice into a Key, or returns ErrBadKey.
func KeyFromBytes(b []byte) (Key, error) {
	if len(b) != 32 {
		return Key{}, ErrBadKey
	}
	var k Key
	copy(k[:], b)
	return k, nil
}

// HashSecret returns the lowercase hex SHA-256 of a secret, the form the server stores
// (PROTOCOL.md §2). The secret itself is never logged or returned.
func HashSecret(secret []byte) string {
	sum := sha256.Sum256(secret)
	return hex.EncodeToString(sum[:])
}

// ValidRoomID reports whether s is a room id: exactly 22 base64url characters encoding 16 bytes
// (PROTOCOL.md §1).
func ValidRoomID(s string) bool {
	if len(s) != 22 {
		return false
	}
	b, err := DecodeB64U(s)
	return err == nil && len(b) == 16
}

// ValidTokenID reports whether s has the form of a token id (PROTOCOL.md §1).
func ValidTokenID(s string) bool { return validShortID(s) }

// validShortID reports whether s is an 11-character base64url id (token ids, PROTOCOL.md §1).
func validShortID(s string) bool {
	if len(s) != 11 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !('A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (k Key) LogValue() slog.Value { return slog.StringValue("[redacted]") }
