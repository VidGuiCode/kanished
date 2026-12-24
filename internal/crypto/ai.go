package crypto

import (
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"log/slog"
	"strings"
)

// Secrets of an AI connection (PROTOCOL.md §9.2). The salt and the info texts are fixed strings of
// the protocol.
const (
	aiSalt       = "kanished ai v1"
	aiInfoManage = "manage"
	aiInfoOwner  = "owner"
	aiInfoWrap   = "wrap"

	aiTokenPrefix = "kan_ai_"
	// aiTokenLen is the length of every AI token string: the prefix and 43 base64url characters.
	aiTokenLen = len(aiTokenPrefix) + 43
)

// AIToken is the call token T of an AI connection (PROTOCOL.md §9.2): the 32 random bytes an AI app
// sends to /mcp. It names no server, room or key.
type AIToken [32]byte

// NewAIToken returns a fresh random call token.
func NewAIToken() (AIToken, error) {
	var t AIToken
	if _, err := rand.Read(t[:]); err != nil {
		return AIToken{}, fmt.Errorf("read random: %w", err)
	}
	return t, nil
}

// ParseAIToken parses an AI token string "kan_ai_<b64u(T)>", exactly 50 characters. Every failure
// returns ErrBadToken; the error never contains the input.
func ParseAIToken(s string) (AIToken, error) {
	if len(s) != aiTokenLen || !strings.HasPrefix(s, aiTokenPrefix) {
		return AIToken{}, ErrBadToken
	}
	b, err := DecodeB64U(s[len(aiTokenPrefix):])
	defer clear(b)
	if err != nil || len(b) != len(AIToken{}) {
		return AIToken{}, ErrBadToken
	}
	return AIToken(b), nil
}

// String formats the token as ParseAIToken reads it.
func (t AIToken) String() string { return aiTokenPrefix + B64U(t[:]) }

// Hash returns the form of the token that the server stores: the hash of its 32 bytes.
func (t AIToken) Hash() string { return HashSecret(t[:]) }

// WrapKey derives W, the key that opens the wrapped list key.
func (t AIToken) WrapKey() (Key, error) { return deriveKey(t[:], aiSalt, aiInfoWrap) }

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (t AIToken) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// ManageSecret is the manage secret X of an AI connection (PROTOCOL.md §9.2). Only browsers hold it.
type ManageSecret [32]byte

// Auth derives the bearer secret of /api/v1/ai-connection. The server stores its hash.
func (x ManageSecret) Auth() ([]byte, error) { return derive32(x[:], aiSalt, aiInfoManage) }

// OwnerKey derives M, the key that opens the owner's copy of the list key.
func (x ManageSecret) OwnerKey() (Key, error) { return deriveKey(x[:], aiSalt, aiInfoOwner) }

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (x ManageSecret) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// ValidConnectionID reports whether s is the id of an AI connection: 16 bytes in base64url, the
// form of a room id.
func ValidConnectionID(s string) bool { return ValidRoomID(s) }

// SealListKey encrypts the list key of an AI connection under k, with purpose PurposeAIKey
// (k = the wrap key W) or PurposeAIOwnerKey (k = the owner key M).
func SealListKey(k Key, connectionID, purpose string, listKey Key) (string, error) {
	if !listKeyPurpose(purpose) {
		return "", ErrBadPurpose
	}
	return Seal(k, connectionID, purpose, listKey[:])
}

// OpenListKey opens a blob made by SealListKey. Its errors are those of Open, and ErrBadKey when the
// blob holds anything but 32 bytes.
func OpenListKey(k Key, connectionID, purpose, blob string) (Key, error) {
	if !listKeyPurpose(purpose) {
		return Key{}, ErrBadPurpose
	}
	b, err := Open(k, connectionID, purpose, blob)
	if err != nil {
		return Key{}, err
	}
	defer clear(b)
	return KeyFromBytes(b)
}

// listKeyPurpose reports whether a blob of purpose p holds a list key.
func listKeyPurpose(p string) bool { return p == PurposeAIKey || p == PurposeAIOwnerKey }

// derive32 is HKDF-SHA256 with 32 bytes of output.
func derive32(secret []byte, salt, info string) ([]byte, error) {
	out, err := hkdf.Key(sha256.New, secret, []byte(salt), info, 32)
	if err != nil {
		return nil, fmt.Errorf("derive secret: %w", err)
	}
	return out, nil
}

// deriveKey is derive32 for a value that is used as an encryption key.
func deriveKey(secret []byte, salt, info string) (Key, error) {
	b, err := derive32(secret, salt, info)
	if err != nil {
		return Key{}, err
	}
	defer clear(b)
	return KeyFromBytes(b)
}
