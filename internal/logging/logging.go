// Package logging provides Kanished's JSON logger and the redaction helper that keeps secrets,
// tokens, keys and link fragments out of log lines.
package logging

import (
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"regexp"
	"strings"
)

var (
	// tokenRe matches API tokens (kan_local_… / kan_web_…).
	tokenRe = regexp.MustCompile(`kan_(local|web)_[A-Za-z0-9_-]+`)
	// authRe matches the value of an Authorization header, e.g. "Authorization: Bearer x".
	authRe = regexp.MustCompile(`(?i)(Authorization:\s*(?:Bearer\s+)?)[^\s,;]+`)
	// fragmentRe matches the fragment of an absolute URL, e.g. "https://host/r/abc#k=…".
	fragmentRe = regexp.MustCompile(`(?i)((?:https?|wss?)://[^\s#]*)#[^\s]*`)
	// linkSecretRe matches the secret part of a room link without its host, also with an escaped
	// "#", e.g. "/r/abc#k=…&t=…" or "/r/abc%23k=…".
	linkSecretRe = regexp.MustCompile(`(?i)(#|%(?:25)*23)[kt](?:=|%(?:25)*3d)[^\s]*`)
	// pathValueRe matches a k= or t= value that ended up in a path without a "#".
	pathValueRe = regexp.MustCompile(`(?i)([^a-z0-9]|^)([kt](?:=|%(?:25)*3d))[^/]*`)
	// longIDRe matches a run as long as a room key or an access secret (43 characters); the ids in
	// this app's paths have at most 22.
	longIDRe = regexp.MustCompile(`[A-Za-z0-9_-]{40,}`)
)

// maxPath is how much of a request path is logged.
const maxPath = 200

// redacted is the placeholder that replaces anything sensitive.
const redacted = "[redacted]"

// Redact replaces, in any string: API tokens (kan_local_… / kan_web_…), the value of an
// Authorization header, everything after the "#" of a URL and the secret part of a room link
// without a host, with "[redacted]".
func Redact(s string) string {
	s = tokenRe.ReplaceAllString(s, redacted)
	s = authRe.ReplaceAllString(s, "${1}"+redacted)
	s = fragmentRe.ReplaceAllString(s, "${1}#"+redacted)
	s = linkSecretRe.ReplaceAllString(s, "${1}"+redacted)
	return s
}

// Path returns a request path in a form that is safe to log. A room link whose "#" was escaped on
// the way sends its room key and access secret as part of the path; they are cut out here. The
// text is short and printable ASCII, so a request cannot fill the log.
func Path(p string) string {
	p = strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e {
			return '?'
		}
		return r
	}, p)
	p = pathValueRe.ReplaceAllString(Redact(p), "${1}${2}"+redacted)
	p = longIDRe.ReplaceAllString(p, redacted)
	if len(p) > maxPath {
		p = p[:maxPath] + "..."
	}
	return p
}

// Method returns a request method for the log. A client can send any word of any length as one, so
// all but the standard ones are logged as "other".
func Method(m string) string {
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodConnect, http.MethodOptions, http.MethodTrace:
		return m
	}
	return "other"
}

// New returns a JSON slog logger writing to w at the given level (debug, info, warn, error).
// Every string attribute — and every error or Stringer attribute, whose text may hold a secret —
// passes through Redact via ReplaceAttr. A byte array, a byte slice and a struct are replaced by
// "[redacted]": they may hold key material or content (FR-OPS-04).
func New(w io.Writer, level string) *slog.Logger {
	lvl := slog.LevelInfo
	switch strings.ToLower(level) {
	case "debug":
		lvl = slog.LevelDebug
	case "info":
		lvl = slog.LevelInfo
	case "warn":
		lvl = slog.LevelWarn
	case "error":
		lvl = slog.LevelError
	}
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{
		Level: lvl,
		ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
			v := a.Value
			if v.Kind() == slog.KindLogValuer {
				v = v.Resolve()
			}
			switch v.Kind() {
			case slog.KindString:
				a.Value = slog.StringValue(Redact(v.String()))
			case slog.KindAny:
				// Errors and Stringers carry text too: redact them like strings.
				switch v.Any().(type) {
				case error, string, fmt.Stringer:
					a.Value = slog.StringValue(Redact(v.String()))
				default:
					if secretShaped(v.Any()) {
						a.Value = slog.StringValue(redacted)
					}
				}
			}
			return a
		},
	})
	return slog.New(h)
}

// secretShaped reports whether a logged value may hold key material or content: a struct, an
// array or slice of bytes, or a pointer to one. Such values are never logged (FR-OPS-04).
func secretShaped(x any) bool {
	v := reflect.ValueOf(x)
	for v.IsValid() {
		switch v.Kind() {
		case reflect.Ptr, reflect.Interface:
			if v.IsNil() {
				return false
			}
			v = v.Elem()
			continue
		case reflect.Struct:
			return true
		case reflect.Array, reflect.Slice:
			return v.Type().Elem().Kind() == reflect.Uint8
		}
		return false
	}
	return false
}
