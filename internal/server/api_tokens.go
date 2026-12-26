package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// tokenBodyLimit is the body limit of POST /rooms/{id}/tokens.
const tokenBodyLimit = 8 << 10

// nameBlobRe is a token name blob's alphabet (base64url, PROTOCOL.md §9); the length (1–1024) is
// checked apart, because Go's regexp allows at most 1000 repetitions.
var nameBlobRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// maxNameBlob is the longest token name blob.
const maxNameBlob = 1024

// createTokenRequest is the body of POST /rooms/{id}/tokens (PROTOCOL.md §6.1). There is no burn
// field: tokens have no burn right (OQ-10), and an unknown field is refused by decodeJSON.
type createTokenRequest struct {
	SecretHash string `json:"secretHash"`
	Kind       string `json:"kind"`
	Rights     string `json:"rights"`
	NameBlob   string `json:"nameBlob"`
}

// tokenJSON is one item of the token list. CreatedBy is set for the owner link only (OQ-19).
type tokenJSON struct {
	TokenID    string         `json:"tokenId"`
	Kind       string         `json:"kind"`
	Rights     string         `json:"rights"`
	NameBlob   string         `json:"nameBlob"`
	CreatedAt  int64          `json:"createdAt"`
	LastUsedAt *int64         `json:"lastUsedAt"`
	CreatedBy  *createdByJSON `json:"createdBy,omitempty"`
}

// createdByJSON names the link that created a token: its role and link version.
type createdByJSON struct {
	Role        string `json:"role"`
	LinkVersion int    `json:"linkVersion"`
}

// authenticateTokenManager authenticates a token-management request: only the edit link and the
// owner link may list, create and revoke tokens (PROTOCOL.md §6.2). An API token gets 403 with a
// sentence that says so; the view link gets the usual 403.
func (s *Server) authenticateTokenManager(w http.ResponseWriter, r *http.Request) (string, store.Credential, bool) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return "", store.Credential{}, false
	}
	if cred.TokenID != "" || cred.Kind != "" {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "API tokens cannot manage tokens. Use the room's edit or owner link.")
		return "", store.Credential{}, false
	}
	if !cred.Role.Allows(store.RoleEdit) {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "this link does not allow this action")
		return "", store.Credential{}, false
	}
	return roomID, cred, true
}

// handleListTokens answers GET /api/v1/rooms/{id}/tokens: the active tokens, never a hash. It
// does not record activity.
func (s *Server) handleListTokens(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticateTokenManager(w, r)
	if !ok {
		return
	}
	list, err := s.st.Tokens(r.Context(), roomID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	out := make([]tokenJSON, 0, len(list))
	for _, t := range list {
		item := tokenJSON{TokenID: t.ID, Kind: t.Kind, Rights: t.Rights, NameBlob: t.NameBlob, CreatedAt: t.CreatedAt}
		if t.LastUsedAt != 0 {
			lu := t.LastUsedAt
			item.LastUsedAt = &lu
		}
		if cred.Role == store.RoleOwner {
			item.CreatedBy = &createdByJSON{Role: t.CreatedByRole, LinkVersion: t.CreatedByLinkVersion}
		}
		out = append(out, item)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string][]tokenJSON{"tokens": out})
}

// validateTokenRequest returns the 400 message for the first invalid field, or "".
func validateTokenRequest(req createTokenRequest) string {
	switch {
	case !hashRe.MatchString(req.SecretHash):
		return "secretHash must be 64 lowercase hex characters"
	case req.Kind != "local" && req.Kind != "web":
		return "kind must be local or web"
	case req.Rights != "read" && req.Rights != "edit":
		return "rights must be read or edit"
	case len(req.NameBlob) > maxNameBlob || !nameBlobRe.MatchString(req.NameBlob):
		return "nameBlob must be 1 to 1024 base64url characters"
	}
	return ""
}

// handleCreateToken answers POST /api/v1/rooms/{id}/tokens → 201 {"tokenId"}. Only the owner link
// creates web connector tokens (OQ-08). It records room activity and, for a web token, sends the
// room message to the open streams.
func (s *Server) handleCreateToken(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticateTokenManager(w, r)
	if !ok {
		return
	}
	var req createTokenRequest
	if !decodeJSON(w, r, tokenBodyLimit, &req) {
		return
	}
	if msg := validateTokenRequest(req); msg != "" {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", msg)
		return
	}
	if req.Kind == "web" && cred.Role != store.RoleOwner {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "Only the owner can create a web connector token.")
		return
	}
	// Like a new event, a new token needs space on the server; the store checks the room's own limit.
	used, err := s.storage.Get(r.Context())
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if used >= s.cfg.MaxTotalStorage {
		httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", storageFullMessage)
		return
	}
	s.clockTrusted() // a new token ends the old web tokens for good
	tokenID, err := s.st.CreateToken(r.Context(), roomID, cred, store.NewToken{
		SecretHash:           req.SecretHash,
		Kind:                 req.Kind,
		Rights:               req.Rights,
		NameBlob:             req.NameBlob,
		CreatedByRole:        string(cred.Role),
		CreatedByLinkVersion: cred.LinkVersion,
	}, s.cfg.MaxTokensPerRoom, s.nowMillis())
	switch {
	case errors.Is(err, store.ErrTokenLimit):
		httpx.WriteError(w, http.StatusForbidden, "token_limit_reached",
			fmt.Sprintf("This room already has %d API tokens. Revoke one to create another.", s.cfg.MaxTokensPerRoom))
		return
	case errors.Is(err, store.ErrConflict):
		httpx.WriteError(w, http.StatusConflict, "conflict", "secretHash is already in use")
		return
	case err != nil:
		s.writeStoreError(w, err)
		return
	}
	s.storage.Add(int64(len(req.NameBlob)))
	s.touch(r.Context(), roomID)
	if req.Kind == "web" {
		s.publishRoomInfo(r.Context(), roomID)
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]string{"tokenId": tokenID})
}

// validTokenID reports whether s is an 11-character base64url token id (8 bytes).
func validTokenID(s string) bool {
	b, err := crypto.DecodeB64U(s)
	return err == nil && len(b) == 8 && len(s) == 11
}

// handleRevokeToken answers DELETE /api/v1/rooms/{id}/tokens/{tokenId} → 204. The token's open
// streams end at once and its next request is 401 (FR-TOKEN-06).
func (s *Server) handleRevokeToken(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticateTokenManager(w, r)
	if !ok {
		return
	}
	tokenID := r.PathValue("tokenId")
	if !validTokenID(tokenID) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "tokenId must be 11 base64url characters")
		return
	}
	// The kind decides whether the room message goes out; an unknown id is answered by RevokeToken.
	list, err := s.st.Tokens(r.Context(), roomID)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	web := false
	for _, t := range list {
		if t.ID == tokenID {
			web = t.Kind == "web"
		}
	}
	err = s.st.RevokeToken(r.Context(), roomID, cred, tokenID, s.nowMillis())
	if errors.Is(err, store.ErrTokenNotFound) {
		httpx.WriteError(w, http.StatusNotFound, "not_found", "token not found")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	s.hub.DisconnectActor(roomID, "token:"+tokenID)
	s.touch(r.Context(), roomID)
	if web {
		s.publishRoomInfo(r.Context(), roomID)
	}
	w.WriteHeader(http.StatusNoContent)
}

// tokenRightsRequest is the body of PATCH /rooms/{id}/tokens/{tokenId}.
type tokenRightsRequest struct {
	Rights string `json:"rights"`
}

// handleTokenRights answers PATCH /api/v1/rooms/{id}/tokens/{tokenId} → 204: the owner link changes
// the rights of a web token, which count from its next call. It records room activity. The room
// message says nothing about rights, so none is sent.
func (s *Server) handleTokenRights(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticateTokenManager(w, r)
	if !ok {
		return
	}
	if cred.Role != store.RoleOwner {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "Only the owner can change what an AI app may do.")
		return
	}
	tokenID := r.PathValue("tokenId")
	if !validTokenID(tokenID) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "tokenId must be 11 base64url characters")
		return
	}
	var req tokenRightsRequest
	if !decodeJSON(w, r, tokenBodyLimit, &req) {
		return
	}
	if req.Rights != "read" && req.Rights != "edit" {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "rights must be read or edit")
		return
	}
	err := s.st.SetTokenRights(r.Context(), roomID, cred, tokenID, req.Rights, s.nowMillis())
	switch {
	case errors.Is(err, store.ErrTokenNotFound):
		httpx.WriteError(w, http.StatusNotFound, "not_found", "token not found")
		return
	case errors.Is(err, store.ErrTokenKind):
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "The rights of a local token cannot be changed. Create a new one.")
		return
	case err != nil:
		s.writeStoreError(w, err)
		return
	}
	s.touch(r.Context(), roomID)
	w.WriteHeader(http.StatusNoContent)
}

// publishRoomInfo sends the room's timer and web-connector state to its open streams as a "room"
// message (PROTOCOL.md §7). The change is stored, so they hear of it also when whoever asked for it is gone.
func (s *Server) publishRoomInfo(ctx context.Context, roomID string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if ev, ok := s.roomEvent(ctx, roomID); ok {
		s.hub.PublishRoom(roomID, ev)
	}
}

// roomEvent returns the data of a "room" message, with the values of the room info. An error is logged
// with the room id; there is nothing to send then.
func (s *Server) roomEvent(ctx context.Context, roomID string) (room.RoomEvent, bool) {
	m, err := s.lifecycle.Meta(ctx, roomID)
	if err != nil {
		s.log.Warn("read room info for the streams", "room", roomID, "error", err)
		return room.RoomEvent{}, false
	}
	return room.RoomEvent{
		ExpiresAt:          s.lifecycle.ExpiresAt(m),
		InactivityDays:     room.InactivityDays(m),
		WebConnectorActive: m.WebConnectorActive,
		WebConnectorSince:  m.WebConnectorSince,
	}, true
}
