package crypto

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"log/slog"
	"strings"
)

// The tokens of an AI app that signed in at an AI connection (PROTOCOL.md §12). Only the server makes and
// opens them. The sign-in key K that seals them is in the server's file, what they hold is with the app:
// neither side alone can open the list of the connection.
const (
	accessTokenPrefix  = "kan_oa_"
	refreshTokenPrefix = "kan_or_"
	connectionIDLen    = 22
	// accessTokenLen and refreshTokenLen are the lengths of the token strings: the prefix, the connection
	// id and a blob with 48 or 72 bytes of plaintext.
	accessTokenLen  = 132
	refreshTokenLen = 164
)

// OAuthToken is an access or a refresh token as the AI app sends it. It is not checked: only the key of
// the sign-in tells whether it is a real one.
type OAuthToken struct {
	ConnectionID string // not secret
	blob         string
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (t OAuthToken) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// ParseAccessToken reads the form of an access token "kan_oa_…". Every failure returns ErrBadToken; the
// error never contains the input.
func ParseAccessToken(s string) (OAuthToken, error) {
	return parseOAuthToken(s, accessTokenPrefix, accessTokenLen)
}

// ParseRefreshToken is ParseAccessToken for a refresh token "kan_or_…".
func ParseRefreshToken(s string) (OAuthToken, error) {
	return parseOAuthToken(s, refreshTokenPrefix, refreshTokenLen)
}

func parseOAuthToken(s, prefix string, length int) (OAuthToken, error) {
	text, found := strings.CutPrefix(s, prefix)
	if !found || len(s) != length || !ValidConnectionID(text[:connectionIDLen]) {
		return OAuthToken{}, ErrBadToken
	}
	return OAuthToken{ConnectionID: text[:connectionIDLen], blob: text[connectionIDLen:]}, nil
}

// AccessToken is what an access token holds.
type AccessToken struct {
	WrapKey Key   // W of the connection, never its call token T
	Step    int64 // the step of the pair it belongs to
	Expires int64 // server clock in milliseconds
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (a AccessToken) LogValue() slog.Value { return slog.StringValue("[redacted]") }

func (a AccessToken) bytes() []byte {
	b := append(make([]byte, 0, 48), a.WrapKey[:]...)
	b = binary.BigEndian.AppendUint64(b, uint64(a.Step))
	return binary.BigEndian.AppendUint64(b, uint64(a.Expires))
}

// Seal makes the token string with the sign-in key of the connection.
func (a AccessToken) Seal(signInKey Key, connectionID string) (string, error) {
	return sealOAuthToken(signInKey, connectionID, PurposeOAuthAccess, accessTokenPrefix, a.bytes())
}

// OpenAccessToken opens an access token with the sign-in key of its connection.
func OpenAccessToken(signInKey Key, t OAuthToken) (AccessToken, error) {
	b, err := openOAuthToken(signInKey, t, PurposeOAuthAccess, 48)
	if err != nil {
		return AccessToken{}, err
	}
	defer clear(b)
	return AccessToken{
		WrapKey: Key(b[:32]),
		Step:    int64(binary.BigEndian.Uint64(b[32:40])),
		Expires: int64(binary.BigEndian.Uint64(b[40:])),
	}, nil
}

// RefreshToken is what a refresh token holds.
type RefreshToken struct {
	WrapKey Key      // as in AccessToken
	Step    int64    // as in AccessToken
	Client  [32]byte // SHA-256 of the client id of the AI app
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (r RefreshToken) LogValue() slog.Value { return slog.StringValue("[redacted]") }

func (r RefreshToken) bytes() []byte {
	b := append(make([]byte, 0, 72), r.WrapKey[:]...)
	b = binary.BigEndian.AppendUint64(b, uint64(r.Step))
	return append(b, r.Client[:]...)
}

// Seal makes the token string with the sign-in key of the connection.
func (r RefreshToken) Seal(signInKey Key, connectionID string) (string, error) {
	return sealOAuthToken(signInKey, connectionID, PurposeOAuthRefresh, refreshTokenPrefix, r.bytes())
}

// OpenRefreshToken opens a refresh token with the sign-in key of its connection.
func OpenRefreshToken(signInKey Key, t OAuthToken) (RefreshToken, error) {
	b, err := openOAuthToken(signInKey, t, PurposeOAuthRefresh, 72)
	if err != nil {
		return RefreshToken{}, err
	}
	defer clear(b)
	return RefreshToken{
		WrapKey: Key(b[:32]),
		Step:    int64(binary.BigEndian.Uint64(b[32:40])),
		Client:  [32]byte(b[40:]),
	}, nil
}

// sealOAuthToken wipes plaintext.
func sealOAuthToken(signInKey Key, connectionID, purpose, prefix string, plaintext []byte) (string, error) {
	defer clear(plaintext)
	if signInKey == (Key{}) {
		return "", ErrBadKey
	}
	blob, err := Seal(signInKey, connectionID, purpose, plaintext)
	if err != nil {
		return "", err
	}
	return prefix + connectionID + blob, nil
}

// openOAuthToken refuses the zero key: it stands for "nobody is signed in", and everybody knows it.
func openOAuthToken(signInKey Key, t OAuthToken, purpose string, length int) ([]byte, error) {
	if signInKey == (Key{}) {
		return nil, ErrBadKey
	}
	b, err := Open(signInKey, t.ConnectionID, purpose, t.blob)
	if err != nil {
		return nil, err
	}
	if len(b) != length {
		clear(b)
		return nil, ErrBadBlob
	}
	return b, nil
}

// NewSignInStep returns the step a sign-in begins with: random and below 2^40, so that the number in the
// server's file does not say how often the sign-in was renewed.
func NewSignInStep() (int64, error) {
	var b [8]byte
	if _, err := rand.Read(b[3:]); err != nil {
		return 0, fmt.Errorf("read random: %w", err)
	}
	return int64(binary.BigEndian.Uint64(b[:])), nil
}
