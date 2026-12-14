package events

import (
	"bytes"
	"encoding/json"
	"fmt"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// Encrypt validates a payload and seals it into a blob with purpose "event" (PROTOCOL.md §3–4).
// The JSON is encoded without HTML escaping so it matches TypeScript's JSON.stringify byte for
// byte.
func Encrypt(k crypto.Key, roomID string, p Payload) (string, error) {
	if err := Validate(p); err != nil {
		return "", err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(p); err != nil {
		return "", fmt.Errorf("marshal payload: %w", err)
	}
	return crypto.Seal(k, roomID, crypto.PurposeEvent, bytes.TrimRight(buf.Bytes(), "\n"))
}

// Decrypt opens an envelope's blob and decodes and validates the payload. Crypto errors stay
// wrapped, so errors.Is(err, crypto.ErrDecrypt) still works.
func Decrypt(k crypto.Key, roomID string, env Envelope) (Payload, error) {
	pt, err := crypto.Open(k, roomID, crypto.PurposeEvent, env.Blob)
	if err != nil {
		return Payload{}, fmt.Errorf("open blob: %w", err)
	}
	return DecodePayload(pt)
}
