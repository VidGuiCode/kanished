package server

import (
	"net/http"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/store"
)

// Messages of the 507 storage_full answers (FR-LIMIT-01, FR-LIMIT-04).
const (
	storageFullCreateMessage = "This server's storage is full. Try again later or ask the server's operator."
	storageFullEventMessage  = "This server's storage is full. Your change was not saved."
	storageFullMessage       = "This server's storage is full."
)

// refuseEventWhenFull answers a new event with 507 storage_full when the data folder holds
// cfg.MaxTotalStorage bytes or more. An event id that is already stored is an idempotent retry
// with no new data: it is answered 200 with its seq and ts as usual. cred must still be valid, as
// for a stored event. It returns true when it
// wrote the response.
func (s *Server) refuseEventWhenFull(w http.ResponseWriter, r *http.Request, roomID string, cred store.Credential, eventID string) bool {
	used, err := s.storage.Get(r.Context())
	if err != nil {
		s.writeStoreError(w, err)
		return true
	}
	if used < s.cfg.MaxTotalStorage {
		return false
	}
	seq, ts, found, err := s.st.EventByID(r.Context(), roomID, cred, eventID)
	if err != nil {
		s.writeStoreError(w, err)
		return true
	}
	if found {
		s.touch(r.Context(), roomID)
		httpx.WriteJSON(w, http.StatusOK, postEventResponse{Seq: seq, TS: ts})
		return true
	}
	httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", storageFullEventMessage)
	return true
}
