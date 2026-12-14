// Package logging provides Kanished's JSON logger and the redaction helper that keeps secrets,
// tokens, keys and link fragments out of log lines.
package logging

import (
	"fmt"
	"io"
	"log/slog"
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
)

// redacted is the placeholder that replaces anything sensitive.
const redacted = "[redacted]"

// Redact replaces, in any string: API tokens (kan_local_… / kan_web_…), the value of an
// Authorization header, and everything after the "#" of a URL, with "[redacted]".
func Redact(s string) string {
	s = tokenRe.ReplaceAllString(s, redacted)
	s = authRe.ReplaceAllString(s, "${1}"+redacted)
	s = fragmentRe.ReplaceAllString(s, "${1}#"+redacted)
	return s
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
