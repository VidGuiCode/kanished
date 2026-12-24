package crypto

import "errors"

// Sentinel errors of this package. Callers test them with errors.Is. Wrapping is allowed only as
// fmt.Errorf("%w: <fixed reason>", ErrX) — never with the offending input, which may be a secret.
var (
	// ErrBadB64U is returned when a string is not base64url without padding.
	ErrBadB64U = errors.New("invalid base64url")
	// ErrBadKey is returned when key material is not 32 bytes.
	ErrBadKey = errors.New("invalid key")
	// ErrBadPurpose is returned for an unknown encryption purpose.
	ErrBadPurpose = errors.New("invalid purpose")
	// ErrBadRoomID is returned when a room id is not 22 base64url characters encoding 16 bytes.
	ErrBadRoomID = errors.New("invalid room id")
	// ErrBadBlob is returned when a blob is not well-formed base64url with version, nonce and tag, or
	// when what a sealed list holds does not follow PROTOCOL.md §3.1, §9.2.
	ErrBadBlob = errors.New("malformed blob")
	// ErrUnsupportedVersion is returned when a blob's first byte is not the format version 0x01.
	ErrUnsupportedVersion = errors.New("unsupported blob version")
	// ErrDecrypt is returned when AES-256-GCM authentication fails (wrong key, room, purpose or
	// damaged data).
	ErrDecrypt = errors.New("decryption failed")
	// ErrBadLink is returned when a room link does not follow PROTOCOL.md §2.
	ErrBadLink = errors.New("invalid link")
	// ErrBadToken is returned when an API token string does not follow PROTOCOL.md §9, an AI token string
	// §9.2, or an access or refresh token §12.
	ErrBadToken = errors.New("invalid token")
	// ErrBadCode is returned when a personal code does not follow PROTOCOL.md §9.3.
	ErrBadCode = errors.New("invalid code")
)
