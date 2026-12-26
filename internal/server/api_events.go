package server

import (
	"bufio"
	"bytes"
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

// A page and the stream's catch-up read the stored events in chunks and send each before they read
// the next, so a client that reads slowly holds one chunk: this many events and bytes of blobs, at
// least one event.
const (
	eventChunk      = 200
	eventChunkBytes = 64 << 10
)

// sendBuffer collects small writes of a response.
const sendBuffer = 8 << 10

// A snapshot is sent in pieces for the same reason. SQLite reads all of it for every piece, so the
// pieces are large while there is memory for them, and small otherwise.
const (
	smallPiece = 64 << 10
	largePiece = 512 << 10
	// pieceMemory is for large pieces. A client that does not get any still gets its snapshot.
	pieceMemory          = 3 << 20
	pieceMemoryPerClient = 1 << 20
	// loadMemory is for snapshots while SQLite reads them. No client can hold it: a load does not
	// wait for one.
	loadMemory = snapshotBodyLimit
)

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

// writeEnvelope writes the JSON of an event. The blob is base64url (checkBlobFormat), so it needs
// no escaping and is written without a copy of it.
func writeEnvelope(w *bufio.Writer, env events.Envelope) error {
	blob := env.Blob
	env.Blob = ""
	b, err := json.Marshal(env) // ends with the empty blob: "blob":""}
	if err != nil {
		return fmt.Errorf("marshal envelope: %w", err)
	}
	head, ok := bytes.CutSuffix(b, []byte(`"}`))
	if !ok {
		return errors.New("marshal envelope: the blob is not the last field")
	}
	// bufio keeps the first write error and returns it from every later call.
	_, _ = w.Write(head)
	_, _ = w.WriteString(blob)
	_, err = w.WriteString(`"}`)
	return err
}

// sendEventsPage answers GET /api/v1/rooms/{id}/events with {"events":[envelope…],"lastSeq":n}.
func (s *Server) sendEventsPage(w http.ResponseWriter, r *http.Request, roomID string, after int64, limit int) error {
	evs, lastSeq, err := s.st.EventsPage(r.Context(), roomID, after, min(limit, eventChunk), eventChunkBytes)
	if err != nil {
		s.writeStoreError(w, err)
		return nil
	}
	w.Header().Set("Content-Type", "application/json")
	bw := bufio.NewWriterSize(w, sendBuffer)
	_, _ = bw.WriteString(`{"events":[`)
	sent, size := 0, 0
	for len(evs) > 0 {
		for _, env := range evs {
			if size += len(env.Blob); sent > 0 && size > eventsPageBytes {
				limit = sent // the page is full
				break
			}
			if sent > 0 {
				_ = bw.WriteByte(',')
			}
			if err := writeEnvelope(bw, env); err != nil {
				return err
			}
			after = env.Seq
			sent++
		}
		evs = nil
		if sent < limit && after < lastSeq {
			// The status is sent already. When this fails the page ends here, which is allowed; the
			// client asks for the rest and gets the error then. The same goes for a gap: a snapshot
			// deleted what comes next.
			evs, _, err = s.st.EventsPage(r.Context(), roomID, after, min(limit-sent, eventChunk), eventChunkBytes)
			if err != nil || len(evs) > 0 && evs[0].Seq != after+1 {
				evs = nil
			}
		}
	}
	fmt.Fprintf(bw, "],\"lastSeq\":%d}\n", lastSeq)
	return bw.Flush()
}

// sendSnapshot writes the body of GET …/snapshot (PROTOCOL.md §6.1): the blob is base64url
// (checkBlobFormat) and needs no escaping. The length is sent first, so a client notices when the
// server has to give up in the middle.
func (s *Server) sendSnapshot(w http.ResponseWriter, r *http.Request, roomID string, info store.SnapshotInfo) error {
	head := fmt.Sprintf(`{"upToSeq":%d,"blob":"`, info.UpToSeq)
	tail := fmt.Sprintf("\",\"formatVersion\":%d}\n", info.FormatVersion)
	for off := int64(0); off < info.Size; {
		b, release, err := s.loadPiece(r, roomID, info, off)
		if err != nil {
			if off == 0 && errors.Is(err, errBusy) {
				writeBusy(w)
			} else if off == 0 {
				s.writeStoreError(w, err)
			}
			return err
		}
		if off == 0 {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Length", strconv.FormatInt(int64(len(head)+len(tail))+info.Size, 10))
			_, _ = io.WriteString(w, head) // after an error the next write fails too
		}
		_, err = w.Write(b)
		release()
		if err != nil {
			return err
		}
		off += int64(len(b))
	}
	_, err := io.WriteString(w, tail)
	return err
}

// loadPiece reads the piece of a snapshot's blob that begins at off, once there is memory to load
// the whole blob. The caller calls release when the piece is sent.
func (s *Server) loadPiece(r *http.Request, roomID string, info store.SnapshotInfo, off int64) (b []byte, release func(), err error) {
	need := min(info.Size, loadMemory)
	wait, cancel := context.WithTimeout(r.Context(), s.memoryWait)
	defer cancel()
	if !s.loads.Acquire(wait, "", need) {
		return nil, nil, errBusy
	}
	defer s.loads.Release("", need)
	size, release := int64(smallPiece), func() {}
	if key := s.clientKey(r); info.Size-off > smallPiece && s.pieces.TryAcquire(key, largePiece) {
		size, release = largePiece, func() { s.pieces.Release(key, largePiece) }
	}
	b, err = s.st.SnapshotPiece(r.Context(), roomID, info.UpToSeq, off, size)
	if err != nil {
		release()
		return nil, nil, err
	}
	return b, release, nil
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
// again → 200 with the existing seq (PROTOCOL.md §4.1). It records room activity, and each newly
// stored event goes to the room's open streams (P2-01).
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
	seq, ts, existed, err := s.appendEvent(r.Context(), roomID, cred, req.ID, req.Blob)
	if errors.Is(err, store.ErrStorageFull) {
		httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", storageFullEventMessage)
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	status := http.StatusCreated
	if existed {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, postEventResponse{Seq: seq, TS: ts})
}

// appendEvent stores one checked event of cred, publishes it to the room's open streams and records
// room activity: the steps POST …/events and /mcp share. An event id that is stored already is an
// idempotent retry: existed is true and nothing is published again. The append and the publish happen
// under the room lock, so concurrent events reach the streams in seq order. The caller checks the event
// and maps the errors (store.ErrStorageFull: the total storage limit is reached or the disk is full;
// store.ErrRoomFull: the room is at its own limit).
func (s *Server) appendEvent(ctx context.Context, roomID string, cred store.Credential, eventID, blob string) (seq, ts int64, existed bool, err error) {
	used, err := s.storage.Get(ctx)
	if err != nil {
		return 0, 0, false, err
	}
	if used >= s.cfg.MaxTotalStorage {
		// A retry has no new data, so it gets its answer all the same.
		seq, ts, existed, err = s.st.EventByID(ctx, roomID, cred, eventID, s.nowMillis())
		if err != nil {
			return 0, 0, false, err
		}
		if !existed {
			return 0, 0, false, store.ErrStorageFull
		}
		s.touch(ctx, roomID)
		return seq, ts, true, nil
	}
	err = s.hub.WithRoomLock(roomID, func() error {
		var err error
		seq, ts, existed, err = s.writer.AppendEvent(ctx, roomID, eventID, cred, blob, s.nowMillis())
		if err != nil {
			return err
		}
		if !existed {
			// Publish only a newly stored event, never a retried one. The envelope is the same
			// struct and JSON the GET /events handler returns (PROTOCOL.md §4.1, §7).
			b, merr := json.Marshal(events.Envelope{Seq: seq, ID: eventID, Actor: cred.ID, TS: ts, Blob: blob})
			if merr != nil {
				// The event is stored; clients catch up on reconnect. No content in the log.
				s.log.Error("publish event: marshal envelope", "room", roomID, "error", merr)
			} else {
				s.hub.Publish(roomID, room.Message{Event: "event", Seq: seq, Data: b})
			}
		}
		return nil
	})
	if err != nil {
		return 0, 0, false, err
	}
	s.touch(ctx, roomID)
	if !existed {
		s.storage.Add(int64(len(blob)))
	}
	return seq, ts, existed, nil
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
	if err := s.sendEventsPage(w, r, roomID, after, limit); err != nil {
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
	info, err := s.st.SnapshotInfo(r.Context(), roomID, before)
	if errors.Is(err, store.ErrNoSnapshot) {
		httpx.WriteJSON(w, http.StatusOK, noSnapshot{})
		return
	}
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if err := s.sendSnapshot(w, r, roomID, info); err != nil {
		s.log.Debug("send snapshot", "room", roomID, "error", err) // mostly: the client went away
	}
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
// activity: the steps PUT …/snapshot and the snapshot sink of /mcp share (P3-11). The caller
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
