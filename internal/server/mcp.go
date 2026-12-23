package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/mcp"
	"github.com/VidGuiCode/kanished/internal/store"
)

// /mcp is the address of web AI apps (PROTOCOL.md §11.2). Every request brings the token of an AI
// connection and is a call of its own: it opens the connection's list, runs at most one tool on one
// board (mcp_room.go) and drops everything. A browser sends the token by itself for no page, so a page
// on another site gains nothing here: there is no cookie, and no answer allows a foreign origin (CORS).

const (
	mcpPath = "/mcp"
	// mcpBodyLimit is the body limit of /mcp.
	mcpBodyLimit = 256 << 10
)

// listBoardsRate is the budget of list_boards for one AI connection: a call looks at up to 20 rooms.
var listBoardsRate = config.RateLimit{N: 10, Per: time.Minute}

// What an AI app and its person read when a token does not open /mcp.
const (
	mcpNoToken      = "This address is for AI apps. It needs the token that Kanished shows when you connect an AI app to a board."
	mcpLocalToken   = "This token is for the kanished program on your own computer. It does not work at this address."
	mcpRetiredToken = "Tokens that begin with kan_web_ are not used any more. Connect the AI app again in Kanished and give it the new token."
	mcpBadToken     = "This is not the token of an AI app. Copy it again from Kanished."
	mcpUnknownToken = "This token is not valid any more. The AI app was disconnected, got a new token or was not used for 90 days. Connect it again in Kanished."
)

// mcpServerKey is the context key of the MCP server of a request.
type mcpServerKey struct{}

// registerMCP adds /mcp. The SDK's handler has no logger, for the reason given at mcp.NewBoardsServer.
// Its check of the Host header is off on purpose: it protects servers that trust whoever reaches them,
// and it would refuse every request of a reverse proxy on the same machine.
// "/mcp" without a method would conflict with "GET /", so the caller passes the other methods to the
// handler that it returns.
func (s *Server) registerMCP(mux *http.ServeMux) http.HandlerFunc {
	sdk := mcpsdk.NewStreamableHTTPHandler(func(r *http.Request) *mcpsdk.Server {
		srv, _ := r.Context().Value(mcpServerKey{}).(*mcpsdk.Server)
		return srv
	}, &mcpsdk.StreamableHTTPOptions{
		Stateless:                  true,
		JSONResponse:               true,
		MaxRequestBodyBytes:        mcpBodyLimit,
		DisableLocalhostProtection: true,
	})
	h := func(w http.ResponseWriter, r *http.Request) { s.handleMCP(w, r, sdk) }
	mux.HandleFunc("GET "+mcpPath, h)
	mux.HandleFunc("POST "+mcpPath, h)
	return h
}

// handleMCP answers one request of an AI app. The answer is sent when the call is over: a client that
// reads slowly holds the text of its answer (answers.go), but no token, key, list or board.
func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request, sdk http.Handler) {
	if len(r.Header["Authorization"]) > 0 {
		// The buffers of a connection still have the token and the content of its last request in them, so
		// it is not kept for the next one.
		w.Header().Set("Connection", "close")
	}
	if a, release, ok := s.runMCP(w, r, sdk); ok {
		defer release()
		a.send(w)
	}
}

// runMCP authenticates the request, runs its call and returns the answer. The list is opened only when
// the whole body is there, so a slow client cannot make the server hold it. When ok is false, the
// answer is written already. The caller calls release when the answer is sent.
func (s *Server) runMCP(w http.ResponseWriter, r *http.Request, sdk http.Handler) (a *answer, release func(), ok bool) {
	token, ok := s.authenticateMCP(w, r)
	defer clear(token[:])
	// Nobody needs the header any more: the SDK hands the headers to the tools, and the request is in
	// memory until its answer is sent.
	r.Header.Del("Authorization")
	if !ok {
		return nil, nil, false
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		httpx.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "This address takes only POST requests.")
		return nil, nil, false
	}
	body, ok := readMessage(w, r)
	defer giveBackBody(r)
	if !ok {
		return nil, nil, false
	}
	// The client decides when its body ends. What a person changed until then counts.
	rec, err := s.instance.UseAIConnection(r.Context(), token.Hash(), s.nowMillis())
	if errors.Is(err, store.ErrRecordNotFound) {
		s.writeMCPUnauthorized(w, r, mcpUnknownToken)
		return nil, nil, false
	}
	if err != nil {
		s.writeRecordError(w, aiConnectionRoute, err)
		return nil, nil, false
	}
	call, err := s.openCall(token, rec)
	if err != nil {
		s.log.Error("mcp: the list of an AI connection does not open", "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return nil, nil, false
	}
	// The SDK runs the tool in a goroutine of its own and waits for its end before it returns, also when the
	// client is gone. So nothing uses the list after this.
	defer call.close()

	srv := mcp.NewBoardsServer(call.boards(r.Context()), mcp.Options{Version: s.version, Now: s.now, Logger: s.log})
	req := r.WithContext(context.WithValue(r.Context(), mcpServerKey{}, srv))
	req.Body = io.NopCloser(bytes.NewReader(body))
	a = &answer{header: http.Header{}}
	sdk.ServeHTTP(a, req)

	// The call keeps the place of its board until its answer has memory. So no more large answers are made
	// at once than boards are open.
	wait, cancel := context.WithTimeout(r.Context(), s.memoryWait)
	defer cancel()
	if release, ok = s.answers.take(wait, call.connectionID, int64(a.body.Len()), connOf(r)); !ok {
		writeBusy(w) // only the tools that read have large answers, so nothing was changed
		return nil, nil, false
	}
	return a, release, true
}

// authenticateMCP finds the AI connection of a request and charges its budget. It writes the error
// response itself. The token and its hash never reach a log line or an error message.
func (s *Server) authenticateMCP(w http.ResponseWriter, r *http.Request) (token crypto.AIToken, ok bool) {
	header := r.Header.Values("Authorization")
	if len(header) == 0 {
		// How an app asks where to sign in: no attempt, so it costs nothing.
		s.writeMCPUnauthorized(w, r, mcpNoToken)
		return token, false
	}
	refuse := func(message string) {
		if charge(w, s.rl.mcp, s.clientKey(r)) {
			s.writeMCPUnauthorized(w, r, message)
		}
	}
	token, problem := readAIToken(header[0])
	if problem != "" {
		refuse(problem)
		return token, false
	}
	if s.instance == nil {
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", recordsUnavailableMessage)
		return token, false
	}
	rec, err := s.instance.UseAIConnection(r.Context(), token.Hash(), s.nowMillis())
	if errors.Is(err, store.ErrRecordNotFound) {
		refuse(mcpUnknownToken)
		return token, false
	}
	if err != nil {
		s.writeRecordError(w, aiConnectionRoute, err)
		return token, false
	}
	return token, charge(w, s.rl.token, "ai:"+rec.ConnectionID)
}

// readAIToken reads the token of an AI connection from an Authorization header. problem is what to tell
// the AI app when there is none.
func readAIToken(header string) (token crypto.AIToken, problem string) {
	scheme, text, _ := strings.Cut(header, " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return token, mcpBadToken
	}
	text = strings.TrimSpace(text)
	switch {
	case strings.HasPrefix(text, "kan_local_"):
		return token, mcpLocalToken
	case strings.HasPrefix(text, "kan_web_"):
		return token, mcpRetiredToken
	}
	token, err := crypto.ParseAIToken(text)
	if err != nil {
		return token, mcpBadToken
	}
	return token, ""
}

// writeMCPUnauthorized answers 401 and says where to sign in (PROTOCOL.md §12).
func (s *Server) writeMCPUnauthorized(w http.ResponseWriter, r *http.Request, message string) {
	w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+s.publicOrigin(r)+`/.well-known/oauth-protected-resource"`)
	httpx.WriteError(w, http.StatusUnauthorized, "unauthorized", message)
}

// readMessage reads the body of a request to /mcp, within the memory for uploads. It writes the error
// response itself. A list of messages is refused here: each one could be a tool call, and the budgets
// count requests.
func readMessage(w http.ResponseWriter, r *http.Request) (body []byte, ok bool) {
	upload := limitBody(w, r, mcpBodyLimit)
	body, err := io.ReadAll(upload)
	if upload.arrived() {
		writeBusy(w)
		return nil, false
	}
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body is too large")
	case err != nil:
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "The request did not arrive completely.")
	case bytes.HasPrefix(bytes.TrimSpace(body), []byte("[")):
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "Send one message per request. A list of messages is not accepted.")
	default:
		return body, true
	}
	return nil, false
}

// mcpCall is one request of an AI app with the opened list of its connection. The rule at webRoom counts
// for it too: it exists for one request and is kept nowhere.
type mcpCall struct {
	s            *Server
	connectionID string
	list         ailist.List
	giveBack     func() // gives back the place of the board that was opened; nil: none was
}

// openCall opens the list of an AI connection with the token of its app. Its errors hold nothing of
// either.
func (s *Server) openCall(token crypto.AIToken, rec store.Record) (*mcpCall, error) {
	wrapKey, err := token.WrapKey()
	defer clear(wrapKey[:])
	if err != nil {
		return nil, err
	}
	listKey, err := crypto.OpenListKey(wrapKey, rec.ConnectionID, crypto.PurposeAIKey, rec.Wrapped)
	defer clear(listKey[:])
	if err != nil {
		return nil, err
	}
	list, err := ailist.Open(listKey, rec.ConnectionID, rec.List)
	if err != nil {
		return nil, err
	}
	return &mcpCall{s: s, connectionID: rec.ConnectionID, list: list}, nil
}

// close drops the list with every key and secret in it and gives back the place of the board.
func (c *mcpCall) close() {
	if c.giveBack != nil {
		defer c.giveBack()
	}
	c.list.Wipe()
	c.list = ailist.List{}
	if c.s.mcpDone != nil {
		c.s.mcpDone(c)
	}
}

// boards gives the tools the boards of the connection. request ends when the AI app is gone.
func (c *mcpCall) boards(request context.Context) *mcp.BoardList {
	entries := make([]mcp.BoardEntry, 0, len(c.list.Boards))
	for _, b := range c.list.Boards {
		entries = append(entries, mcp.BoardEntry{ID: b.RoomID, Name: b.Name})
	}
	return &mcp.BoardList{
		Entries: entries,
		Status:  c.status,
		Open: func(ctx context.Context, e mcp.BoardEntry) (mcp.RoomClient, mcp.Identity, func(), error) {
			w, done, err := c.open(ctx, request, e.ID)
			if err != nil {
				return nil, mcp.Identity{}, nil, err
			}
			return w, w.identity(), done, nil
		},
	}
}

// board returns the entry of the list for a room id that came from boards.
func (c *mcpCall) board(roomID string) *ailist.Board {
	i := slices.IndexFunc(c.list.Boards, func(b ailist.Board) bool { return b.RoomID == roomID })
	return &c.list.Boards[i]
}

// check asks the room whether the entry still opens it, and returns what the room says about the token.
// The rights are those of the room, never of the list. It runs for every call, so a board that a person
// closed is closed at once.
func (c *mcpCall) check(ctx context.Context, b *ailist.Board) (store.Credential, error) {
	cred, err := c.s.st.Authenticate(ctx, b.RoomID, crypto.HashSecret(b.Secret))
	switch {
	case errors.Is(err, store.ErrUnauthorized), errors.Is(err, store.ErrRoomNotFound):
		return store.Credential{}, mcp.ErrBoardClosed
	case err != nil:
		return store.Credential{}, c.s.boardError(ctx, b.RoomID, err, errBoardFailed)
	case cred.TokenID != b.TokenID || cred.Kind != "web":
		return store.Credential{}, mcp.ErrBoardClosed
	}
	return cred, nil
}

// status adds to every entry what its room says now, for list_boards. It decrypts no board and is
// neither activity in a room nor a use of its token.
func (c *mcpCall) status(ctx context.Context, entries []mcp.BoardEntry) ([]mcp.BoardEntry, error) {
	if ok, retry := c.s.rl.lists.Allow("ai:" + c.connectionID); !ok {
		return nil, tooManyCalls(retry)
	}
	out := slices.Clone(entries)
	for i := range out {
		cred, err := c.check(ctx, c.board(out[i].ID))
		out[i].Rights = cred.Rights
		out[i].Closed = errors.Is(err, mcp.ErrBoardClosed)
		out[i].Failed = err != nil && !out[i].Closed // one broken board does not hide the others
	}
	return out, nil
}

// open opens a board for one tool call and charges the budget of its token. While it waits for a place
// it ends when the AI app is gone or the server stops. After that the call runs to its end, within the
// time that openBoard gives it, so that a change of several steps is not left half done. The returned
// function drops the board; its place stays taken until close.
func (c *mcpCall) open(ctx, request context.Context, roomID string) (*webRoom, func(), error) {
	b := c.board(roomID)
	// A closed board needs no place, so its answer does not wait for one.
	if _, err := c.check(ctx, b); err != nil {
		return nil, nil, err
	}
	ctx, cancel := endWith(ctx, request, c.s.stopping)
	defer cancel()
	w, done, err := c.s.openBoard(ctx, c.connectionID, b, func(ctx context.Context) (store.Credential, error) {
		cred, err := c.check(ctx, b)
		if err != nil {
			return store.Credential{}, err
		}
		if ok, retry := c.s.rl.token.Allow("tok:" + cred.TokenID); !ok {
			return store.Credential{}, tooManyCalls(retry)
		}
		return cred, nil
	})
	if err != nil {
		return nil, nil, err
	}
	c.giveBack = done
	return w, w.close, nil
}

// tooManyCalls is the tool error for a budget that is used up.
func tooManyCalls(retry time.Duration) error {
	return &mcp.APIError{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "rate limit reached", RetryAfter: waitSeconds(retry)}
}
