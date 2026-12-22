package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// eventBlobLimit is the max encoded blob size of one event: 64 KiB (PROTOCOL.md §4.1).
const eventBlobLimit = 64 * 1024

// snapshotBodyLimit is the request body limit of PUT …/snapshot: 8 MiB (PROTOCOL.md §6.1).
const snapshotBodyLimit = 8 * 1024 * 1024

// postEventRequest is the body of POST /api/v1/rooms/{id}/events.
type postEventRequest struct {
	ID   string `json:"id"`
	Blob string `json:"blob"`
}

// postEventResponse is the body of a successful POST …/events: 201 new, 200 idempotent retry.
type postEventResponse struct {
	Seq int64 `json:"seq"`
	TS  int64 `json:"ts"`
}

// listEventsResponse is the body of GET /api/v1/rooms/{id}/events.
type listEventsResponse struct {
	Events  []events.Envelope `json:"events"`
	LastSeq int64             `json:"lastSeq"`
}

// snapshotResponse is the body of GET/PUT …/snapshot. Blob is null when no snapshot exists, and
// FormatVersion is then 0 (PROTOCOL.md §6.1).
type snapshotResponse struct {
	UpToSeq       int64   `json:"upToSeq"`
	Blob          *string `json:"blob"`
	FormatVersion int     `json:"formatVersion"`
}

// putSnapshotRequest is the body of PUT /api/v1/rooms/{id}/snapshot. FormatVersion is optional:
// a client written before the format version existed sends none and means 1 (PROTOCOL.md §6.1).
type putSnapshotRequest struct {
	UpToSeq       int64  `json:"upToSeq"`
	Blob          string `json:"blob"`
	FormatVersion *int   `json:"formatVersion"`
}

// handlePostEvent answers POST /api/v1/rooms/{id}/events (edit role). New event → 201, same id
// again → 200 with the existing seq (PROTOCOL.md §4.1). It records room activity. Each newly
// stored event is published to the room's open streams (P2-01); the append and the publish happen
// under the room lock so concurrent posts reach the streams in seq order.
func (s *Server) handlePostEvent(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleEdit)
	if !ok {
		return
	}
	var req postEventRequest
	if !decodeJSON(w, r, apiBodyLimit, &req) {
		return
	}
	if !validEventID(req.ID) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "id must be 16 random bytes in base64url")
		return
	}
	if len(req.Blob) > eventBlobLimit {
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "event is too large")
		return
	}
	if err := checkBlobFormat(req.Blob); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "blob is not a valid encrypted blob")
		return
	}
	if done := s.refuseEventWhenFull(w, r, roomID, cred, req.ID); done {
		return
	}
	var seq, ts int64
	var existed bool
	err := s.hub.WithRoomLock(roomID, func() error {
		var err error
		seq, ts, existed, err = s.writer.AppendEvent(r.Context(), roomID, req.ID, cred, req.Blob, s.nowMillis())
		if err != nil {
			return err
		}
		if !existed {
			// Publish only a newly stored event, never a retried one. The envelope is the same
			// struct and JSON the GET /events handler returns (PROTOCOL.md §4.1, §7).
			b, merr := json.Marshal(events.Envelope{Seq: seq, ID: req.ID, Actor: cred.ID, TS: ts, Blob: req.Blob})
			if merr != nil {
				// The event is stored; clients catch up on reconnect. No content in the log.
				s.log.Error("publish event: marshal envelope", "room", roomID, "error", merr)
			} else {
				s.hub.Publish(roomID, room.Message{Event: "event", Seq: seq, Data: b})
			}
		}
		return nil
	})
	if errors.Is(err, store.ErrStorageFull) {
		httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", storageFullEventMessage)
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	s.touch(r.Context(), roomID)
	status := http.StatusCreated
	if existed {
		status = http.StatusOK
	} else {
		s.storage.Add(int64(len(req.Blob)))
	}
	httpx.WriteJSON(w, status, postEventResponse{Seq: seq, TS: ts})
}

// handleListEvents answers GET /api/v1/rooms/{id}/events?after=&limit= (view role). It does not
// record activity (PROTOCOL.md §6).
func (s *Server) handleListEvents(w http.ResponseWriter, r *http.Request) {
	roomID, _, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	q := r.URL.Query()
	after := int64(0)
	limit := 500
	if v := q.Get("after"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "after must be a non-negative integer")
			return
		}
		after = n
	}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "limit must be between 1 and 1000")
			return
		}
		limit = n
	}
	envs, lastSeq, err := s.st.Events(r.Context(), roomID, after, limit)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if envs == nil {
		envs = []events.Envelope{}
	}
	httpx.WriteJSON(w, http.StatusOK, listEventsResponse{Events: envs, LastSeq: lastSeq})
}

// handleGetSnapshot answers GET /api/v1/rooms/{id}/snapshot (view role): 200 with the newest
// snapshot, or 200 {"upToSeq":0,"blob":null,"formatVersion":0} when none exists (PROTOCOL.md
// §6.1). The optional query `before` returns the newest snapshot before that position instead, so
// a client whose newest snapshot does not parse can try the one behind it. No activity.
func (s *Server) handleGetSnapshot(w http.ResponseWriter, r *http.Request) {
	roomID, _, ok := s.authenticate(w, r, store.RoleView)
	if !ok {
		return
	}
	var before int64
	if q := r.URL.Query().Get("before"); q != "" {
		n, err := strconv.ParseInt(q, 10, 64)
		if err != nil || n < 1 {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", "before must be a positive integer")
			return
		}
		before = n
	}
	row, err := s.st.Snapshot(r.Context(), roomID, before)
	if errors.Is(err, store.ErrNoSnapshot) {
		httpx.WriteJSON(w, http.StatusOK, snapshotResponse{UpToSeq: 0, Blob: nil, FormatVersion: 0})
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, snapshotResponse{
		UpToSeq:       row.UpToSeq,
		Blob:          &row.Blob,
		FormatVersion: row.FormatVersion,
	})
}

// handlePutSnapshot answers PUT /api/v1/rooms/{id}/snapshot (edit role) → 204. The body's
// formatVersion is optional and means 1 when missing; this server refuses a snapshot of an older
// format (409 outdated_client) and of a newer one (400), so an out-of-date page cannot overwrite
// the snapshots of the running format (PROTOCOL.md §4.6, §6.1). It records room activity.
func (s *Server) handlePutSnapshot(w http.ResponseWriter, r *http.Request) {
	roomID, cred, ok := s.authenticate(w, r, store.RoleEdit)
	if !ok {
		return
	}
	var req putSnapshotRequest
	if !decodeJSON(w, r, snapshotBodyLimit, &req) {
		return
	}
	if req.UpToSeq < 1 {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "upToSeq must be at least 1")
		return
	}
	if err := checkBlobFormat(req.Blob); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "blob is not a valid encrypted blob")
		return
	}
	formatVersion := 1
	if req.FormatVersion != nil {
		formatVersion = *req.FormatVersion
	}
	if formatVersion < 1 {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "formatVersion must be at least 1")
		return
	}
	if formatVersion < s.formatVersion {
		httpx.WriteError(w, http.StatusConflict, "outdated_client", "This page is out of date. Reload to continue.")
		return
	}
	if formatVersion > s.formatVersion {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "formatVersion is newer than this server")
		return
	}
	if err := s.storeSnapshot(r.Context(), roomID, cred, req.UpToSeq, req.Blob); err != nil {
		if errors.Is(err, store.ErrConflict) {
			httpx.WriteError(w, http.StatusConflict, "conflict", "snapshot is older than the stored one or ahead of the log")
			return
		}
		s.writeStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// storeSnapshot stores a checked snapshot of the server's format version and records room
// activity: the steps PUT …/snapshot and the /mcp snapshot sink (P3-07) share (P3-11). The caller
// checks the request and maps the errors (store.ErrConflict: a newer snapshot exists or upToSeq is
// ahead of the log). Never refused for the total size: a snapshot lets the server drop old events
// (P3-15); a full disk is still an error.
func (s *Server) storeSnapshot(ctx context.Context, roomID string, cred store.Credential, upToSeq int64, blob string) error {
	stored, err := s.writer.PutSnapshot(ctx, roomID, cred, upToSeq, blob, s.formatVersion, s.nowMillis())
	if err != nil {
		return err
	}
	if stored { // a repeat of the newest snapshot adds no data
		s.storage.Add(int64(len(blob)))
	}
	s.touch(ctx, roomID)
	return nil
}
