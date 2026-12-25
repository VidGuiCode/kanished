package server

import (
	"errors"
	"net/http"
	"regexp"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/store"
)

// replaceLinkRe matches the body's secretHash: 64 lowercase hex characters (PROTOCOL.md §2).
var replaceLinkRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// maxLinkVersion is the highest link version the server accepts. A link is reset by hand, so a
// value beyond this is a broken client, not a real reset (PROTOCOL.md §2, §6.1).
const maxLinkVersion = 1_000_000

// replaceLinkRequest is the body of POST /api/v1/rooms/{id}/links/{role}: the hash of the next
// derived secret and its version. The secret itself never leaves the browser (PROTOCOL.md §2).
type replaceLinkRequest struct {
	SecretHash string `json:"secretHash"`
	Version    int    `json:"version"`
}

// handleReplaceLink answers POST /api/v1/rooms/{id}/links/{role} (owner role): it swaps the hash and
// the link version of the view or join link, then disconnects that link's open streams, so the old
// link stops working at once (FR-LINK-05, PROTOCOL.md §6.1). The version must be the stored one
// plus one; a reset from another owner device therefore fails with 409 instead of overwriting, and so
// does the same reset sent again: the client finds out whether its own attempt was stored. A
// reset is not room activity (PROTOCOL.md §6).
func (s *Server) handleReplaceLink(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleOwner)
	if !ok {
		return
	}
	role := store.Role(r.PathValue("role"))
	if role != store.RoleView && role != store.RoleEdit {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "only the view or join link can be reset")
		return
	}
	var req replaceLinkRequest
	if !decodeJSON(w, r, apiBodyLimit, &req) {
		return
	}
	if !replaceLinkRe.MatchString(req.SecretHash) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "secretHash must be 64 lowercase hex characters")
		return
	}
	if req.Version < 1 || req.Version > maxLinkVersion {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "version must be between 1 and 1000000")
		return
	}
	err := s.st.ReplaceLink(r.Context(), roomID, cred, role, req.SecretHash, req.Version)
	if errors.Is(err, store.ErrConflict) {
		httpx.WriteError(w, http.StatusConflict, "conflict", "This link was reset on another device. Reload and try again.")
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	// The old link's open streams end here: they reconnect, get 401 and the client shows the
	// replaced page (P2-18).
	s.hub.DisconnectActor(roomID, "link:"+string(role))
	// Another page of the owner may still show the old link: the message makes it ask for the versions.
	s.publishRoomInfo(r.Context(), roomID)
	// No room activity: the list in PROTOCOL.md §6 "Room activity" is exclusive ("Only these reset
	// a room's last-activity time") and does not name a link reset, so a reset leaves
	// lastActivityAt unchanged — like the stream, presence and the GETs do. A reset changes a hash,
	// not the room's content.
	w.WriteHeader(http.StatusNoContent)
}
