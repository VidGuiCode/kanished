// Package ailist reads and writes the list of boards of an AI connection (docs/PROTOCOL.md §9.2):
// which rooms an AI app may open, with the token secret and the room key of each. The server holds
// such a list in memory only while it answers a call.
package ailist

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

const (
	// Version is the only list version this code reads.
	Version = 1
	// MaxBoards is how many boards one AI connection can hold.
	MaxBoards = 20
	// MaxName is the longest board name of a list, in code points.
	MaxName = 100
)

// Board is one entry of the list. Name is the name the board had when the entry was written; it can
// be empty.
type Board struct {
	RoomID  string
	TokenID string
	Secret  []byte
	Key     crypto.Key
	Name    string
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (b Board) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// List is the list of an AI connection, in the order it was written.
type List struct {
	Boards []Board
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (l List) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// Wipe zeroes every key and secret of the list. A call does it when it is done with the list.
func (l List) Wipe() {
	for i := range l.Boards {
		clear(l.Boards[i].Secret)
		l.Boards[i].Key = crypto.Key{}
	}
}

// Open decrypts and reads a list with the list key. Its errors are those of crypto.OpenRecord and
// Parse.
func Open(listKey crypto.Key, connectionID, blob string) (List, error) {
	text, err := crypto.OpenRecord(listKey, connectionID, crypto.PurposeAIList, blob)
	if err != nil {
		return List{}, err
	}
	defer clear(text)
	return Parse(text)
}

// Parse reads the JSON text of a list. The whole list is refused when one entry is invalid, when a
// room is in it twice or when it has another version; unknown fields are ignored. Every failure is
// crypto.ErrBadBlob with a fixed reason that holds nothing of the text.
//
// The text is read by the rules of PROTOCOL.md §4.2: exact names, the last of a duplicate name. A
// map gives both; a struct would match names without case (DECISIONS.md D-026).
func Parse(text []byte) (List, error) {
	top, ok := asObject(text)
	if !ok {
		return List{}, bad("not an object")
	}
	if !isVersion(top["v"]) {
		return List{}, bad("unknown version")
	}
	entries, ok := asArray(top["boards"])
	if !ok {
		return List{}, bad("no boards")
	}
	if len(entries) > MaxBoards {
		return List{}, bad("too many boards")
	}
	list := List{Boards: make([]Board, 0, len(entries))}
	seen := map[string]bool{}
	for _, raw := range entries {
		b, ok := parseBoard(raw)
		if !ok {
			return List{}, bad("invalid entry")
		}
		if seen[b.RoomID] {
			return List{}, bad("a room is in it twice")
		}
		seen[b.RoomID] = true
		list.Boards = append(list.Boards, b)
	}
	return list, nil
}

// parseBoard reads one entry of the list.
func parseBoard(raw json.RawMessage) (Board, bool) {
	m, ok := asObject(raw)
	if !ok {
		return Board{}, false
	}
	var f [5]string
	for i, name := range []string{"r", "t", "s", "k", "n"} {
		if f[i], ok = asString(m[name]); !ok {
			return Board{}, false
		}
	}
	secret, err := crypto.DecodeB64U(f[2])
	if err != nil {
		return Board{}, false
	}
	keyBytes, err := crypto.DecodeB64U(f[3])
	if err != nil {
		return Board{}, false
	}
	key, err := crypto.KeyFromBytes(keyBytes)
	if err != nil {
		return Board{}, false
	}
	b := Board{RoomID: f[0], TokenID: f[1], Secret: secret, Key: key, Name: f[4]}
	return b, b.valid()
}

// valid reports whether the entry follows PROTOCOL.md §9.2.
func (b Board) valid() bool {
	return crypto.ValidRoomID(b.RoomID) && crypto.ValidTokenID(b.TokenID) && len(b.Secret) == 32 &&
		b.Name == strings.Trim(b.Name, " \t\n\v\f\r") && utf8.RuneCountInString(b.Name) <= MaxName
}

// jsonList and jsonBoard fix the names and their order in Format.
type jsonList struct {
	V      int         `json:"v"`
	Boards []jsonBoard `json:"boards"`
}

type jsonBoard struct {
	R string `json:"r"`
	T string `json:"t"`
	S string `json:"s"`
	K string `json:"k"`
	N string `json:"n"`
}

// Format writes the JSON text of a list. A list that Parse would refuse returns crypto.ErrBadBlob.
// Only browsers write lists; the server uses this in tests.
func Format(l List) ([]byte, error) {
	out := jsonList{V: Version, Boards: []jsonBoard{}}
	for _, b := range l.Boards {
		out.Boards = append(out.Boards, jsonBoard{
			R: b.RoomID, T: b.TokenID, S: crypto.B64U(b.Secret), K: crypto.B64U(b.Key[:]), N: b.Name,
		})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		return nil, bad("cannot be written")
	}
	text := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if _, err := Parse(text); err != nil {
		return nil, err
	}
	return text, nil
}

// Seal writes and encrypts a list with the list key.
func Seal(listKey crypto.Key, connectionID string, l List) (string, error) {
	text, err := Format(l)
	if err != nil {
		return "", err
	}
	return crypto.SealRecord(listKey, connectionID, crypto.PurposeAIList, text)
}

// bad returns the one error of this package; reason is a fixed text.
func bad(reason string) error { return fmt.Errorf("%w: %s", crypto.ErrBadBlob, reason) }

// asObject reads a JSON object. A missing value and null are none.
func asObject(raw []byte) (map[string]json.RawMessage, bool) {
	if kind(raw) != '{' {
		return nil, false
	}
	var m map[string]json.RawMessage
	return m, json.Unmarshal(raw, &m) == nil
}

// asArray reads a JSON array.
func asArray(raw []byte) ([]json.RawMessage, bool) {
	if kind(raw) != '[' {
		return nil, false
	}
	var a []json.RawMessage
	return a, json.Unmarshal(raw, &a) == nil
}

// asString reads a JSON string.
func asString(raw []byte) (string, bool) {
	if kind(raw) != '"' {
		return "", false
	}
	var s string
	return s, json.Unmarshal(raw, &s) == nil
}

// isVersion reports whether raw is a JSON number equal to Version (1, 1.0, 1e0).
func isVersion(raw []byte) bool {
	f, err := strconv.ParseFloat(string(bytes.TrimSpace(raw)), 64)
	return err == nil && f == Version
}

// kind returns the first character of a JSON value, or 0 when there is none.
func kind(raw []byte) byte {
	raw = bytes.TrimLeft(raw, " \t\r\n")
	if len(raw) == 0 {
		return 0
	}
	return raw[0]
}
