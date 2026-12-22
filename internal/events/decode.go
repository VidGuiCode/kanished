package events

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
)

// decodeData decodes an event's data object into v with exact key names and the last duplicate
// key winning (PROTOCOL.md §4.2 "Decoding the payload"). encoding/json v1 matches struct keys
// without case and must not be used for payload data (D-026). Any error is ErrInvalidPayload
// without details, so no payload text reaches an error message.
func decodeData(raw json.RawMessage, v any) error {
	// encoding/json v2 decodes every occurrence of a duplicate key and fails on the first one that
	// does not fit v, although only the last one counts: drop the others before it runs.
	if !jsontext.Value(raw).IsValid(jsontext.AllowDuplicateNames(false), jsontext.AllowInvalidUTF8(true)) {
		var err error
		if raw, err = dropDuplicateKeys(raw); err != nil {
			return ErrInvalidPayload
		}
	}
	err := jsonv2.Unmarshal(raw, v,
		jsonv2.MatchCaseInsensitiveNames(false),
		jsontext.AllowInvalidUTF8(true),
	)
	if err != nil {
		return ErrInvalidPayload
	}
	return nil
}

// dropDuplicateKeys rewrites raw so that every object, at every level, keeps only the last
// occurrence of each key, whole: two objects under one key are not merged.
func dropDuplicateKeys(raw []byte) ([]byte, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw),
		jsontext.AllowDuplicateNames(true),
		jsontext.AllowInvalidUTF8(true),
	)
	v, err := readLastKeys(dec)
	if err != nil {
		return nil, err
	}
	return jsonv2.Marshal(v, jsontext.AllowInvalidUTF8(true))
}

// readLastKeys reads one JSON value from dec into map[string]any and []any; every other value
// stays the text it was, so no number changes its form.
func readLastKeys(dec *jsontext.Decoder) (any, error) {
	switch dec.PeekKind() {
	case '{':
		if _, err := dec.ReadToken(); err != nil {
			return nil, err
		}
		m := map[string]any{}
		for dec.PeekKind() != '}' {
			nameTok, err := dec.ReadToken()
			if err != nil {
				return nil, err
			}
			name := nameTok.String() // read before the next call voids the token
			if m[name], err = readLastKeys(dec); err != nil {
				return nil, err
			}
		}
		_, err := dec.ReadToken()
		return m, err
	case '[':
		if _, err := dec.ReadToken(); err != nil {
			return nil, err
		}
		list := []any{}
		for dec.PeekKind() != ']' {
			v, err := readLastKeys(dec)
			if err != nil {
				return nil, err
			}
			list = append(list, v)
		}
		_, err := dec.ReadToken()
		return list, err
	default:
		v, err := dec.ReadValue()
		return v.Clone(), err
	}
}
