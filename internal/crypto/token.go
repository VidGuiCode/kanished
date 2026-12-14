package crypto

import (
	"encoding/json"
	"log/slog"
	"strings"
)

// Token is a parsed API token string "kan_<kind>_<b64u(JSON)>" (PROTOCOL.md §9). Kind is "local"
// or "web"; URL is the instance origin; Secret is the access secret and Key the room key carried
// in the token.
type Token struct {
	Kind    string
	URL     string
	RoomID  string
	TokenID string
	Secret  []byte
	Key     Key
}

// tokenJSON is the token payload; the field order fixes the JSON key order in Token.String.
type tokenJSON struct {
	U string `json:"u"`
	R string `json:"r"`
	T string `json:"t"`
	S string `json:"s"`
	K string `json:"k"`
}

// ParseToken parses an API token string (PROTOCOL.md §9). Every failure returns ErrBadToken; the
// error never contains the input. Rules:
//  1. at most 2048 characters; prefix "kan_local_" (kind local) or "kan_web_" (kind web);
//  2. the rest is base64url decoding to a JSON object with exactly the keys u, r, t, s, k
//     (case-sensitive), each value a JSON string;
//  3. u is a bare origin (see parseOrigin), r a valid room id, t an 11-character id, s and k
//     base64url decoding to 32 bytes each.
func ParseToken(s string) (Token, error) {
	if len(s) > 2048 {
		return Token{}, ErrBadToken
	}
	var kind, rest string
	switch {
	case strings.HasPrefix(s, "kan_local_"):
		kind, rest = "local", s[len("kan_local_"):]
	case strings.HasPrefix(s, "kan_web_"):
		kind, rest = "web", s[len("kan_web_"):]
	default:
		return Token{}, ErrBadToken
	}
	body, err := DecodeB64U(rest)
	if err != nil {
		return Token{}, ErrBadToken
	}
	// Decode into a map, not a struct: Go matches struct keys case-insensitively, the browser
	// does not, and the key set must be exactly u, r, t, s, k.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return Token{}, ErrBadToken
	}
	if len(raw) != 5 {
		return Token{}, ErrBadToken
	}
	f := map[string]string{}
	for _, name := range []string{"u", "r", "t", "s", "k"} {
		v, ok := raw[name]
		if !ok {
			return Token{}, ErrBadToken
		}
		var str string
		if err := json.Unmarshal(v, &str); err != nil {
			return Token{}, ErrBadToken
		}
		f[name] = str
	}
	origin, ok := parseOrigin(f["u"])
	if !ok {
		return Token{}, ErrBadToken
	}
	if !ValidRoomID(f["r"]) {
		return Token{}, ErrBadToken
	}
	if !validShortID(f["t"]) {
		return Token{}, ErrBadToken
	}
	secret, err := DecodeB64U(f["s"])
	if err != nil || len(secret) != 32 {
		return Token{}, ErrBadToken
	}
	keyBytes, err := DecodeB64U(f["k"])
	if err != nil || len(keyBytes) != 32 {
		return Token{}, ErrBadToken
	}
	key, err := KeyFromBytes(keyBytes)
	if err != nil {
		return Token{}, ErrBadToken
	}
	return Token{Kind: kind, URL: origin, RoomID: f["r"], TokenID: f["t"], Secret: secret, Key: key}, nil
}

// String formats the token: "kan_<kind>_" + b64u of the compact JSON {"u":…,"r":…,"t":…,"s":…,
// "k":…} with the values URL, RoomID, TokenID, b64u(Secret), b64u(Key).
func (t Token) String() string {
	b, err := json.Marshal(tokenJSON{
		U: t.URL,
		R: t.RoomID,
		T: t.TokenID,
		S: B64U(t.Secret),
		K: B64U(t.Key[:]),
	})
	if err != nil {
		// Unreachable: marshalling a struct of strings cannot fail.
		return ""
	}
	return "kan_" + t.Kind + "_" + B64U(b)
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (t Token) LogValue() slog.Value { return slog.StringValue("[redacted]") }
