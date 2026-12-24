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
	// tokenRe matches API tokens (kan_local_…, kan_web_…), the tokens of AI connections (kan_ai_…) and
	// those of an app that signed in (kan_oa_…, kan_or_…).
	tokenRe = regexp.MustCompile(`kan_(local|web|ai|oa|or)_[A-Za-z0-9_-]+`)
	// authRe matches the value of an Authorization header, e.g. "Authorization: Bearer x".
	authRe = regexp.MustCompile(`(?i)(Authorization:\s*(?:Bearer\s+)?)[^\s,;]+`)
	// fragmentRe matches the fragment of an absolute URL, e.g. "https://host/r/abc#k=…".
	fragmentRe = regexp.MustCompile(`(?i)((?:https?|wss?)://[^\s#]*)#[^\s]*`)
	// linkSecretRe matches the secret part of a room link or of the link with a personal code, without
	// its host, also with an escaped "#", e.g. "/r/abc#k=…&t=…", "/r/abc%23k=…" or "/my-boards#c=…".
	linkSecretRe = regexp.MustCompile(`(?i)(#|%(?:25)*23)[ckt](?:=|%(?:25)*3d)[^\s]*`)
	// pathValueRe matches a c=, k= or t= value that ended up in a path without a "#".
	pathValueRe = regexp.MustCompile(`(?i)([^a-z0-9]|^)([ckt](?:=|%(?:25)*3d))[^/]*`)
	// longIDRe matches a run as long as a room key or an access secret (43 characters); the ids in
	// this app's paths have at most 22.
	longIDRe = regexp.MustCompile(`[A-Za-z0-9_-]{40,}`)
)

// codePage is the page that takes a personal code. Whatever follows it in a path may be the code.
const codePage = "/my-boards"

// maxPath is how much of a request path is logged.
const maxPath = 200

// redacted is the placeholder that replaces anything sensitive.
const redacted = "[redacted]"

// Redact replaces, in any string: API tokens and tokens of AI connections (kan_local_… / kan_web_… /
// kan_ai_… / kan_oa_… / kan_or_…), the value of an Authorization header, everything after the "#" of a
// URL and the secret part of a room link or of the link with a personal code without a host, with
// "[redacted]".
func Redact(s string) string {
	s = tokenRe.ReplaceAllString(s, redacted)
	s = authRe.ReplaceAllString(s, "${1}"+redacted)
	s = fragmentRe.ReplaceAllString(s, "${1}#"+redacted)
	s = linkSecretRe.ReplaceAllString(s, "${1}"+redacted)
	return s
}

// Path returns a request path in a form that is safe to log. A room link whose "#" was escaped on
// the way sends its room key and access secret as part of the path; they are cut out here. Of a path
// that begins with /my-boards nothing but that is logged. The text is short and printable ASCII
// without spaces, so a request cannot fill the log.
func Path(p string) string {
	if len(p) >= len(codePage) && strings.EqualFold(p[:len(codePage)], codePage) {
		return codePage
	}
	// A space goes too: a personal code may be written with spaces, and Redact stops at the first one.
	p = strings.Map(func(r rune) rune {
		if r <= 0x20 || r > 0x7e {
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
// passes through Redact via ReplaceAttr. Bytes, a struct, and a list or map that holds bytes, structs
// or values of any type are replaced by "[redacted]": they may hold key material or content
// (FR-OPS-04).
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

// maxNesting is how deep secretShaped looks into a type; a deeper or endless one counts as secret.
const maxNesting = 10

// secretShaped reports whether a logged value may hold key material or content: a struct, or an
// array, slice or map whose innermost elements are bytes, structs or of any type, or a pointer to
// one. Such values are never logged (FR-OPS-04). The handler writes the elements of a list or map
// without asking for their LogValue.
func secretShaped(x any) bool {
	v := reflect.ValueOf(x)
	for v.Kind() == reflect.Ptr || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return false
		}
		v = v.Elem()
	}
	switch v.Kind() {
	case reflect.Struct:
		return true
	case reflect.Array, reflect.Slice, reflect.Map:
	default:
		return false
	}
	elem := v.Type().Elem()
	for range maxNesting {
		switch elem.Kind() {
		case reflect.Ptr, reflect.Array, reflect.Slice, reflect.Map:
			elem = elem.Elem()
		default:
			return elem.Kind() == reflect.Uint8 || elem.Kind() == reflect.Struct || elem.Kind() == reflect.Interface
		}
	}
	return true
}
