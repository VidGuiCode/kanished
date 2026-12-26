package server

import (
	"net/http"

	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/metrics"
)

// Messages of the 507 storage_full answers (FR-LIMIT-01, FR-LIMIT-04).
const (
	storageFullCreateMessage = "This server's storage is full. Try again later or ask the server's operator."
	storageFullEventMessage  = "This server's storage is full. Your change was not saved."
	storageFullMessage       = "This server's storage is full."
)

// writeStorageFull answers 507 storage_full and counts it.
func (s *Server) writeStorageFull(w http.ResponseWriter, message string) {
	s.metrics.Refused(metrics.LimitStorage)
	httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", message)
}
