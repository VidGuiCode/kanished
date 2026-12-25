package server

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// The routes of the sealed records (PROTOCOL.md §6.4–6.6): AI connections and people's lists of
// boards. The server cannot read them. Nothing of a request but its path reaches a log line, and no
// answer repeats a value of a request.

const (
	// aiConnectionBodyLimit is the body limit of /api/v1/ai-connection.
	aiConnectionBodyLimit = 64 << 10
	// myBoardsBodyLimit is the body limit of /api/v1/my-boards.
	myBoardsBodyLimit = 256 << 10
	// recordsPerAddress and recordsPerRoom are how many new records of a kind one address, and one
	// board as proof, may make within recordWindow. The view link of a board has a count of its own.
	recordsPerAddress = 10
	recordsPerRoom    = 5
	recordWindow      = 24 * time.Hour
	// codesPerAddress is how many codes one address may replace within recordWindow. Every change adds
	// a retired code, and the server remembers only so many of them for everybody.
	codesPerAddress = 20
	// expireFirst is how long after the start the server deletes expired records for the first time: a
	// clock that is wrong at the start is set right by then, and what is deleted does not come back.
	expireFirst = time.Hour
	// expireInterval is how often it does so after that.
	expireInterval = 24 * time.Hour
	// listPiece is the largest part of a person's list that is held while it is sent.
	listPiece = 64 << 10
)

const (
	recordsUnavailableMessage = "AI connections and saved lists of boards are not available on this server right now. Ask the server's operator."
	recordsTooEarlyMessage    = "This server started a short time ago, and its clock may still be wrong. Nothing was deleted. Try again in an hour."
	signInUnavailableMessage  = "This server cannot open the sign-ins of AI apps right now. Ask the server's operator."
	proofFailedMessage        = "This needs a board that exists on this server."
	codeRetiredMessage        = "This code was replaced or deleted."
	valueInUseMessage         = "This value is already in use on this server. Try again."
)

// recordRoute is what differs between the routes of the two kinds of records.
type recordRoute struct {
	kind      store.RecordKind
	bodyLimit int64
	maxList   int        // longest blob of the list
	proof     store.Role // the link that proves a board for a new record has at least this role
	plural    string     // names the records in the messages about limits
	notFound  string
	conflict  string // another version
	exists    string
}

var aiConnectionRoute = recordRoute{
	kind:      store.AIConnections,
	bodyLimit: aiConnectionBodyLimit,
	maxList:   maxBlob(crypto.MaxAIListBytes),
	proof:     store.RoleOwner,
	plural:    "AI connections",
	notFound:  "This AI connection is not on this server. It was deleted, or not used for 90 days.",
	conflict:  "This AI connection was changed in another browser. Load it again and try once more.",
	exists:    "This AI connection already exists on this server.",
}

var myBoardsRoute = recordRoute{
	kind:      store.MyBoards,
	bodyLimit: myBoardsBodyLimit,
	maxList:   maxBlob(crypto.MaxMyBoardsBytes),
	proof:     store.RoleView,
	plural:    "lists of boards",
	notFound:  "This list is not on this server. It was deleted, or not used for a year.",
	conflict:  "This list was changed in another browser. Load it again and try once more.",
	exists:    "This list already exists on this server.",
}

// maxBlob returns the length of a blob with n bytes of plaintext: version, nonce and tag come with
// it (PROTOCOL.md §3).
func maxBlob(n int) int { return base64.RawURLEncoding.EncodedLen(1 + 12 + n + 16) }

// recordLimits counts the new records and the replaced codes of the last 24 hours, in memory only.
type recordLimits struct {
	address, room, code *limits.DailyCounter
}

func newRecordLimits(now func() time.Time) *recordLimits {
	return &recordLimits{
		address: limits.NewDailyCounter(recordsPerAddress, recordWindow, now),
		room:    limits.NewDailyCounter(recordsPerRoom, recordWindow, now),
		code:    limits.NewDailyCounter(codesPerAddress, recordWindow, now),
	}
}

// SetInstance gives the server its instance.db. Call it before Handler or Run is used. Without it
// the routes of the sealed records answer 503 and everything else works.
func (s *Server) SetInstance(in *store.Instance) {
	s.instance = in
	s.steps = newStepTimes(s.now())
}

// registerRecords adds the routes of both kinds.
func (s *Server) registerRecords(mux *http.ServeMux) {
	for path, rt := range map[string]recordRoute{"/api/v1/ai-connection": aiConnectionRoute, "/api/v1/my-boards": myBoardsRoute} {
		mux.HandleFunc("PUT "+path, func(w http.ResponseWriter, r *http.Request) { s.handleReplaceList(w, r, rt) })
		mux.HandleFunc("DELETE "+path, func(w http.ResponseWriter, r *http.Request) { s.handleDeleteRecord(w, r, rt) })
	}
	mux.HandleFunc("POST /api/v1/ai-connection", s.handleCreateAIConnection)
	mux.HandleFunc("GET /api/v1/ai-connection", s.handleGetAIConnection)
	mux.HandleFunc("POST /api/v1/ai-connection/token", s.handleReplaceAIToken)
	mux.HandleFunc("POST /api/v1/ai-connection/secret", s.handleReplaceAISecret)
	mux.HandleFunc("POST /api/v1/my-boards", s.handleCreateMyBoards)
	mux.HandleFunc("GET /api/v1/my-boards", s.handleGetMyBoards)
	mux.HandleFunc("POST /api/v1/my-boards/code", s.handleReplaceCode)
}

// recordBearer returns the hash of the request's bearer secret. It writes the error response itself.
// charge is false for the request that makes a record: the middleware charged it already.
func (s *Server) recordBearer(w http.ResponseWriter, r *http.Request, charge bool) (authHash string, ok bool) {
	authHash, ok = bearerHash(r)
	if !ok {
		if !charge || s.chargeFailedAuth(w, r) {
			httpx.WriteError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid credential")
		}
		return "", false
	}
	if s.instance == nil {
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", recordsUnavailableMessage)
		return "", false
	}
	return authHash, true
}

// authenticateRecord checks that the bearer secret opens a record and charges the request
// (PROTOCOL.md §6.6). It runs before the body is read; the store checks again when it writes. It
// writes the error response itself.
func (s *Server) authenticateRecord(w http.ResponseWriter, r *http.Request, rt recordRoute) (authHash string, ok bool) {
	authHash, ok = s.recordBearer(w, r, true)
	if !ok {
		return "", false
	}
	id, err := s.instance.CheckRecord(r.Context(), rt.kind, authHash, s.nowMillis())
	switch {
	case err == nil:
		return authHash, s.allowRecord(w, r, id)
	case s.tooEarly(err):
		// The secret is a real one, so its record pays and not the strict budget of the address.
		if !s.allowRecord(w, r, authHash) {
			return "", false
		}
	case errors.Is(err, store.ErrRecordNotFound), errors.Is(err, store.ErrRecordRetired):
		if !s.chargeFailedAuth(w, r) {
			return "", false
		}
	}
	s.writeRecordError(w, rt, err)
	return "", false
}

// tooEarly reports whether err is about a record that is only too old by a clock that may be wrong. A
// browser that hears "not found" forgets its secret for good, so for that time the answer is 503.
func (s *Server) tooEarly(err error) bool {
	return errors.Is(err, store.ErrRecordExpired) && s.clockDoubt.Load()
}

// doubtClock says whether the clock may be wrong. While it is in doubt, nothing ends for its age that
// could not come back (DECISIONS.md D-033).
func (s *Server) doubtClock(on bool) {
	s.clockDoubt.Store(on)
	s.st.DoubtClock(on)
	if s.instance != nil {
		s.instance.DoubtClock(on)
	}
}

// allowRecord charges a request to the budget of its record, which id names, and to that of its
// address. When one is empty it writes the 429 response and returns false.
func (s *Server) allowRecord(w http.ResponseWriter, r *http.Request, id string) bool {
	return charge(w, s.rl.link, "rec:"+id) && charge(w, s.rl.address, s.clientKey(r))
}

// writeRecordError answers an error of the store for a record that exists or should.
func (s *Server) writeRecordError(w http.ResponseWriter, rt recordRoute, err error) {
	switch {
	case s.tooEarly(err):
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", recordsTooEarlyMessage)
	case errors.Is(err, store.ErrRecordNotFound):
		httpx.WriteError(w, http.StatusNotFound, "not_found", rt.notFound)
	case errors.Is(err, store.ErrRecordRetired):
		httpx.WriteError(w, http.StatusGone, "gone", codeRetiredMessage)
	case errors.Is(err, store.ErrRecordExists):
		httpx.WriteError(w, http.StatusConflict, "conflict", rt.exists)
	case errors.Is(err, store.ErrRecordInUse):
		httpx.WriteError(w, http.StatusConflict, "conflict", valueInUseMessage)
	case errors.Is(err, store.ErrConflict):
		httpx.WriteError(w, http.StatusConflict, "conflict", rt.conflict)
	case errors.Is(err, store.ErrInstanceOld):
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", signInUnavailableMessage)
	case errors.Is(err, store.ErrInstanceDamaged):
		s.log.Error("instance.db is damaged", "error", err)
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", recordsUnavailableMessage)
	default:
		s.writeStoreError(w, err)
	}
}

// versionResponse is the answer to every write.
type versionResponse struct {
	Version int64 `json:"version"`
}

// writeVersion answers a change of a record.
func (s *Server) writeVersion(w http.ResponseWriter, rt recordRoute, version int64, err error) {
	if err != nil {
		s.writeRecordError(w, rt, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, versionResponse{Version: version})
}

// blobField is a blob in a request body.
type blobField struct {
	name, blob string
	max        int
}

// checkBlobs checks the outer form and the length of blobs. It writes the error response itself.
func checkBlobs(w http.ResponseWriter, fields ...blobField) bool {
	for _, f := range fields {
		if len(f.blob) > f.max {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", f.name+" is too long")
			return false
		}
		if checkBlobFormat(f.blob) != nil {
			httpx.WriteError(w, http.StatusBadRequest, "bad_request", f.name+" is not a valid encrypted blob")
			return false
		}
	}
	return true
}

// keyBlob is the field with a sealed list key.
func keyBlob(name, blob string) blobField { return blobField{name, blob, maxBlob(32)} }

// checkHash checks a hash in a request body. It writes the error response itself.
func checkHash(w http.ResponseWriter, name, hash string) bool {
	if !hashRe.MatchString(hash) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", name+" must be 64 lowercase hex characters")
		return false
	}
	return true
}

// checkVersion checks the ifVersion of a request body. It writes the error response itself.
func checkVersion(w http.ResponseWriter, ifVersion int64) bool {
	if ifVersion < 1 {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "ifVersion must be a whole number from 1")
		return false
	}
	return true
}

// boardProof names a link of a room on this server. Only who has one can make a record.
type boardProof struct {
	Room       string `json:"room"`
	RoomSecret string `json:"roomSecret"`
}

// startRecord is the first part of a POST that makes a record: a bearer secret that is in use, or a
// code that was replaced or deleted, is refused before the body is read. The middleware charged the
// strict address budget.
func (s *Server) startRecord(w http.ResponseWriter, r *http.Request, rt recordRoute) (authHash string, ok bool) {
	authHash, ok = s.recordBearer(w, r, false)
	if !ok {
		return "", false
	}
	_, err := s.instance.CheckRecord(r.Context(), rt.kind, authHash, s.nowMillis())
	if err == nil {
		err = store.ErrRecordExists
	}
	if !errors.Is(err, store.ErrRecordNotFound) || s.tooEarly(err) { // a new record would replace the old one
		s.writeRecordError(w, rt, err)
		return "", false
	}
	return authHash, true
}

// proveBoard checks the proof of a new record. It is no room activity, and neither the room nor the
// secret is logged. Every proof that fails gets the same answer. It writes the error response itself.
// daily names the board in the count of new records per day. A view link is often public, so it has a
// count of its own: who only has that one cannot use up what the members need (P3-REVIEW).
func (s *Server) proveBoard(w http.ResponseWriter, r *http.Request, rt recordRoute, p boardProof) (daily string, ok bool) {
	refuse := func() (string, bool) {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", proofFailedMessage)
		return "", false
	}
	secret, err := crypto.DecodeB64U(p.RoomSecret)
	if err != nil || len(secret) != 32 {
		return refuse()
	}
	cred, err := s.st.Authenticate(r.Context(), p.Room, crypto.HashSecret(secret))
	switch {
	case errors.Is(err, store.ErrRoomNotFound), errors.Is(err, store.ErrUnauthorized):
		return refuse()
	case errors.Is(err, store.ErrStorageFull), errors.Is(err, store.ErrClosed):
		s.writeStoreError(w, err)
		return "", false
	case err != nil:
		// The error can name the room's file, so it is not logged here.
		s.log.Error("cannot open the board that a new record names")
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return "", false
	}
	if cred.TokenID != "" || !cred.Role.Allows(rt.proof) {
		return refuse()
	}
	daily = string(rt.kind) + ":" + p.Room
	if cred.Role == store.RoleView {
		daily += ":view"
	}
	return daily, true
}

// createRecord is the last part of a POST that makes a record: proof, limits and the write →
// 201 {"version":1}. The limits are checked under createMu, so a refused record gives back exactly
// the places it took.
func (s *Server) createRecord(w http.ResponseWriter, r *http.Request, rt recordRoute, authHash string, p boardProof, rec store.Record) {
	// By the hash also for an AI connection: that its connection id is new is not known yet.
	daily, ok := s.proveBoard(w, r, rt, p)
	if !ok || !s.allowRecord(w, r, authHash) {
		return
	}
	s.createMu.Lock()
	defer s.createMu.Unlock()
	created := false
	for _, l := range []struct {
		counter *limits.DailyCounter
		key     string
		text    string
	}{
		{s.records.address, string(rt.kind) + ":" + s.clientKey(r), "Too many new " + rt.plural + " were saved from your network today."},
		{s.records.room, daily, "Too many new " + rt.plural + " were saved with this board today."},
	} {
		ok, retry := l.counter.Take(l.key)
		if !ok {
			writeDailyLimited(w, retry, l.text)
			return
		}
		defer func() {
			if !created {
				l.counter.Release(l.key)
			}
		}()
	}
	used, err := s.storage.Get(r.Context())
	if err != nil {
		s.writeStoreError(w, err)
		return
	}
	if used >= s.cfg.MaxTotalStorage {
		httpx.WriteError(w, http.StatusInsufficientStorage, "storage_full", storageFullMessage)
		return
	}
	err = s.instance.CreateRecord(r.Context(), rt.kind, authHash, rec, s.nowMillis())
	if errors.Is(err, store.ErrRecordLimit) {
		httpx.WriteError(w, http.StatusForbidden, "record_limit_reached",
			fmt.Sprintf("This server has reached its limit of %d %s. Try again later or ask the server's operator.", s.cfg.MaxRecords, rt.plural))
		return
	}
	if err != nil {
		s.writeRecordError(w, rt, err)
		return
	}
	created = true
	s.storage.Add(int64(len(rec.List) + len(rec.Wrapped) + len(rec.Mine)))
	httpx.WriteJSON(w, http.StatusCreated, versionResponse{Version: 1})
}

// writeDailyLimited writes 429 rate_limited for a daily limit: text and when to try again.
func writeDailyLimited(w http.ResponseWriter, retry time.Duration, text string) {
	w.Header().Set("Retry-After", fmt.Sprint(max(1, int(math.Ceil(retry.Seconds())))))
	httpx.WriteError(w, http.StatusTooManyRequests, "rate_limited", text+" Try again in "+dailyWait(retry)+".")
}

// createAIConnectionRequest is the body of POST /api/v1/ai-connection.
type createAIConnectionRequest struct {
	boardProof
	ConnectionID string `json:"connectionId"`
	TokenHash    string `json:"tokenHash"`
	Wrapped      string `json:"wrapped"`
	Mine         string `json:"mine"`
	List         string `json:"list"`
}

// handleCreateAIConnection answers POST /api/v1/ai-connection → 201 {"version":1}.
func (s *Server) handleCreateAIConnection(w http.ResponseWriter, r *http.Request) {
	rt := aiConnectionRoute
	authHash, ok := s.startRecord(w, r, rt)
	if !ok {
		return
	}
	var req createAIConnectionRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) {
		return
	}
	if !crypto.ValidConnectionID(req.ConnectionID) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "connectionId must be 22 base64url characters")
		return
	}
	if !checkHash(w, "tokenHash", req.TokenHash) ||
		!checkBlobs(w, keyBlob("wrapped", req.Wrapped), keyBlob("mine", req.Mine), blobField{"list", req.List, rt.maxList}) {
		return
	}
	s.createRecord(w, r, rt, authHash, req.boardProof, store.Record{
		ConnectionID: req.ConnectionID, TokenHash: req.TokenHash, Wrapped: req.Wrapped, Mine: req.Mine, List: req.List,
	})
}

// createMyBoardsRequest is the body of POST /api/v1/my-boards.
type createMyBoardsRequest struct {
	boardProof
	List string `json:"list"`
}

// handleCreateMyBoards answers POST /api/v1/my-boards → 201 {"version":1}.
func (s *Server) handleCreateMyBoards(w http.ResponseWriter, r *http.Request) {
	rt := myBoardsRoute
	authHash, ok := s.startRecord(w, r, rt)
	if !ok {
		return
	}
	var req createMyBoardsRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) || !checkBlobs(w, blobField{"list", req.List, rt.maxList}) {
		return
	}
	s.createRecord(w, r, rt, authHash, req.boardProof, store.Record{List: req.List})
}

// aiConnectionResponse is the body of GET /api/v1/ai-connection. It has no "wrapped": only a call by
// the AI app needs that.
type aiConnectionResponse struct {
	ConnectionID string  `json:"connectionId"`
	Version      int64   `json:"version"`
	Mine         string  `json:"mine"`
	List         string  `json:"list"`
	LastUsedDay  *string `json:"lastUsedDay"` // null = never
	SignedIn     bool    `json:"signedIn"`    // an AI app is signed in (PROTOCOL.md §12)
}

// handleGetAIConnection answers GET /api/v1/ai-connection.
func (s *Server) handleGetAIConnection(w http.ResponseWriter, r *http.Request) {
	rt := aiConnectionRoute
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	rec, err := s.instance.Record(r.Context(), rt.kind, authHash, s.nowMillis())
	if err != nil {
		s.writeRecordError(w, rt, err)
		return
	}
	out := aiConnectionResponse{ConnectionID: rec.ConnectionID, Version: rec.Version, Mine: rec.Mine, List: rec.List, SignedIn: rec.SignedIn}
	if rec.LastUsedDay != "" {
		out.LastUsedDay = &rec.LastUsedDay
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// handleGetMyBoards answers GET /api/v1/my-boards with {"version","list"}.
func (s *Server) handleGetMyBoards(w http.ResponseWriter, r *http.Request) {
	rt := myBoardsRoute
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	version, length, piece, err := s.instance.OpenList(r.Context(), authHash, listPiece, s.nowMillis())
	if err != nil {
		s.writeRecordError(w, rt, err)
		return
	}
	if err := s.sendList(w, r, authHash, version, length, piece); err != nil {
		s.log.Debug("send list", "error", err) // mostly: the client went away
	}
}

// sendList writes the body of GET /api/v1/my-boards piece by piece, so that a client that does not
// read holds one piece only; piece is the first. The blob is base64url (checkBlobFormat) and needs
// no escaping. The length is sent first: when the list is replaced in the middle, the answer ends
// too early and the client notices.
func (s *Server) sendList(w http.ResponseWriter, r *http.Request, authHash string, version, length int64, piece []byte) error {
	head := fmt.Sprintf(`{"version":%d,"list":"`, version)
	const tail = "\"}\n"
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.FormatInt(int64(len(head)+len(tail))+length, 10))
	_, _ = io.WriteString(w, head) // after an error the next write fails too
	for off := int64(0); ; {
		if _, err := w.Write(piece); err != nil {
			return err
		}
		if off += int64(len(piece)); off >= length {
			break
		}
		var err error
		if piece, err = s.instance.ListPiece(r.Context(), authHash, version, off, listPiece); err != nil {
			return err
		}
	}
	_, err := io.WriteString(w, tail)
	return err
}

// replaceListRequest is the body of PUT on both paths.
type replaceListRequest struct {
	IfVersion int64  `json:"ifVersion"`
	List      string `json:"list"`
}

// handleReplaceList answers PUT /api/v1/ai-connection and PUT /api/v1/my-boards → 200 {"version"}.
func (s *Server) handleReplaceList(w http.ResponseWriter, r *http.Request, rt recordRoute) {
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	var req replaceListRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) || !checkVersion(w, req.IfVersion) ||
		!checkBlobs(w, blobField{"list", req.List, rt.maxList}) {
		return
	}
	version, err := s.instance.ReplaceList(r.Context(), rt.kind, authHash, req.IfVersion, req.List, s.nowMillis())
	s.writeVersion(w, rt, version, err)
}

// handleDeleteRecord answers DELETE /api/v1/ai-connection and DELETE /api/v1/my-boards → 204. With
// ?ifVersion=<n> only that version is deleted, so a change that the browser has not seen is not lost.
func (s *Server) handleDeleteRecord(w http.ResponseWriter, r *http.Request, rt recordRoute) {
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	var ifVersion int64 // 0 = any
	if q := r.URL.Query(); q.Has("ifVersion") {
		var err error
		if ifVersion, err = strconv.ParseInt(q.Get("ifVersion"), 10, 64); err != nil {
			ifVersion = 0
		}
		if !checkVersion(w, ifVersion) {
			return
		}
	}
	if err := s.instance.DeleteRecord(r.Context(), rt.kind, authHash, ifVersion, s.nowMillis()); err != nil {
		s.writeRecordError(w, rt, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// replaceAITokenRequest is the body of POST /api/v1/ai-connection/token.
type replaceAITokenRequest struct {
	IfVersion int64  `json:"ifVersion"`
	TokenHash string `json:"tokenHash"`
	Wrapped   string `json:"wrapped"`
	Mine      string `json:"mine"`
	List      string `json:"list"`
}

// handleReplaceAIToken answers POST /api/v1/ai-connection/token → 200 {"version"}. The old token
// stops at once.
func (s *Server) handleReplaceAIToken(w http.ResponseWriter, r *http.Request) {
	rt := aiConnectionRoute
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	var req replaceAITokenRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) || !checkVersion(w, req.IfVersion) || !checkHash(w, "tokenHash", req.TokenHash) ||
		!checkBlobs(w, keyBlob("wrapped", req.Wrapped), keyBlob("mine", req.Mine), blobField{"list", req.List, rt.maxList}) {
		return
	}
	version, err := s.instance.ReplaceToken(r.Context(), authHash, req.IfVersion, req.TokenHash, req.Wrapped, req.Mine, req.List, s.nowMillis())
	s.writeVersion(w, rt, version, err)
}

// replaceAISecretRequest is the body of POST /api/v1/ai-connection/secret.
type replaceAISecretRequest struct {
	IfVersion   int64  `json:"ifVersion"`
	NewAuthHash string `json:"newAuthHash"`
	Mine        string `json:"mine"`
}

// handleReplaceAISecret answers POST /api/v1/ai-connection/secret → 200 {"version"}. The bearer
// secret of this request stops at once.
func (s *Server) handleReplaceAISecret(w http.ResponseWriter, r *http.Request) {
	rt := aiConnectionRoute
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	var req replaceAISecretRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) || !checkVersion(w, req.IfVersion) || !checkHash(w, "newAuthHash", req.NewAuthHash) ||
		!checkBlobs(w, keyBlob("mine", req.Mine)) {
		return
	}
	version, err := s.instance.ReplaceSecret(r.Context(), authHash, req.IfVersion, req.NewAuthHash, req.Mine, s.nowMillis())
	s.writeVersion(w, rt, version, err)
}

// replaceCodeRequest is the body of POST /api/v1/my-boards/code.
type replaceCodeRequest struct {
	IfVersion   int64  `json:"ifVersion"`
	NewAuthHash string `json:"newAuthHash"`
	List        string `json:"list"`
}

// handleReplaceCode answers POST /api/v1/my-boards/code → 200 {"version"}. The old code stops at
// once and is remembered as replaced. No limit for new records applies, only codesPerAddress.
func (s *Server) handleReplaceCode(w http.ResponseWriter, r *http.Request) {
	rt := myBoardsRoute
	authHash, ok := s.authenticateRecord(w, r, rt)
	if !ok {
		return
	}
	var req replaceCodeRequest
	if !decodeJSON(w, r, rt.bodyLimit, &req) || !checkVersion(w, req.IfVersion) || !checkHash(w, "newAuthHash", req.NewAuthHash) ||
		!checkBlobs(w, blobField{"list", req.List, rt.maxList}) {
		return
	}
	key := s.clientKey(r)
	if ok, retry := s.records.code.Take(key); !ok {
		writeDailyLimited(w, retry, "Too many codes were replaced from your network today.")
		return
	}
	version, err := s.instance.ReplaceCode(r.Context(), authHash, req.IfVersion, req.NewAuthHash, req.List, s.nowMillis())
	if err != nil {
		s.records.code.Release(key)
	}
	s.writeVersion(w, rt, version, err)
}

// expireRecords deletes expired records after s.expireFirst and then every s.expireEvery until ctx
// ends.
func (s *Server) expireRecords(ctx context.Context) {
	if s.instance == nil {
		return
	}
	t := time.NewTimer(s.expireFirst)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			t.Reset(s.expireEvery)
			n, err := s.instance.DeleteExpired(ctx, s.nowMillis())
			if err != nil && ctx.Err() == nil {
				s.log.Warn("delete expired records", "error", err) // refused all the same; next try tomorrow
			}
			if n > 0 {
				s.log.Info("expired records deleted", "records", n)
			}
		}
	}
}
