package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/store"
)

// hashRe matches a secret hash: 64 lowercase hex characters (PROTOCOL.md §2).
var hashRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// apiBodyLimit is the request body limit of PROTOCOL.md §6 (128 KiB); the snapshot PUT
// uses 8 MiB, the routes of the sealed records have their own (api_records.go).
const apiBodyLimit = 128 * 1024

// decodeJSON decodes one JSON request body into v with a size limit. Content-Type must be
// application/json (parameters allowed), unknown fields and trailing data are rejected. It
// writes the error response itself and returns false on failure; errors never echo values, only
// field names. A large body takes memory as it arrives; without it the answer is 429 (D-030).
func decodeJSON(w http.ResponseWriter, r *http.Request, limit int64, v any) bool {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "Content-Type must be application/json")
		return false
	}
	if isCompressed(r) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", compressedBody)
		return false
	}
	body := limitBody(w, r, limit)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	err = dec.Decode(v)
	trailing := false
	if err == nil {
		// Only one token of what follows: a list that is decoded needs up to 50 times the memory of its text.
		var syntax *json.SyntaxError
		if _, err = dec.Token(); err == io.EOF { // nothing after the one JSON value
			err = nil
		} else {
			trailing = err == nil || errors.As(err, &syntax)
		}
	}
	if body.arrived() {
		writeBusy(w)
		return false
	}
	if trailing {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "unexpected data after JSON body")
		return false
	}
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body is too large")
			return false
		}
		if name, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "unknown field "+strings.Trim(name, `"`))
			return false
		}
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "malformed JSON body")
		return false
	}
	return true
}

// bearerHash returns the hash of the access secret in the Authorization header, or false when the
// header is missing or malformed.
func bearerHash(r *http.Request) (string, bool) {
	scheme, token, found := strings.Cut(r.Header.Get("Authorization"), " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || token == "" || strings.ContainsAny(token, " \t") {
		return "", false
	}
	secret, err := crypto.DecodeB64U(token)
	if err != nil || len(secret) != 32 {
		return "", false
	}
	return crypto.HashSecret(secret), true
}

// authenticate checks the bearer access secret of a room request against the credential's role
// (PROTOCOL.md §2, §6.2). It writes the error response itself and returns ok=false on failure.
// It does not record room activity; for an API token it records the token's last use. A token's
// role is its stored role (read → view, edit → edit), so every role check holds for tokens too. A
// token of kind web gets 403 on every room route. The secret, its hash and the header value never
// reach a log line or an error message.
func (s *Server) authenticate(w http.ResponseWriter, r *http.Request, need store.Role) (roomID string, cred store.Credential, ok bool) {
	roomID = r.PathValue("id")
	if !crypto.ValidRoomID(roomID) {
		// No 400: do not help id probing. Every failed authentication is charged (P3-12).
		if !s.chargeFailedAuth(w, r) {
			return "", store.Credential{}, false
		}
		httpx.WriteError(w, http.StatusNotFound, "room_not_found", "room not found")
		return "", store.Credential{}, false
	}
	hash, found := bearerHash(r)
	if !found {
		if !s.chargeFailedAuth(w, r) {
			return "", store.Credential{}, false
		}
		httpx.WriteError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid credential")
		return "", store.Credential{}, false
	}
	cred, err := s.st.Authenticate(r.Context(), roomID, hash)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) || errors.Is(err, store.ErrRoomNotFound) {
			if !s.chargeFailedAuth(w, r) {
				return "", store.Credential{}, false
			}
		}
		s.writeStoreError(w, err)
		return "", store.Credential{}, false
	}
	if !s.allowCredential(w, r, roomID, cred) {
		return "", store.Credential{}, false
	}
	if cred.Kind == "web" {
		// Before TouchToken: a refused request is no use of the token and does not prolong its life.
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "This token works only through an AI connection.")
		return "", store.Credential{}, false
	}
	if !cred.Role.Allows(need) {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "this link does not allow this action")
		return "", store.Credential{}, false
	}
	if cred.TokenID != "" {
		// Last used (FR-TOKEN-06); the store writes at most once per minute per token.
		if err := s.st.TouchToken(r.Context(), roomID, cred.TokenID, s.nowMillis()); err != nil {
			s.log.Warn("touch token", "room", roomID, "error", err)
		}
	}
	return roomID, cred, true
}

// touch records room activity (PROTOCOL.md §6 "Room activity"); an error is logged with the room
// id and a fixed text and does not fail the request. A room that is gone meanwhile needs no timer.
func (s *Server) touch(ctx context.Context, roomID string) {
	if err := s.lifecycle.Touch(ctx, roomID); err != nil && !errors.Is(err, store.ErrRoomNotFound) {
		s.log.Warn("touch room", "room", roomID, "error", err)
	}
}

// writeStoreError maps store errors to the PROTOCOL.md §10 error responses. Unknown errors are
// logged and answered with 500 without details.
func (s *Server) writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrRoomNotFound):
		httpx.WriteError(w, http.StatusNotFound, "room_not_found", "room not found")
	case errors.Is(err, store.ErrUnauthorized):
		httpx.WriteError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid credential")
	case errors.Is(err, store.ErrForbidden):
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "This access no longer allows changes.")
	case errors.Is(err, store.ErrConflict):
		httpx.WriteError(w, http.StatusConflict, "conflict", "conflicting state")
	case errors.Is(err, store.ErrBadInput):
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "invalid request")
	case errors.Is(err, store.ErrStorageFull):
		s.writeStorageFull(w, storageFullMessage)
	case errors.Is(err, store.ErrRoomFull):
		s.metrics.Refused(metrics.LimitRoomSize)
		httpx.WriteError(w, http.StatusInsufficientStorage, "room_full", "This room has reached its size limit ("+config.FormatSize(s.cfg.MaxRoomSize)+"). No more changes can be saved.")
	case errors.Is(err, store.ErrClosed):
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "storage is unavailable")
	default:
		s.log.Error("store error", "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
	}
}

// noStoreAPI sets Cache-Control: no-store on every /api/, /mcp, /oauth/ and /.well-known/ response. Three
// answers replace it (PROTOCOL.md §7, §12): the page /oauth/authorize and a stream with "no-cache", the
// metadata with "max-age=300".
func noStoreAPI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") || isOAuthPath(r.URL.Path) || r.URL.Path == mcpPath {
			w.Header().Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

// validEventID reports whether s is a 22-char base64url event id (16 bytes).
func validEventID(s string) bool {
	b, err := crypto.DecodeB64U(s)
	return err == nil && len(b) == 16
}

// checkBlobFormat checks only the outer blob format (base64url, ≥ 29 bytes, version 0x01) — the
// server cannot and does not decrypt (PROTOCOL.md §3).
func checkBlobFormat(blob string) error {
	bad := errors.New("not a valid encrypted blob")
	const part = 4096 // decoded in parts of whole groups, so a large snapshot is not copied
	for first := true; first || blob != ""; first = false {
		n := min(part, len(blob))
		raw, err := crypto.DecodeB64U(blob[:n])
		if err != nil || first && (len(raw) < 1+12+16 || raw[0] != 0x01) {
			return bad
		}
		blob = blob[n:]
	}
	return nil
}

// nowMillis is the server clock in milliseconds (PROTOCOL.md §1).
func (s *Server) nowMillis() int64 {
	return s.now().UnixMilli()
}
