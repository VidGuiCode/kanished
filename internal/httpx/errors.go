// Package httpx holds the shared HTTP response helpers: JSON bodies and the uniform JSON error
// format {"error":{"code":"snake_case","message":"plain words"}}.
package httpx

import (
	"encoding/json"
	"net/http"
)

// WriteJSON writes v as a JSON response with the given status code.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	// A failed encode means the client connection is gone; the status line is already sent.
	_ = json.NewEncoder(w).Encode(v)
}

// WriteError writes the uniform JSON error body with the given status code. code is a snake_case
// string (e.g. "not_found", "internal"); message is plain words and must never contain secrets,
// tokens, keys, content or display names.
func WriteError(w http.ResponseWriter, status int, code, message string) {
	WriteJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}
