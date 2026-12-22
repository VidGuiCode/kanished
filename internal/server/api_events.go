package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

// eventsPageBytes bounds the blobs of one GET …/events page: 1 MiB, at least one event
// (PROTOCOL.md §6.1).
const eventsPageBytes = 1 << 20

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

// pageSize is the memory a page of events holds while it is sent: its events, the JSON of the
// largest one and the write buffer.
func pageSize(evs []events.Envelope) int64 {
	sum, largest := int64(0), int64(0)
	for _, env := range evs {
		n := int64(len(env.Blob)) + 200 // the other fields, roughly
		sum += n
		largest = max(largest, n)
	}
	return sum + largest + writeChunk
}

// writeEventsPage writes the body of GET /api/v1/rooms/{id}/events,
// {"events":[envelope…],"lastSeq":n}, one envelope at a time: encoding the page as a whole would
// hold it in memory twice.
func writeEventsPage(w http.ResponseWriter, evs []events.Envelope, lastSeq int64) error {
	w.Header().Set("Content-Type", "application/json")
	bw := bufio.NewWriterSize(w, writeChunk)
	// bufio keeps the first write error and returns it from Flush.
	_, _ = bw.WriteString(`{"events":[`)
	for i, env := range evs {
		b, err := json.Marshal(env)
		if err != nil {
			return fmt.Errorf("marshal envelope: %w", err)
		}
		if i > 0 {
			_ = bw.WriteByte(',')
		}
		if _, err := bw.Write(b); err != nil {
			return err
		}
	}
	fmt.Fprintf(bw, "],\"lastSeq\":%d}\n", lastSeq)
	return bw.Flush()
}

// writeSnapshot writes the body of GET …/snapshot (PROTOCOL.md §6.1). The blob is base64url
// (checkBlobFormat), so it needs no escaping and is written without a copy.
func writeSnapshot(w http.ResponseWriter, row store.SnapshotRow) error {
	w.Header().Set("Content-Type", "application/json")
	if _, err := fmt.Fprintf(w, `{"upToSeq":%d,"blob":"`, row.UpToSeq); err != nil {
		return err
	}
	if _, err := io.WriteString(w, row.Blob); err != nil {
		return err
	}
	_, err := fmt.Fprintf(w, "\",\"formatVersion\":%d}\n", row.FormatVersion)
	return err
}

// noSnapshot is the body of GET …/snapshot when the room has none (PROTOCOL.md §6.1).
type noSnapshot struct {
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
	if done := s.refuseEventWhenFull(w, r, roomID, req.ID); done {
		return
	}
	var seq, ts int64
	var existed bool
	err := s.hub.WithRoomLock(roomID, func() error {
		var err error
		seq, ts, existed, err = s.writer.AppendEvent(r.Context(), roomID, req.ID, cred.ID, req.Blob, s.nowMillis())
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

// handleListEvents answers GET /api/v1/rooms/{id}/events?after=&limit= (view role). A page ends at
// limit events or eventsPageBytes, whichever comes first; the client reads on until lastSeq. It
// does not record activity (PROTOCOL.md §6).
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
	share := shareOf(r)
	if !share.take(r.Context(), readCost*eventsPageBytes) {
		writeBusy(w)
		return
	}
	envs, lastSeq, err := s.st.EventsPage(r.Context(), roomID, after, limit, eventsPageBytes)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	share.shrink(pageSize(envs))
	if err := writeEventsPage(w, envs, lastSeq); err != nil {
		s.log.Debug("send events", "room", roomID, "error", err) // the client went away
	}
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
	size, err := s.st.SnapshotSize(r.Context(), roomID, before)
	if errors.Is(err, store.ErrNoSnapshot) {
		httpx.WriteJSON(w, http.StatusOK, noSnapshot{})
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	share := shareOf(r)
	if !share.take(r.Context(), readCost*size) {
		writeBusy(w)
		return
	}
	row, err := s.st.Snapshot(r.Context(), roomID, before)
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	share.shrink(int64(len(row.Blob)))
	if err := writeSnapshot(w, row); err != nil {
		s.log.Debug("send snapshot", "room", roomID, "error", err) // the client went away
	}
}

// handlePutSnapshot answers PUT /api/v1/rooms/{id}/snapshot (edit role) → 204. The body's
// formatVersion is optional and means 1 when missing; this server refuses a snapshot of an older
// format (409 outdated_client) and of a newer one (400), so an out-of-date page cannot overwrite
// the snapshots of the running format (PROTOCOL.md §4.6, §6.1). It records room activity.
func (s *Server) handlePutSnapshot(w http.ResponseWriter, r *http.Request) {
	roomID, _, ok := s.authenticate(w, r, store.RoleEdit)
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
	if err := s.storeSnapshot(r.Context(), roomID, req.UpToSeq, req.Blob); err != nil {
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
func (s *Server) storeSnapshot(ctx context.Context, roomID string, upToSeq int64, blob string) error {
	if err := s.writer.PutSnapshot(ctx, roomID, upToSeq, blob, s.formatVersion, s.nowMillis()); err != nil {
		return err
	}
	s.storage.Add(int64(len(blob)))
	s.touch(ctx, roomID)
	return nil
}
