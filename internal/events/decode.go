package events

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
)

// decodeData decodes an event's data object into v with exact key names and the last duplicate
// key winning (PROTOCOL.md §4.2 "Decoding the payload"). encoding/json v1 matches struct keys
// without case and must not be used for payload data (D-026). Any error is ErrInvalidPayload
// without details, so no payload text reaches an error message.
func decodeData(raw json.RawMessage, v any) error {
	err := jsonv2.Unmarshal(raw, v,
		jsonv2.MatchCaseInsensitiveNames(false),
		jsontext.AllowDuplicateNames(true),
		jsontext.AllowInvalidUTF8(true),
	)
	if err != nil {
		return ErrInvalidPayload
	}
	return nil
}
