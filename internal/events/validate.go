package events

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Sentinel errors of this package. Reasons are short fixed strings; they never contain user text.
var (
	// ErrInvalidPayload is returned when a payload fails shape or limit validation.
	ErrInvalidPayload = errors.New("invalid payload")
	// ErrUnknownType is returned when the payload type is not one of AllTypes.
	ErrUnknownType = errors.New("unknown event type")
)

// TrimASCII trims only ASCII whitespace (space, \t, \n, \v, \f, \r) on both sides
// (PROTOCOL.md §4.3 "Trimming"). It deliberately differs from strings.TrimSpace, which also
// removes U+0085, U+00A0, U+FEFF and others that JavaScript's trim() removes.
func TrimASCII(s string) string {
	return strings.Trim(s, " \t\n\v\f\r")
}

// validMemberID reports whether s is a member id: 11 base64url characters, or "tok_" + 11
// characters for an API token's member (PROTOCOL.md §1).
func validMemberID(s string) bool {
	return validShortID(s) || validTokenMember(s)
}

// validTokenMember reports whether s is the member id of an API token.
func validTokenMember(s string) bool {
	id, ok := strings.CutPrefix(s, tokenMemberPrefix)
	return ok && validShortID(id)
}

// validShortID reports whether s is an 11-character base64url id (column, card, label, …). A board has
// thousands of ids, and all are checked each time it is loaded, so this is not a regular expression.
func validShortID(s string) bool {
	if len(s) != 11 {
		return false
	}
	for i := range len(s) {
		if c := s[i]; !('A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// runeLen is the length limit unit: Unicode code points (PROTOCOL.md §4.3).
func runeLen(s string) int {
	return utf8.RuneCountInString(s)
}

// typedJSON decodes a typed field that must not be JSON null: json.Unmarshal accepts null as the
// zero value, so a null would be applied here while the browser refuses it (PROTOCOL.md §4.2 "null
// is not a value"), and the two reducers would split a board into two different states.
func typedJSON(raw json.RawMessage, v any) error {
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return fmt.Errorf("%w: null is not a value", ErrInvalidPayload)
	}
	return json.Unmarshal(raw, v)
}

// rawString reads a string field that dateField has validated. ok is false for a non-string; a null
// reads as "", which compares like a missing date.
func rawString(raw json.RawMessage) (string, bool) {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// checkText validates a text field: after trimming it must be non-empty when required and within
// max code points. It returns the stored form (trimmed when storeTrimmed).
func checkText(raw json.RawMessage, name string, max int, required, storeTrimmed bool) (string, error) {
	var s string
	if err := typedJSON(raw, &s); err != nil {
		return "", fmt.Errorf("%w: %s must be a string", ErrInvalidPayload, name)
	}
	t := TrimASCII(s)
	if required && t == "" {
		return "", fmt.Errorf("%w: %s is empty", ErrInvalidPayload, name)
	}
	if runeLen(t) > max {
		return "", fmt.Errorf("%w: %s too long", ErrInvalidPayload, name)
	}
	if storeTrimmed {
		return t, nil
	}
	return s, nil
}

// parseIntJSON decodes a raw JSON number that must be a finite integer in [lo, hi] (PROTOCOL.md
// §4.3; accepts 5 and 5.0 like JavaScript's Number.isInteger).
func parseIntJSON(raw json.RawMessage, lo, hi int64) (int64, error) {
	// json.Number also accepts JSON strings (P2-12: `"limit":"5"` must be invalid, like
	// TypeScript's typeof check), so a leading quote is refused before the number parse.
	if len(raw) == 0 || raw[0] == '"' {
		return 0, fmt.Errorf("%w: not a number", ErrInvalidPayload)
	}
	var n json.Number
	if err := json.Unmarshal(raw, &n); err != nil {
		return 0, fmt.Errorf("%w: not a number", ErrInvalidPayload)
	}
	f, err := strconv.ParseFloat(n.String(), 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
		return 0, fmt.Errorf("%w: not an integer", ErrInvalidPayload)
	}
	if f < float64(lo) || f > float64(hi) {
		return 0, fmt.Errorf("%w: out of range", ErrInvalidPayload)
	}
	return int64(f), nil
}

// validDate reports whether s is a Date (P2-10: IsCalendarDate, which also refuses year 0000).
func validDate(s string) bool {
	return IsCalendarDate(s)
}

// stringField decodes a required string field of the top-level payload by its exact key name. The
// reason names only the fixed key, never the payload's text (PROTOCOL.md §4.2).
func stringField(m map[string]json.RawMessage, key string) (string, error) {
	raw, ok := m[key]
	if !ok || len(raw) == 0 || raw[0] != '"' {
		return "", fmt.Errorf("%w: %s must be a string", ErrInvalidPayload, key)
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", fmt.Errorf("%w: %s must be a string", ErrInvalidPayload, key)
	}
	return s, nil
}

// decodeDataObject decodes p.Data, which must be a JSON object. Unknown keys are ignored;
// absent and null are different.
func decodeDataObject(p Payload) (map[string]json.RawMessage, error) {
	if len(p.Data) == 0 {
		return nil, fmt.Errorf("%w: data missing", ErrInvalidPayload)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(p.Data, &m); err != nil || m == nil {
		return nil, fmt.Errorf("%w: data is not an object", ErrInvalidPayload)
	}
	return m, nil
}

// req returns the raw value of a required key.
func req(m map[string]json.RawMessage, key string) (json.RawMessage, error) {
	v, ok := m[key]
	if !ok {
		return nil, fmt.Errorf("%w: missing %s", ErrInvalidPayload, key)
	}
	return v, nil
}

// reqText validates a required non-empty text field within max code points and returns the
// trimmed stored form.
func reqText(m map[string]json.RawMessage, key string, max int) (string, error) {
	raw, err := req(m, key)
	if err != nil {
		return "", err
	}
	return checkText(raw, key, max, true, true)
}

// idField validates a required id field (member id or short id).
func idField(m map[string]json.RawMessage, key string, member bool) error {
	raw, err := req(m, key)
	if err != nil {
		return err
	}
	var s string
	if err := typedJSON(raw, &s); err != nil {
		return fmt.Errorf("%w: %s must be a string", ErrInvalidPayload, key)
	}
	ok := validShortID(s)
	if member {
		ok = validMemberID(s)
	}
	if !ok {
		return fmt.Errorf("%w: bad %s", ErrInvalidPayload, key)
	}
	return nil
}

// afterField validates the required "after" key: null or an id.
func afterField(m map[string]json.RawMessage, key string) error {
	raw, err := req(m, key)
	if err != nil {
		return err
	}
	if string(raw) == "null" {
		return nil
	}
	var s string
	if err := typedJSON(raw, &s); err != nil || !validShortID(s) {
		return fmt.Errorf("%w: bad %s", ErrInvalidPayload, key)
	}
	return nil
}

// enumField validates a required string enum field.
func enumField(m map[string]json.RawMessage, key string, allowed map[string]bool) error {
	raw, err := req(m, key)
	if err != nil {
		return err
	}
	var s string
	if err := typedJSON(raw, &s); err != nil || !allowed[s] {
		return fmt.Errorf("%w: bad %s", ErrInvalidPayload, key)
	}
	return nil
}

// dateField validates an optional date field: null or a Date string.
func dateField(m map[string]json.RawMessage, key string) error {
	raw, ok := m[key]
	if !ok || string(raw) == "null" {
		return nil
	}
	var s string
	if err := typedJSON(raw, &s); err != nil || !validDate(s) {
		return fmt.Errorf("%w: bad %s", ErrInvalidPayload, key)
	}
	return nil
}

var priorities = map[string]bool{
	PriorityNone: true, PriorityLow: true, PriorityMedium: true,
	PriorityHigh: true, PriorityUrgent: true,
}

var memberKinds = map[string]bool{KindHuman: true, KindAgent: true}

// labelColors lists the nine label colours of the theme (PROTOCOL.md §4.3).
var labelColors = map[string]bool{
	"gray": true, "red": true, "orange": true, "yellow": true, "green": true,
	"teal": true, "blue": true, "purple": true, "pink": true,
}

// Validate checks a payload's shape and text limits without any state (PROTOCOL.md §4.3). The
// reason in a wrapped error is a short fixed string and never contains the payload's text.
func Validate(p Payload) error {
	if p.V != 1 {
		return fmt.Errorf("%w: v must be 1", ErrInvalidPayload)
	}
	if !allTypes[p.Type] {
		return ErrUnknownType
	}
	if !validMemberID(p.By) {
		return fmt.Errorf("%w: bad by", ErrInvalidPayload)
	}
	if p.At < 0 || p.At > maxAT {
		return fmt.Errorf("%w: at out of range", ErrInvalidPayload)
	}
	m, err := decodeDataObject(p)
	if err != nil {
		return err
	}
	switch p.Type {
	case TypeRoomCreated:
		if _, err := checkText(m["name"], "name", MaxRoomName, true, true); err != nil {
			return err
		}
		raw, err := req(m, "columns")
		if err != nil {
			return err
		}
		var cols []map[string]json.RawMessage
		if err := json.Unmarshal(raw, &cols); err != nil || len(cols) < 1 {
			return fmt.Errorf("%w: columns must be a non-empty array", ErrInvalidPayload)
		}
		seen := map[string]bool{}
		for _, c := range cols {
			idRaw, ok := c["columnId"]
			if !ok {
				return fmt.Errorf("%w: column missing columnId", ErrInvalidPayload)
			}
			var id string
			if err := typedJSON(idRaw, &id); err != nil || !validShortID(id) || seen[id] {
				return fmt.Errorf("%w: bad or duplicate columnId", ErrInvalidPayload)
			}
			seen[id] = true
			if _, err := checkText(c["title"], "title", MaxColumnTitle, true, true); err != nil {
				return err
			}
			doneRaw, err := req(c, "done")
			if err != nil {
				return err
			}
			var done bool
			if err := typedJSON(doneRaw, &done); err != nil {
				return fmt.Errorf("%w: column done must be a bool", ErrInvalidPayload)
			}
		}
	case TypeRoomRenamed:
		_, err := reqText(m, "name", MaxRoomName)
		return err
	case TypeMemberJoined:
		if err := idField(m, "memberId", true); err != nil {
			return err
		}
		if _, err := reqText(m, "name", MaxMemberName); err != nil {
			return err
		}
		return enumField(m, "kind", memberKinds)
	case TypeMemberRenamed:
		if err := idField(m, "memberId", true); err != nil {
			return err
		}
		_, err := reqText(m, "name", MaxMemberName)
		return err
	case TypeColumnCreated, TypeColumnMoved:
		if err := idField(m, "columnId", false); err != nil {
			return err
		}
		if p.Type == TypeColumnCreated {
			if _, err := reqText(m, "title", MaxColumnTitle); err != nil {
				return err
			}
		}
		return afterField(m, "after")
	case TypeColumnRenamed:
		if err := idField(m, "columnId", false); err != nil {
			return err
		}
		_, err := reqText(m, "title", MaxColumnTitle)
		return err
	case TypeColumnUpdated:
		if err := idField(m, "columnId", false); err != nil {
			return err
		}
		if _, ok := m["done"]; !ok {
			if _, ok := m["limit"]; !ok {
				return fmt.Errorf("%w: column.updated needs done or limit", ErrInvalidPayload)
			}
		}
		if raw, ok := m["done"]; ok {
			var b bool
			if err := typedJSON(raw, &b); err != nil {
				return fmt.Errorf("%w: done must be a bool", ErrInvalidPayload)
			}
		}
		if raw, ok := m["limit"]; ok && string(raw) != "null" {
			if _, err := parseIntJSON(raw, 1, MaxColumnLimit); err != nil {
				return err
			}
		}
	case TypeColumnDeleted:
		return idField(m, "columnId", false)
	case TypeCardCreated, TypeCardMoved:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "columnId", false); err != nil {
			return err
		}
		if p.Type == TypeCardCreated {
			if _, err := reqText(m, "title", MaxCardTitle); err != nil {
				return err
			}
		}
		return afterField(m, "after")
	case TypeCardUpdated:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		n := 0
		if raw, ok := m["title"]; ok {
			n++
			if _, err := checkText(raw, "title", MaxCardTitle, true, true); err != nil {
				return err
			}
		}
		if raw, ok := m["description"]; ok {
			n++
			var s string
			if err := typedJSON(raw, &s); err != nil {
				return fmt.Errorf("%w: description must be a string", ErrInvalidPayload)
			}
			if runeLen(TrimASCII(s)) > MaxDescription {
				return fmt.Errorf("%w: description too long", ErrInvalidPayload)
			}
		}
		if raw, ok := m["priority"]; ok {
			n++
			var s string
			if err := typedJSON(raw, &s); err != nil || !priorities[s] {
				return fmt.Errorf("%w: bad priority", ErrInvalidPayload)
			}
		}
		if _, ok := m["startDate"]; ok {
			n++
			if err := dateField(m, "startDate"); err != nil {
				return err
			}
		}
		if _, ok := m["dueDate"]; ok {
			n++
			if err := dateField(m, "dueDate"); err != nil {
				return err
			}
		}
		if n == 0 {
			return fmt.Errorf("%w: card.updated needs at least one field", ErrInvalidPayload)
		}
		// start > due inside one update is invalid.
		var start, due *string
		if raw, ok := m["startDate"]; ok && string(raw) != "null" {
			var s string
			s, _ = rawString(raw)
			start = &s
		}
		if raw, ok := m["dueDate"]; ok && string(raw) != "null" {
			var s string
			s, _ = rawString(raw)
			due = &s
		}
		if start != nil && due != nil && *start > *due {
			return fmt.Errorf("%w: start after due", ErrInvalidPayload)
		}
	case TypeCardArchived, TypeCardRestored, TypeCardDeleted:
		return idField(m, "cardId", false)
	case TypeCardAssigned, TypeCardUnassigned:
		// memberId may be "ai" (any agent), a member id, or an API token's tok_ member (§1).
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		var id string
		if err := typedJSON(m["memberId"], &id); err != nil || (id != "ai" && !validMemberID(id)) {
			return fmt.Errorf("%w: bad memberId", ErrInvalidPayload)
		}
		return nil
	case TypeLabelCreated:
		if err := idField(m, "labelId", false); err != nil {
			return err
		}
		if _, err := reqText(m, "name", MaxLabelName); err != nil {
			return err
		}
		return enumField(m, "color", labelColors)
	case TypeLabelUpdated:
		if err := idField(m, "labelId", false); err != nil {
			return err
		}
		n := 0
		if raw, ok := m["name"]; ok {
			n++
			if _, err := checkText(raw, "name", MaxLabelName, true, true); err != nil {
				return err
			}
		}
		if _, ok := m["color"]; ok {
			n++
			if err := enumField(m, "color", labelColors); err != nil {
				return err
			}
		}
		if n == 0 {
			return fmt.Errorf("%w: label.updated needs name or color", ErrInvalidPayload)
		}
		return nil
	case TypeLabelDeleted:
		return idField(m, "labelId", false)
	case TypeCardLabeled, TypeCardUnlabeled:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		return idField(m, "labelId", false)
	case TypeLinkAdded:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "linkId", false); err != nil {
			return err
		}
		var url string
		if err := typedJSON(m["url"], &url); err != nil || !IsLinkURL(url) {
			return fmt.Errorf("%w: bad url", ErrInvalidPayload)
		}
		// title: the key must be present; "" is allowed; 0–200 code points.
		raw, err := req(m, "title")
		if err != nil {
			return err
		}
		if _, err := checkText(raw, "title", MaxLinkTitle, false, true); err != nil {
			return err
		}
		return nil
	case TypeLinkDeleted:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		return idField(m, "linkId", false)
	case TypeDependencyAdded, TypeDependencyRemoved:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		return idField(m, "blockedBy", false)
	case TypeChecklistAdded:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "itemId", false); err != nil {
			return err
		}
		if _, err := reqText(m, "text", MaxChecklist); err != nil {
			return err
		}
		return afterField(m, "after")
	case TypeChecklistUpdated:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "itemId", false); err != nil {
			return err
		}
		n := 0
		if raw, ok := m["text"]; ok {
			n++
			if _, err := checkText(raw, "text", MaxChecklist, true, true); err != nil {
				return err
			}
		}
		if raw, ok := m["done"]; ok {
			n++
			var b bool
			if err := typedJSON(raw, &b); err != nil {
				return fmt.Errorf("%w: done must be a bool", ErrInvalidPayload)
			}
		}
		if n == 0 {
			return fmt.Errorf("%w: checklist.updated needs text or done", ErrInvalidPayload)
		}
		return nil
	case TypeChecklistMoved:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "itemId", false); err != nil {
			return err
		}
		return afterField(m, "after")
	case TypeChecklistDeleted:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		return idField(m, "itemId", false)
	case TypeCommentAdded, TypeCommentEdited:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		if err := idField(m, "commentId", false); err != nil {
			return err
		}
		// The text is stored unchanged; only the limit check uses the trimmed length (§4.3).
		if raw, ok := m["text"]; !ok {
			return fmt.Errorf("%w: missing text", ErrInvalidPayload)
		} else if _, err := checkText(raw, "text", MaxComment, true, false); err != nil {
			return err
		}
		return nil
	case TypeCommentDeleted:
		if err := idField(m, "cardId", false); err != nil {
			return err
		}
		return idField(m, "commentId", false)
	}
	return nil
}

// DecodePayload parses a decrypted blob's plaintext and validates it (PROTOCOL.md §4.2). Keys are
// exact (PROTOCOL.md §4.2 "Decoding the payload"): the top-level object is read as a map, so a key
// that differs only in case is unknown, and the last duplicate key wins.
func DecodePayload(plaintext []byte) (Payload, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(plaintext, &m); err != nil || m == nil {
		return Payload{}, fmt.Errorf("%w: not a payload", ErrInvalidPayload)
	}
	raw, ok := m["v"]
	if !ok {
		return Payload{}, fmt.Errorf("%w: v must be 1", ErrInvalidPayload)
	}
	if _, err := parseIntJSON(raw, 1, 1); err != nil {
		return Payload{}, fmt.Errorf("%w: v must be 1", ErrInvalidPayload)
	}
	typ, err := stringField(m, "type")
	if err != nil {
		return Payload{}, err
	}
	by, err := stringField(m, "by")
	if err != nil {
		return Payload{}, err
	}
	raw, ok = m["at"]
	if !ok {
		return Payload{}, fmt.Errorf("%w: at out of range", ErrInvalidPayload)
	}
	at, err := parseIntJSON(raw, 0, maxAT)
	if err != nil {
		return Payload{}, fmt.Errorf("%w: at out of range", ErrInvalidPayload)
	}
	p := Payload{V: 1, Type: typ, By: by, At: at, Data: m["data"]}
	if err := Validate(p); err != nil {
		return Payload{}, err
	}
	return p, nil
}
