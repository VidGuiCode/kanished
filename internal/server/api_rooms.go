package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// createRoomRequest is the body of POST /api/v1/rooms (PROTOCOL.md §6.1). linkVersion is optional:
// omitted → 0 (Phase 1 random secrets), 1 → the join/view secrets are derived from the owner
// secret (PROTOCOL.md §2 "Derived link secrets"). createPassword is the optional room creation
// password (FR-LIMIT-05); it is checked first and never logged, stored or echoed.
type createRoomRequest struct {
	SecretHashes   map[string]string `json:"secretHashes"`
	LinkVersion    *int              `json:"linkVersion"`
	CreatePassword string            `json:"createPassword,omitempty"`
}

// roomInfoResponse is the body of GET /api/v1/rooms/{id} (PROTOCOL.md §6.1). The field set is
// fixed by the struct, so it is tested exactly. linkVersions is present only for the owner.
type roomInfoResponse struct {
	RoomID             string        `json:"roomId"`
	Role               string        `json:"role"`
	CreatedAt          int64         `json:"createdAt"`
	LastActivityAt     int64         `json:"lastActivityAt"`
	ExpiresAt          int64         `json:"expiresAt"`
	InactivityDays     int           `json:"inactivityDays"`
	WebConnectorActive bool          `json:"webConnectorActive"`
	WebConnectorSince  *int64        `json:"webConnectorSince"` // first web token time; null = never (OQ-09)
	Limits             limitsJSON    `json:"limits"`
	SizeBytes          int64         `json:"sizeBytes"`
	FormatVersion      int           `json:"formatVersion"`
	LinkVersions       *linkVersJSON `json:"linkVersions,omitempty"`
	Rights             string        `json:"rights,omitempty"`       // only when the caller is an API token
	ActiveTokens       []string      `json:"activeTokens,omitempty"` // as above: the ids of the room's active tokens
}

// linkVersJSON is the linkVersions block of the room info (owner only, PROTOCOL.md §6.1).
type linkVersJSON struct {
	View int `json:"view"`
	Edit int `json:"edit"`
}

// limitsJSON is the limits block of the room info response.
type limitsJSON struct {
	MaxCardsPerRoom    int   `json:"maxCardsPerRoom"`
	MaxColumnsPerBoard int   `json:"maxColumnsPerBoard"`
	MaxRoomSize        int64 `json:"maxRoomSize"`
}

// handleCreateRoom answers POST /api/v1/rooms (no auth): it creates a room with a fresh id and
// the three secret hashes → 201 {"roomId": "…"}. When the server has a create password, a missing
// or wrong createPassword → 403 create_password_required before any other check.
func (s *Server) handleCreateRoom(w http.ResponseWriter, r *http.Request) {
	var req createRoomRequest
	if !decodeJSON(w, r, apiBodyLimit, &req) {
		return
	}
	if ok, message := checkCreatePassword(s.cfg.CreatePassword, req.CreatePassword); !ok {
		httpx.WriteError(w, http.StatusForbidden, "create_password_required", message)
		return
	}
	req.CreatePassword = "" // later code cannot use it
	if len(req.SecretHashes) != 3 {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "secretHashes must have exactly view, edit and owner")
		return
	}
	linkVersion := 0
	if req.LinkVersion != nil {
		if *req.LinkVersion != 0 && *req.LinkVersion != 1 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "linkVersion must be 0 or 1")
			return
		}
		linkVersion = *req.LinkVersion
	}
	hashes := map[store.Role]string{}
	seen := map[string]bool{}
	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		h, ok := req.SecretHashes[string(role)]
		if !ok {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "secretHashes."+string(role)+" is required")
			return
		}
		if !hashRe.MatchString(h) {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "secretHashes."+string(role)+" must be 64 lowercase hex characters")
			return
		}
		if seen[h] {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "secret hashes must be distinct")
			return
		}
		seen[h] = true
		hashes[role] = h
	}

	roomID, ok := s.createRoomCapped(w, r, hashes, linkVersion)
	if !ok {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]string{"roomId": roomID})
}

// createRoomCapped creates the room when the server is below its room count and total storage
// caps (FR-LIMIT-01). The count check and the creation run under createMu, so two creations at the
// same time cannot both pass the count. On a refusal it writes the error and returns ok=false.
func (s *Server) createRoomCapped(w http.ResponseWriter, r *http.Request, hashes map[store.Role]string, linkVersion int) (string, bool) {
	s.createMu.Lock()
	defer s.createMu.Unlock()
	// Serialise reservation and rollback too, so a failed creation always
	// releases its own slot, even for simultaneous requests from one network.
	key := s.clientKey(r)
	if ok, retry := s.daily.Take(key); !ok {
		s.metrics.Refused(metrics.LimitRoomsPerIP)
		writeDailyLimited(w, retry, "Too many rooms were created from your network today.")
		return "", false
	}
	created := false
	defer func() {
		if !created {
			s.daily.Release(key)
		}
	}()
	n, err := s.st.CountRooms(r.Context())
	if err != nil {
		s.writeStoreError(w, err)
		return "", false
	}
	if n >= s.cfg.MaxRooms {
		s.metrics.Refused(metrics.LimitRooms)
		httpx.WriteError(w, http.StatusForbidden, "room_limit_reached",
			fmt.Sprintf("This server has reached its limit of %d rooms. Try again later or ask the server's operator.", s.cfg.MaxRooms))
		return "", false
	}
	used, err := s.storage.Get(r.Context())
	if err != nil {
		s.writeStoreError(w, err)
		return "", false
	}
	if used >= s.cfg.MaxTotalStorage {
		s.writeStorageFull(w, storageFullCreateMessage)
		return "", false
	}
	roomID, err := crypto.NewID(16)
	if err != nil {
		s.log.Error("generate room id", "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return "", false
	}
	err = s.writer.CreateRoom(r.Context(), roomID, hashes, linkVersion, s.nowMillis())
	if errors.Is(err, store.ErrRoomExists) {
		// Astronomically unlikely; retry once with a fresh id.
		if roomID, err = crypto.NewID(16); err == nil {
			err = s.writer.CreateRoom(r.Context(), roomID, hashes, linkVersion, s.nowMillis())
		}
	}
	if errors.Is(err, store.ErrStorageFull) {
		s.writeStorageFull(w, storageFullCreateMessage)
		return "", false
	}
	if err != nil {
		s.writeStoreError(w, err)
		return "", false
	}
	created = true
	s.metrics.RoomsCreated.Inc()
	return roomID, true
}

// handleRoomInfo answers GET /api/v1/rooms/{id} (view role) with the room info of PROTOCOL.md
// §6.1. It records room activity first, so the answer holds the timer this visit has just reset.
func (s *Server) handleRoomInfo(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	s.touch(r.Context(), roomID)
	info, err := s.roomInfo(r.Context(), roomID, cred)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, info)
}

// patchRoomRequest is the body of PATCH /api/v1/rooms/{id}. The field stays raw, so that every wrong value
// gets the answer that names the allowed ones.
type patchRoomRequest struct {
	InactivityDays json.RawMessage `json:"inactivityDays"`
}

// handlePatchRoom answers PATCH /api/v1/rooms/{id} (owner role) with the room info: it sets after how many
// days without activity the room is deleted, and tells the open streams. It is room activity.
func (s *Server) handlePatchRoom(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleOwner)
	if !ok {
		return
	}
	var req patchRoomRequest
	if !decodeJSON(w, r, apiBodyLimit, &req) {
		return
	}
	var days int
	err := json.Unmarshal(req.InactivityDays, &days)
	if err != nil {
		err = store.ErrBadInactivity
	} else {
		err = s.writer.SetInactivity(r.Context(), roomID, cred, days, s.nowMillis())
	}
	if errors.Is(err, store.ErrBadInactivity) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "inactivityDays must be 7, 30, 90 or 180")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	s.touch(r.Context(), roomID)
	s.publishRoomInfo(r.Context(), roomID)
	info, err := s.roomInfo(r.Context(), roomID, cred)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, info)
}

// handleDeleteRoom answers DELETE /api/v1/rooms/{id} → 204: the owner link burns the room (PROTOCOL.md §8).
// With ?ifLastSeq=<seq> only while the room has no newer event, so a change that the browser has not seen is not
// lost. A body is not read.
func (s *Server) handleDeleteRoom(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	if cred.Role != store.RoleOwner {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "Only the owner link can burn this room.")
		return
	}
	var err error
	if q := r.URL.Query(); q.Has("ifLastSeq") {
		lastSeq, parseErr := strconv.ParseInt(q.Get("ifLastSeq"), 10, 64)
		if parseErr != nil || lastSeq < 0 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "ifLastSeq must be a whole number ≥ 0")
			return
		}
		err = s.lifecycle.BurnAt(r.Context(), roomID, lastSeq)
	} else {
		err = s.lifecycle.Burn(r.Context(), roomID)
	}
	if errors.Is(err, store.ErrFilesRemain) {
		// The store has logged why.
		httpx.WriteError(w, http.StatusInternalServerError, "files_remain",
			"The room is gone for everybody, but the server could not delete its files yet. It keeps trying.")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// roomInfo returns the room info of PROTOCOL.md §6.1 as cred may see it.
func (s *Server) roomInfo(ctx context.Context, roomID string, cred store.Credential) (roomInfoResponse, error) {
	m, err := s.lifecycle.Meta(ctx, roomID)
	if err != nil {
		return roomInfoResponse{}, err
	}
	// linkVersions only for the owner: the join/view link versions let the owner rebuild the
	// links from the owner secret (PROTOCOL.md §2, §6.1); other roles get no such field.
	var lvs *linkVersJSON
	if cred.Role == store.RoleOwner {
		lvs = &linkVersJSON{View: m.LinkVersions.View, Edit: m.LinkVersions.Edit}
	}
	var since *int64
	if m.WebConnectorSince != 0 {
		since = &m.WebConnectorSince
	}
	rights := ""
	var active []string
	if cred.TokenID != "" {
		rights = cred.Rights
		if active, err = s.activeTokens(ctx, roomID); err != nil {
			return roomInfoResponse{}, err
		}
	}
	return roomInfoResponse{
		RoomID:             m.ID,
		Role:               string(cred.Role),
		CreatedAt:          m.CreatedAt,
		LastActivityAt:     m.LastActivityAt,
		ExpiresAt:          s.lifecycle.ExpiresAt(m),
		InactivityDays:     room.InactivityDays(m),
		WebConnectorActive: m.WebConnectorActive,
		WebConnectorSince:  since,
		Limits: limitsJSON{
			MaxCardsPerRoom:    s.cfg.MaxCardsPerRoom,
			MaxColumnsPerBoard: s.cfg.MaxColumnsPerBoard,
			MaxRoomSize:        s.cfg.MaxRoomSize,
		},
		SizeBytes:     m.SizeBytes,
		FormatVersion: s.formatVersion,
		LinkVersions:  lvs,
		Rights:        rights,
		ActiveTokens:  active,
	}, nil
}

// activeTokens returns the ids of the room's active API tokens, never nil. The tools of an agent use them
// to mark the members whose token was revoked.
func (s *Server) activeTokens(ctx context.Context, roomID string) ([]string, error) {
	list, err := s.st.Tokens(ctx, roomID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(list))
	for _, t := range list {
		ids = append(ids, t.ID)
	}
	return ids, nil
}

func dailyWait(retry time.Duration) string {
	unit, duration := "hour", time.Hour
	if retry < time.Hour {
		unit, duration = "minute", time.Minute
	}
	n := max(1, int(math.Ceil(float64(retry)/float64(duration))))
	if n != 1 {
		unit += "s"
	}
	return fmt.Sprintf("%d %s", n, unit)
}

func formatMB(bytes int64) string { return fmt.Sprint(max(1, bytes/(1<<20))) }
