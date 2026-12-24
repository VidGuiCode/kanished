package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
)

// Encryption purposes (PROTOCOL.md §3). A blob sealed with one purpose never opens with another.
const (
	PurposeEvent     = "event"
	PurposeSnapshot  = "snapshot"
	PurposeTokenName = "token-name"
	PurposePresence  = "presence"
	// The four purposes of sealed records (PROTOCOL.md §3.1). The id in their additional data is a
	// connection id or a record id instead of a room id.
	PurposeAIKey      = "ai-key"
	PurposeAIOwnerKey = "ai-owner-key"
	PurposeAIList     = "ai-list"
	PurposeMyBoards   = "my-boards"
	// The two purposes of the tokens of an AI app that signed in (PROTOCOL.md §3.1, §12). Only the server
	// uses them.
	PurposeOAuthAccess  = "oauth-access"
	PurposeOAuthRefresh = "oauth-refresh"
)

// validPurpose reports whether p is one of the purposes above.
func validPurpose(p string) bool {
	switch p {
	case PurposeEvent, PurposeSnapshot, PurposeTokenName, PurposePresence,
		PurposeAIKey, PurposeAIOwnerKey, PurposeAIList, PurposeMyBoards,
		PurposeOAuthAccess, PurposeOAuthRefresh:
		return true
	}
	return false
}

// AAD returns the additional data of a blob: the ASCII string "kanished/1/<roomId>/<purpose>"
// (PROTOCOL.md §3). It is pure formatting and does no validation.
func AAD(roomID, purpose string) []byte {
	return []byte("kanished/1/" + roomID + "/" + purpose)
}

// Seal encrypts plaintext with AES-256-GCM under key k and a fresh random 12-byte nonce, and
// returns the blob "b64u(0x01 || nonce || ciphertext+tag)" (PROTOCOL.md §3). The room id and
// purpose become the AAD, so a blob from one room or purpose never decrypts in another.
func Seal(k Key, roomID, purpose string, plaintext []byte) (string, error) {
	nonce := make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("read random: %w", err)
	}
	return sealWithNonce(k, roomID, purpose, nonce, plaintext)
}

// sealWithNonce is Seal with a caller-supplied nonce; the vector test uses it for deterministic
// blobs.
func sealWithNonce(k Key, roomID, purpose string, nonce, plaintext []byte) (string, error) {
	if !validPurpose(purpose) {
		return "", ErrBadPurpose
	}
	if !ValidRoomID(roomID) {
		return "", ErrBadRoomID
	}
	if len(nonce) != 12 {
		return "", errors.New("nonce must be 12 bytes")
	}
	gcm, err := newGCM(k)
	if err != nil {
		return "", err
	}
	out := make([]byte, 0, 1+12+len(plaintext)+gcm.Overhead())
	out = append(out, 0x01)
	out = append(out, nonce...)
	out = gcm.Seal(out, nonce, plaintext, AAD(roomID, purpose))
	return B64U(out), nil
}

// Open decodes and decrypts a blob made by Seal. The checks run in a fixed order (purpose, room
// id, base64url, length, version byte, then GCM), each failure mapping to its sentinel error; it
// never panics, whatever the input. A successful open of an empty plaintext returns a non-nil
// empty slice.
func Open(k Key, roomID, purpose, blob string) ([]byte, error) {
	if !validPurpose(purpose) {
		return nil, ErrBadPurpose
	}
	if !ValidRoomID(roomID) {
		return nil, ErrBadRoomID
	}
	raw, err := DecodeB64U(blob)
	if err != nil {
		return nil, ErrBadBlob
	}
	if len(raw) < 1+12+16 {
		return nil, ErrBadBlob
	}
	if raw[0] != 0x01 {
		return nil, ErrUnsupportedVersion
	}
	gcm, err := newGCM(k)
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, raw[1:13], raw[13:], AAD(roomID, purpose))
	if err != nil {
		return nil, ErrDecrypt
	}
	if pt == nil {
		pt = []byte{}
	}
	return pt, nil
}

// newGCM builds the AES-256-GCM AEAD of k. aes.NewCipher only fails for a wrong key size, which
// the Key type prevents.
func newGCM(k Key) (cipher.AEAD, error) {
	block, err := aes.NewCipher(k[:])
	if err != nil {
		return nil, fmt.Errorf("cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("gcm: %w", err)
	}
	return gcm, nil
}
