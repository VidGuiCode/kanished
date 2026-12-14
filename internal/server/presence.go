package server

import (
	"encoding/json"
	"net/http"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// presenceBodyLimit is the request body limit of POST …/presence: 2 KiB (PROTOCOL.md §7).
const presenceBodyLimit = 2048

// presenceBlobLimit is the max length of the presence blob in characters: 1 KiB (PROTOCOL.md §7).
const presenceBlobLimit = 1024

// presenceRequest is the body of POST /api/v1/rooms/{id}/presence.
type presenceRequest struct {
	Blob string `json:"blob"`
}

// handlePresence answers POST /api/v1/rooms/{id}/presence (view role and up): it validates the
// encrypted blob's outer format only (the server never decrypts it), relays it to the room's open
// streams as event: presence and returns 204. Nothing is written to the store, nothing about the
// blob is logged, and presence is not room activity (PROTOCOL.md §6, §7).
func (s *Server) handlePresence(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	var req presenceRequest
	if !decodeJSON(w, r, presenceBodyLimit, &req) {
		return
	}
	if req.Blob == "" {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "blob is required")
		return
	}
	if len(req.Blob) > presenceBlobLimit {
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "presence blob is over 1 KiB")
		return
	}
	if err := checkBlobFormat(req.Blob); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "blob is not a valid encrypted blob")
		return
	}
	// A map[string]string always marshals; the error branch is only a guard.
	data, err := json.Marshal(map[string]string{"actor": cred.ID, "blob": req.Blob})
	if err != nil {
		s.log.Error("presence: marshal relay", "room", roomID, "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return
	}
	s.hub.Publish(roomID, room.Message{Event: "presence", Data: data})
	w.WriteHeader(http.StatusNoContent)
}
