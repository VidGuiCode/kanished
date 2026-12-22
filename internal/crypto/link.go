package crypto

import (
	"log/slog"
	"regexp"
	"strconv"
	"strings"
)

// Link is a parsed room link "https://<host>/r/<roomId>#k=<key>&t=<secret>" (PROTOCOL.md §2).
// Host is the origin (scheme + host, no path); Key and Secret are the fragment's key and access
// secret.
type Link struct {
	Host   string
	RoomID string
	Key    Key
	Secret []byte
}

var (
	// linkRe splits a link into scheme, host part, room id and fragment. No net/url: its
	// normalisation differs from the browser's URL, and both sides must agree.
	linkRe = regexp.MustCompile(`^([A-Za-z]+)://([^/?#]+)/r/([^/?#]+)#(.*)$`)
	// originRe matches a bare origin: scheme, host name or IPv6 address in brackets, port, nothing
	// else. The address is checked by its characters only: it is a host the app already runs on.
	originRe = regexp.MustCompile(`^([A-Za-z]+)://([A-Za-z0-9._-]+|\[[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\])(:[0-9]{1,5})?$`)
)

// asciiLower lowercases only ASCII A–Z.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// parseOrigin validates a bare origin "scheme://host[:port]" and returns its normalised form
// (ASCII-lowercased scheme and host). The scheme must be http or https; the host must be
// [A-Za-z0-9._-] and must not start or end with '.' or '-', or be an IPv6 address in brackets; an
// optional port is 1–65535.
func parseOrigin(s string) (string, bool) {
	m := originRe.FindStringSubmatch(s)
	if m == nil {
		return "", false
	}
	scheme := asciiLower(m[1])
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	name, portPart := m[2], m[3]
	if portPart != "" {
		port, err := strconv.Atoi(portPart[1:])
		if err != nil || port < 1 || port > 65535 {
			return "", false
		}
	}
	if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "-") ||
		strings.HasSuffix(name, ".") || strings.HasSuffix(name, "-") {
		return "", false
	}
	return scheme + "://" + asciiLower(name) + portPart, true
}

// ParseLink parses a room link (PROTOCOL.md §2). Every failure returns ErrBadLink; the error
// never contains the input. Rules:
//  1. at most 2048 characters, no character ≤ U+0020 or = U+007F anywhere;
//  2. "<scheme>://<host>/r/<roomId>#<fragment>", scheme http or https;
//  3. the host part is a valid origin host (see parseOrigin), normalised to ASCII lowercase;
//  4. the room id passes ValidRoomID;
//  5. the fragment is exactly two "name=value" parts joined by '&', the names being 'k' and 't',
//     each once, in either order; both values decode to 32 bytes.
func ParseLink(s string) (Link, error) {
	if len(s) > 2048 {
		return Link{}, ErrBadLink
	}
	for i := 0; i < len(s); i++ {
		if s[i] <= 0x20 || s[i] == 0x7f {
			return Link{}, ErrBadLink
		}
	}
	m := linkRe.FindStringSubmatch(s)
	if m == nil {
		return Link{}, ErrBadLink
	}
	host, ok := parseOrigin(m[1] + "://" + m[2])
	if !ok {
		return Link{}, ErrBadLink
	}
	roomID := m[3]
	if !ValidRoomID(roomID) {
		return Link{}, ErrBadLink
	}
	kB64, tB64, err := parseFragment(m[4])
	if err != nil {
		return Link{}, err
	}
	kBytes, err := DecodeB64U(kB64)
	if err != nil || len(kBytes) != 32 {
		return Link{}, ErrBadLink
	}
	sBytes, err := DecodeB64U(tB64)
	if err != nil || len(sBytes) != 32 {
		return Link{}, ErrBadLink
	}
	key, err := KeyFromBytes(kBytes)
	if err != nil {
		return Link{}, ErrBadLink
	}
	return Link{Host: host, RoomID: roomID, Key: key, Secret: sBytes}, nil
}

// parseFragment splits the link fragment into the 'k' and 't' values (see ParseLink rule 5).
func parseFragment(frag string) (k, t string, err error) {
	parts := strings.Split(frag, "&")
	if len(parts) != 2 {
		return "", "", ErrBadLink
	}
	seen := map[string]bool{}
	for _, p := range parts {
		eq := strings.IndexByte(p, '=')
		if eq < 0 {
			return "", "", ErrBadLink
		}
		name, value := p[:eq], p[eq+1:]
		if name != "k" && name != "t" {
			return "", "", ErrBadLink
		}
		if seen[name] {
			return "", "", ErrBadLink
		}
		seen[name] = true
		if name == "k" {
			k = value
		} else {
			t = value
		}
	}
	if !seen["k"] || !seen["t"] {
		return "", "", ErrBadLink
	}
	return k, t, nil
}

// String formats the link, always with 'k' first: "<host>/r/<roomId>#k=<key>&t=<secret>".
func (l Link) String() string {
	return l.Host + "/r/" + l.RoomID + "#k=" + B64U(l.Key[:]) + "&t=" + B64U(l.Secret)
}

// LogValue keeps the value out of every log line (AGENTS.md hard rule 10).
func (l Link) LogValue() slog.Value { return slog.StringValue("[redacted]") }
