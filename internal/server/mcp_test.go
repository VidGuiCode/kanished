package server

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"weak"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// aiApp is an AI connection as the browser of its person made it, and the token its AI app has.
type aiApp struct {
	s       *Server
	id      string
	token   crypto.AIToken
	auth    string // the person's bearer value for /api/v1/ai-connection
	listKey crypto.Key
	version int
}

// connectApp makes an AI connection with these boards through the HTTP API.
func connectApp(t *testing.T, s *Server, boards ...*webBoard) *aiApp {
	t.Helper()
	a := &aiApp{s: s, version: 1}
	var err error
	if a.id, err = crypto.NewID(16); err != nil {
		t.Fatal(err)
	}
	if a.token, err = crypto.NewAIToken(); err != nil {
		t.Fatal(err)
	}
	if a.listKey, err = crypto.NewKey(); err != nil {
		t.Fatal(err)
	}
	a.auth, _ = newAuth(t)
	roomID, secrets := newTestRoom(t, s)
	rec := sendJSON(t, s, "POST", aiPath, a.auth, fields{"room": roomID, "roomSecret": bearer(secrets[store.RoleOwner]),
		"connectionId": a.id, "tokenHash": a.token.Hash(), "wrapped": a.wrapped(t), "mine": sealed(t, 32), "list": a.sealList(t, boards...)})
	wantVersion(t, "connect", rec, 201, 1)
	return a
}

// wrapped is the list key, sealed for the token of the app.
func (a *aiApp) wrapped(t *testing.T) string {
	t.Helper()
	w, err := a.token.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.SealListKey(w, a.id, crypto.PurposeAIKey, a.listKey)
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

func (a *aiApp) sealList(t *testing.T, boards ...*webBoard) string {
	t.Helper()
	var l ailist.List
	for _, b := range boards {
		l.Boards = append(l.Boards, b.entry)
	}
	blob, err := ailist.Seal(a.listKey, a.id, l)
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

// setBoards replaces the list, as the person's browser does.
func (a *aiApp) setBoards(t *testing.T, boards ...*webBoard) {
	t.Helper()
	rec := sendJSON(t, a.s, "PUT", aiPath, a.auth, fields{"ifVersion": a.version, "list": a.sealList(t, boards...)})
	a.version++
	wantVersion(t, "change the list", rec, 200, a.version)
}

// bearerTransport adds the token of an AI app to every request.
type bearerTransport struct{ token string }

func (b bearerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(r)
}

// session connects a real MCP client over HTTP.
func (a *aiApp) session(t *testing.T, base string) *mcpsdk.ClientSession {
	t.Helper()
	cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(t.Context(), &mcpsdk.StreamableClientTransport{
		Endpoint: base + mcpPath, HTTPClient: &http.Client{Transport: bearerTransport{a.token.String()}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs
}

// callTool runs a tool and returns its text and whether it is an error.
func callTool(t *testing.T, cs *mcpsdk.ClientSession, tool string, args map[string]any) (string, bool) {
	t.Helper()
	res, err := cs.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: tool, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", tool, err)
	}
	return res.Content[0].(*mcpsdk.TextContent).Text, res.IsError
}

// newHTTP serves s for real requests.
func newHTTP(t *testing.T, s *Server) string {
	t.Helper()
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	return ts.URL
}

const (
	acceptBoth = "Accept: application/json, text/event-stream"
	initialize = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}`
	toolsList  = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`
	listCall   = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_boards","arguments":{}}}`
	boardCall  = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_board","arguments":{}}}`
	appAddress = "198.51.100.9:4000"
)

// send posts one message as the AI app does, without a client library.
func (a *aiApp) send(body string, headers ...string) *httptest.ResponseRecorder {
	return reqFrom(a.s, "POST", mcpPath, appAddress, body, append([]string{acceptBoth, "Authorization: Bearer " + a.token.String()}, headers...)...)
}

// toolText reads the text of a tool result from an answer.
func toolText(t *testing.T, rec *httptest.ResponseRecorder) (text string, isErr bool) {
	t.Helper()
	var m struct {
		Result struct {
			Content []struct{ Text string }
			IsError bool
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil || rec.Code != 200 || len(m.Result.Content) != 1 {
		t.Fatalf("no tool result: %d %s", rec.Code, rec.Body.String())
	}
	return m.Result.Content[0].Text, m.Result.IsError
}

const signIn = `Bearer resource_metadata="http://example.com/.well-known/oauth-protected-resource"`

func TestMCPUnauthorized(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	other, err := crypto.NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	old := crypto.Token{Kind: "web", URL: "https://board.example.com", RoomID: b.entry.RoomID, TokenID: b.entry.TokenID, Secret: b.entry.Secret, Key: b.entry.Key}
	local := old
	local.Kind = "local"
	for name, c := range map[string]struct{ header, message string }{
		"no header":            {"", "It needs the token"},
		"another scheme":       {"Basic eDp5", "not the token of an AI app"},
		"no token":             {"Bearer ", "not the token of an AI app"},
		"some text":            {"Bearer abc", "not the token of an AI app"},
		"a room secret":        {"Bearer " + bearer(b.entry.Secret), "not the token of an AI app"},
		"the retired kind":     {"Bearer " + old.String(), "kan_web_ are not used any more"},
		"a broken retired one": {"Bearer kan_web_###", "kan_web_ are not used any more"},
		"a local token":        {"Bearer " + local.String(), "for the kanished program on your own computer"},
		"too short":            {"Bearer " + app.token.String()[:49], "not the token of an AI app"},
		"too long":             {"Bearer " + app.token.String() + "A", "not the token of an AI app"},
		"upper case":           {"Bearer " + strings.ToUpper(app.token.String()), "not the token of an AI app"},
		"an unknown token":     {"Bearer " + other.String(), "not valid any more"},
	} {
		var headers []string
		if c.header != "" {
			headers = []string{"Authorization: " + c.header}
		}
		rec := reqFrom(s, "POST", mcpPath, appAddress, initialize, append(headers, acceptBoth)...)
		if msg := wantError(t, name, rec, 401, "unauthorized"); !strings.Contains(msg, c.message) {
			t.Errorf("%s: %q", name, msg)
		}
		if got := rec.Header().Get("WWW-Authenticate"); got != signIn {
			t.Errorf("%s: WWW-Authenticate = %q", name, got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control = %q", name, got)
		}
	}
	if rec := app.send(initialize); rec.Code != 200 {
		t.Errorf("the right token: %d %s", rec.Code, rec.Body.String())
	}
	if rec := reqFrom(s, "POST", mcpPath, appAddress, initialize, acceptBoth, "Authorization: bearer  "+app.token.String()); rec.Code != 200 {
		t.Errorf("lower case scheme, two spaces: %d", rec.Code)
	}

	// The setting decides the address.
	s.cfg.PublicURL = "https://board.example.com"
	want := `Bearer resource_metadata="https://board.example.com/.well-known/oauth-protected-resource"`
	if got := reqFrom(s, "POST", mcpPath, appAddress, "{}").Header().Get("WWW-Authenticate"); got != want {
		t.Errorf("WWW-Authenticate = %q, want %q", got, want)
	}

	// The old token stops as soon as there is a new one, and so does a deleted connection.
	before := app.token
	if app.token, err = crypto.NewAIToken(); err != nil {
		t.Fatal(err)
	}
	rec := sendJSON(t, s, "POST", aiPath+"/token", app.auth, fields{"ifVersion": 1, "tokenHash": app.token.Hash(),
		"wrapped": app.wrapped(t), "mine": sealed(t, 32), "list": app.sealList(t, b)})
	wantVersion(t, "new token", rec, 200, 2)
	if rec := app.send(boardCall); rec.Code != 200 {
		t.Errorf("new token: %d", rec.Code)
	}
	app.token, before = before, app.token
	wantError(t, "the replaced token", app.send(boardCall), 401, "unauthorized")
	app.token = before
	if rec := sendJSON(t, s, "DELETE", aiPath, app.auth, nil); rec.Code != 204 {
		t.Fatalf("disconnect: %d", rec.Code)
	}
	wantError(t, "after disconnecting", app.send(boardCall), 401, "unauthorized")
}

// stored returns the payloads of a room with their envelopes, read with the owner link over HTTP.
func (b *webBoard) stored(t *testing.T) ([]events.Payload, []events.Envelope) {
	t.Helper()
	rec := doReq(t, b.s, "GET", "/api/v1/rooms/"+b.entry.RoomID+"/events?after=0", nil, bearer(b.secrets[store.RoleOwner]))
	var list listEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	var out []events.Payload
	for _, env := range list.Events {
		p, err := events.Decrypt(b.entry.Key, b.entry.RoomID, env)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, p)
	}
	return out, list.Events
}

func TestMCPToolsOverHTTP(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	s.SetVersion("1.2.3")
	b := newWebBoard(t, s, "edit")
	cs := connectApp(t, s, b).session(t, newHTTP(t, s))
	if info := cs.InitializeResult().ServerInfo; info.Name != "kanished" || info.Version != "1.2.3" {
		t.Errorf("server info %+v", info)
	}

	tools, err := cs.ListTools(t.Context(), nil)
	if err != nil || len(tools.Tools) != 17 {
		t.Fatalf("%d tools, %v; want 17", len(tools.Tools), err)
	}
	for _, tool := range tools.Tools {
		if strings.Contains(tool.Name, "burn") {
			t.Errorf("there is a tool %s", tool.Name)
		}
	}
	line := "Board: **" + webName + "** (`" + b.entry.RoomID + "`)\n\n"
	if text, failed := callTool(t, cs, "list_boards", nil); failed || !strings.Contains(text, "**"+webName+"** (`"+b.entry.RoomID+"`): read and edit") {
		t.Errorf("list_boards: %q", text)
	}
	if text, failed := callTool(t, cs, "get_board", nil); failed || !strings.HasPrefix(text, line) || !strings.Contains(text, "To do") {
		t.Errorf("get_board: %q", text)
	}
	text, failed := callTool(t, cs, "create_card", map[string]any{"title": "Buy grapes", "column": "To do", "board": strings.ToUpper(webName)})
	if failed || !strings.HasPrefix(text, line) {
		t.Fatalf("create_card: %q", text)
	}
	payloads, envelopes := b.stored(t)
	last := len(payloads) - 1
	var card events.CardCreated
	if err := json.Unmarshal(payloads[last].Data, &card); err != nil || payloads[last].Type != events.TypeCardCreated || card.Title != "Buy grapes" {
		t.Fatalf("last event %s %s, %v", payloads[last].Type, payloads[last].Data, err)
	}
	if by, actor := payloads[last].By, envelopes[last].Actor; by != "tok_"+b.entry.TokenID || actor != "token:"+b.entry.TokenID {
		t.Errorf("by %s, actor %s; token %s", by, actor, b.entry.TokenID)
	}
	one := map[string]any{"cardId": card.CardID, "board": b.entry.RoomID}
	if text, failed := callTool(t, cs, "get_card", one); failed || !strings.Contains(text, "Buy grapes") {
		t.Errorf("get_card: %q", text)
	}
	if text, failed := callTool(t, cs, "add_comment", map[string]any{"cardId": card.CardID, "text": "Done soon"}); failed {
		t.Errorf("add_comment: %q", text)
	}
	if text, failed := callTool(t, cs, "delete_card", one); failed {
		t.Errorf("delete_card: %q", text)
	}
	payloads, _ = b.stored(t)
	if last := payloads[len(payloads)-1]; last.Type != events.TypeCardArchived {
		t.Errorf("delete_card stored %s, want the card in the archive", last.Type)
	}
	free(t, s)
}

func TestMCPReadToken(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "read")
	app := connectApp(t, s, b)
	cs := app.session(t, newHTTP(t, s))
	create := map[string]any{"title": "No", "column": "To do"}
	if text, failed := callTool(t, cs, "create_card", create); !failed || !strings.HasSuffix(text, "This token is read-only. The owner of this board can give this AI app the right to edit in Kanished, under Room > API tokens.") {
		t.Errorf("create_card: %v %q", failed, text)
	}
	if payloads, _ := b.stored(t); len(payloads) != 1 {
		t.Errorf("%d events are stored, want 1", len(payloads))
	}

	// Rights that the owner changes on the board count in the next call; the list stays as it is.
	setRights := func(rights string) {
		t.Helper()
		path := "/api/v1/rooms/" + b.entry.RoomID + "/tokens/" + b.entry.TokenID
		if rec := sendJSON(t, s, "PATCH", path, bearer(b.secrets[store.RoleOwner]), fields{"rights": rights}); rec.Code != 204 {
			t.Fatalf("change rights: %d %s", rec.Code, rec.Body.String())
		}
	}
	setRights("edit")
	if text, failed := callTool(t, cs, "create_card", create); failed {
		t.Errorf("create_card after the change to edit: %q", text)
	}
	if text, _ := callTool(t, cs, "list_boards", nil); !strings.Contains(text, "read and edit") {
		t.Errorf("list_boards after the change to edit: %q", text)
	}
	setRights("read")
	if text, failed := callTool(t, cs, "create_card", create); !failed {
		t.Errorf("create_card after the change to read: %q", text)
	}
	if text, _ := callTool(t, cs, "list_boards", nil); !strings.Contains(text, "read only") {
		t.Errorf("list_boards after the change to read: %q", text)
	}
}

func TestMCPLiveEvent(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	cs := connectApp(t, s, b).session(t, ts.URL)
	resp, stream := openStream(t, ts, b.entry.RoomID, b.secrets[store.RoleEdit], "1")
	defer func() { _ = resp.Body.Close() }()
	if text, failed := callTool(t, cs, "create_card", map[string]any{"title": "Live", "column": "To do"}); failed {
		t.Fatal(text)
	}
	seen := false
	for !seen { // the first change of a token also adds it as a member
		env := envOf(t, stream.nextEvent(t, 5*time.Second))
		p, err := events.Decrypt(b.entry.Key, b.entry.RoomID, env)
		if err != nil {
			t.Fatal(err)
		}
		seen = p.Type == events.TypeCardCreated
	}
}

// everyTool is a valid call of every tool that opens a board.
var everyTool = map[string]map[string]any{
	"get_board": {}, "get_card": {"cardId": "card0000001"}, "next_task": {},
	"create_card":       {"title": "Evil", "column": webColumn},
	"move_card":         {"cardId": "card0000001", "column": webColumn},
	"update_card":       {"cardId": "card0000001", "title": "Evil"},
	"set_priority":      {"cardId": "card0000001", "priority": "high"},
	"set_dates":         {"cardId": "card0000001", "dueDate": "2026-12-31"},
	"assign_card":       {"cardId": "card0000001", "add": []string{"me"}},
	"set_labels":        {"cardId": "card0000001", "labels": []string{"Evil"}},
	"update_checklist":  {"cardId": "card0000001", "add": []string{"Evil"}},
	"add_comment":       {"cardId": "card0000001", "text": "Evil"},
	"add_dependency":    {"cardId": "card0000001", "blockedBy": "card0000002"},
	"remove_dependency": {"cardId": "card0000001", "blockedBy": "card0000002"},
	"archive_card":      {"cardId": "card0000001"},
	"delete_card":       {"cardId": "card0000001"},
}

// TestMCPBoardOutsideTheList: a board of the server that is not in the list cannot be reached.
func TestMCPBoardOutsideTheList(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	mine, foreign := newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit")
	foreign.cards(t, 1, 2, 10)
	mine.entry.Name = "Mine"
	cs := connectApp(t, s, mine).session(t, newHTTP(t, s))
	tools, err := cs.ListTools(t.Context(), nil)
	if err != nil || len(tools.Tools) != len(everyTool)+1 {
		t.Fatalf("%d tools, %v; this test knows %d", len(tools.Tools), err, len(everyTool)+1)
	}
	for tool, args := range everyTool {
		for _, board := range []string{foreign.entry.RoomID, webName} {
			in := map[string]any{"board": board}
			for k, v := range args {
				in[k] = v
			}
			if text, failed := callTool(t, cs, tool, in); !failed || !strings.HasPrefix(text, "No board ") {
				t.Errorf("%s on %q: %v %q", tool, board, failed, text)
			}
		}
	}
	if payloads, _ := foreign.stored(t); len(payloads) != 3 {
		t.Errorf("the board has %d events, want 3", len(payloads))
	}
}

// TestMCPClosedBoards: a board that is closed for the app is closed at once, whatever closed it, and the
// others go on.
func TestMCPClosedBoards(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	open, revoked, gone, link, local, wrongID := newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit"),
		newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit")
	link.entry.Secret = link.secrets[store.RoleOwner]
	local.entry.TokenID, local.entry.Secret = mustToken(t, s, local.entry.RoomID, local.secrets[store.RoleOwner], "local", "edit")
	wrongID.entry.TokenID = open.entry.TokenID
	app := connectApp(t, s, open, revoked, gone, link, local, wrongID)
	cs := app.session(t, newHTTP(t, s))
	get := func(b *webBoard) (string, bool) {
		t.Helper()
		return callTool(t, cs, "get_board", map[string]any{"board": b.entry.RoomID})
	}
	for _, b := range []*webBoard{open, revoked, gone} {
		if text, failed := get(b); failed {
			t.Errorf("before: %q", text)
		}
	}
	path := "/api/v1/rooms/" + revoked.entry.RoomID + "/tokens/" + revoked.entry.TokenID
	if rec := doReq(t, s, "DELETE", path, nil, bearer(revoked.secrets[store.RoleEdit])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if err := s.lifecycle.Burn(t.Context(), gone.entry.RoomID); err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string]*webBoard{"revoked": revoked, "deleted": gone, "a link": link, "a local token": local, "another token id": wrongID} {
		if text, failed := get(b); !failed || text != "The board "+webName+" is not open to this AI app any more." {
			t.Errorf("%s: %v %q", name, failed, text)
		}
	}
	if text, failed := get(open); failed {
		t.Errorf("the open board: %q", text)
	}
	text, failed := callTool(t, cs, "list_boards", nil)
	if failed || strings.Count(text, ": closed") != 5 || strings.Count(text, ": read and edit") != 1 {
		t.Errorf("list_boards: %q", text)
	}

	// Without the board in the list its token is of no use, and an empty list is an answer.
	app.setBoards(t)
	if text, failed := get(open); !failed || !strings.HasPrefix(text, "No board is open") {
		t.Errorf("after the board left the list: %q", text)
	}
	if text, failed := callTool(t, cs, "list_boards", nil); failed || !strings.HasPrefix(text, "No board is open") {
		t.Errorf("list_boards of an empty list: %v %q", failed, text)
	}
}

// brokenBoard is an entry of a list whose room file is damaged.
func brokenBoard(t *testing.T, s *Server, name string) *webBoard {
	t.Helper()
	b := &webBoard{s: s, entry: ailist.Board{TokenID: "dG9rZW5CYWQ", Name: name}}
	var err error
	if b.entry.RoomID, err = crypto.NewID(16); err != nil {
		t.Fatal(err)
	}
	if b.entry.Secret, err = crypto.NewSecret(); err != nil {
		t.Fatal(err)
	}
	if b.entry.Key, err = crypto.NewKey(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.cfg.DataDir, "rooms", b.entry.RoomID+".db"), []byte("no database at all"), 0o600); err != nil {
		t.Fatal(err)
	}
	return b
}

// TestMCPBrokenBoard: a board whose file is damaged is no closed one, and does not hide the others.
func TestMCPBrokenBoard(t *testing.T) {
	var log syncBuffer
	s, _ := newRecordServer(t, &log, nil)
	good, broken := newWebBoard(t, s, "read"), brokenBoard(t, s, "Broken")
	app := connectApp(t, s, good, broken)
	if text, failed := toolText(t, app.send(listCall)); failed || strings.Count(text, "could not be checked") != 1 || strings.Count(text, "read only") != 1 {
		t.Errorf("list_boards: %v %q", failed, text)
	}
	call := strings.Replace(boardCall, `"arguments":{}`, `"arguments":{"board":"`+broken.entry.RoomID+`"}`, 1)
	if text, failed := toolText(t, app.send(call)); !failed || text != errBoardFailed.Error() {
		t.Errorf("get_board: %v %q", failed, text)
	}
	if !strings.Contains(log.String(), "mcp: board failed") {
		t.Error("the log does not say that a board failed")
	}
	free(t, s)
}

// TestMCPNothingKept: two calls share nothing. The second one sees what changed, and after a call its
// keys are zero and nothing holds it any more.
func TestMCPNothingKept(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	var done []weak.Pointer[mcpCall]
	s.mcpDone = func(c *mcpCall) {
		if len(c.list.Boards) != 0 {
			t.Error("the call still has its list")
		}
		done = append(done, weak.Make(c))
	}
	b := newWebBoard(t, s, "read")
	b.cards(t, 1, 1, 10)
	app := connectApp(t, s, b)
	if text, failed := toolText(t, app.send(boardCall)); failed || !strings.Contains(text, "Card 1") {
		t.Fatalf("first call: %q", text)
	}
	b.cards(t, 2, 2, 10)
	if text, failed := toolText(t, app.send(boardCall)); failed || !strings.Contains(text, "Card 2") {
		t.Errorf("second call: %q", text)
	}
	if rec := app.send(toolsList); rec.Code != 200 {
		t.Errorf("tools/list: %d", rec.Code)
	}
	path := "/api/v1/rooms/" + b.entry.RoomID + "/tokens/" + b.entry.TokenID
	if rec := doReq(t, s, "DELETE", path, nil, bearer(b.secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if text, failed := toolText(t, app.send(boardCall)); !failed || strings.Contains(text, "Card") {
		t.Errorf("after revoking: %q", text)
	}
	if len(done) != 4 {
		t.Fatalf("%d calls ended, want 4", len(done))
	}
	for i, call := range done {
		waitFor(t, 5*time.Second, func() bool { runtime.GC(); return call.Value() == nil }, fmt.Sprintf("call %d is still in memory", i))
	}
	free(t, s)
}

// TestCallWiped: closing a call zeroes every key and secret it had.
func TestCallWiped(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "read")
	app := connectApp(t, s, b)
	rec, err := s.instance.UseAIConnection(t.Context(), app.token.Hash(), s.nowMillis())
	if err != nil {
		t.Fatal(err)
	}
	wrapKey, err := app.token.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	call, err := s.openCall(wrapKey, rec)
	if err != nil {
		t.Fatal(err)
	}
	boards := call.list.Boards
	if len(boards) != 1 || boards[0].Key != b.entry.Key {
		t.Fatalf("%d boards, or another key", len(boards))
	}
	call.close()
	if boards[0].Key != (crypto.Key{}) || strings.Trim(string(boards[0].Secret), "\x00") != "" {
		t.Error("the list still has a key or a secret")
	}
}

func TestMCPNoSecretsInLogs(t *testing.T) {
	// The log of this server is not redacted, so a slip shows.
	var log syncBuffer
	s, _ := newRecordServer(t, &log, nil)
	b, broken := newWebBoard(t, s, "edit"), brokenBoard(t, s, "Numbat list")
	app := connectApp(t, s, b, broken)
	base := newHTTP(t, s)
	cs := app.session(t, base)
	callTool(t, cs, "list_boards", nil)
	callTool(t, cs, "get_board", map[string]any{"board": webName})
	callTool(t, cs, "create_card", map[string]any{"board": webName, "title": "Secret plan Zebra", "column": "To do"})
	payloads, _ := b.stored(t)
	var card events.CardCreated
	if err := json.Unmarshal(payloads[len(payloads)-1].Data, &card); err != nil {
		t.Fatal(err)
	}
	callTool(t, cs, "add_comment", map[string]any{"board": webName, "cardId": card.CardID, "text": "Hidden comment Wombat"})
	callTool(t, cs, "get_card", map[string]any{"board": "Echidna", "cardId": "Platypus"})
	wrong, err := crypto.NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	reqFrom(s, "POST", mcpPath+"?t="+wrong.String(), appAddress, "{}", "Authorization: Bearer "+wrong.String())
	reqFrom(s, "POST", mcpPath, appAddress, "{}", "Authorization: Bearer kan_local_Dingo")

	// What a client sends in places the SDK writes into its log.
	for _, message := range []string{
		`{"jsonrpc":"2.0","id":"Bandicoot","method":"Bandicoot"}`,
		`{"jsonrpc":"2.0","id":"Bandicoot","method":"tools/call","params":{"name":"Bandicoot"}}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"Bandicoot","reason":"Bandicoot"}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_card","arguments":{"cardId":{"Bandicoot":1}}}}`,
		`{"Bandicoot`,
	} {
		app.send(message)
		app.send(message, "Mcp-Protocol-Version: 2026-07-28")
		app.send(message, "Mcp-Protocol-Version: Bandicoot")
	}
	// Every kind of failure: a list and a board that do not open, a damaged room.
	b.entry.Key[0] ^= 1
	app.setBoards(t, b, broken)
	b.entry.Key[0] ^= 1
	callTool(t, cs, "get_board", map[string]any{"board": webName})
	callTool(t, cs, "get_board", map[string]any{"board": broken.entry.Name})
	rec := sendJSON(t, s, "PUT", aiPath, app.auth, fields{"ifVersion": app.version, "list": sealed(t, 4096)})
	wantVersion(t, "a list that nobody can open", rec, 200, app.version+1)
	wantError(t, "a list that does not open", app.send(boardCall), 500, "internal")

	if !waitLogContains(&log, `"path":"/mcp"`, 5*time.Second) || !strings.Contains(log.String(), "does not open") {
		t.Fatal("the log has no line about /mcp")
	}
	secret := func(b []byte) []string { return []string{crypto.B64U(b), hex.EncodeToString(b), fmt.Sprint(b)} }
	banned := []string{"kan_", "Zebra", "Wombat", "Echidna", "Platypus", "Dingo", "Bandicoot", "Quokka", "Numbat", app.token.Hash(), app.id}
	for _, value := range [][]byte{app.token[:], wrong[:], app.listKey[:], b.entry.Key[:], b.entry.Secret, broken.entry.Key[:], broken.entry.Secret} {
		banned = append(banned, secret(value)...)
	}
	for _, word := range banned {
		if strings.Contains(log.String(), word) {
			t.Errorf("the log holds %q", word)
		}
	}
}

// TestMCPActivity: only a call that opens a board is activity, and only in that board.
func TestMCPActivity(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	b, other := newWebBoard(t, s, "read"), newWebBoard(t, s, "read")
	other.entry.Name = "Other"
	app := connectApp(t, s, b, other)
	state := func(b *webBoard) (activity, used int64) {
		t.Helper()
		m, err := s.st.Room(t.Context(), b.entry.RoomID)
		if err != nil {
			t.Fatal(err)
		}
		tokens, err := s.st.Tokens(t.Context(), b.entry.RoomID)
		if err != nil || len(tokens) != 1 {
			t.Fatalf("%d tokens, %v", len(tokens), err)
		}
		return m.LastActivityAt, tokens[0].LastUsedAt
	}
	start, _ := state(b)
	clock.add(2 * time.Hour)
	for _, message := range []string{initialize, toolsList, listCall, boardCall,
		strings.Replace(boardCall, `"arguments":{}`, `"arguments":{"board":"nothing"}`, 1)} {
		if rec := app.send(message); rec.Code != 200 {
			t.Fatalf("%s: %d", message, rec.Code)
		}
	}
	if activity, used := state(b); activity != start || used != 0 {
		t.Errorf("activity %d, used %d; want %d and never", activity, used, start)
	}
	call := strings.Replace(boardCall, `"arguments":{}`, `"arguments":{"board":"`+b.entry.RoomID+`"}`, 1)
	if text, failed := toolText(t, app.send(call)); failed {
		t.Fatal(text)
	}
	now := clock.now().UnixMilli()
	if activity, used := state(b); activity != now || used != now {
		t.Errorf("activity %d, used %d; want %d", activity, used, now)
	}
	if activity, used := state(other); activity != start || used != 0 {
		t.Errorf("the other board: activity %d, used %d; want %d and never", activity, used, start)
	}
}

func TestMCPBudgets(t *testing.T) {
	small := config.RateLimit{N: 5, Per: time.Minute}
	setup := func(t *testing.T, change func(*config.Config)) (*Server, *fakeClock, *aiApp) {
		t.Helper()
		s, clock := newRecordServer(t, io.Discard, change)
		return s, clock, connectApp(t, s, newWebBoard(t, s, "read"))
	}

	t.Run("wrong tokens", func(t *testing.T) {
		s, clock, app := setup(t, func(c *config.Config) { c.RateLimit = small })
		wrong := func(address string) *httptest.ResponseRecorder {
			return reqFrom(s, "POST", mcpPath, address, initialize, acceptBoth, "Authorization: Bearer abc")
		}
		for i := range 5 {
			wantError(t, fmt.Sprintf("request %d", i+1), wrong(appAddress), 401, "unauthorized")
		}
		want429(t, wrong(appAddress))
		wantError(t, "from another address", wrong("198.51.100.10:1"), 401, "unauthorized")
		if rec := app.send(initialize); rec.Code != 200 {
			t.Errorf("a right token from the same address: %d", rec.Code)
		}
		for range 10 { // asking where to sign in is free
			wantError(t, "no header", reqFrom(s, "POST", mcpPath, appAddress, initialize), 401, "unauthorized")
		}
		// The budget is not the one of the rest of the server.
		if rec := reqFrom(s, "GET", aiPath, appAddress, "", "Authorization: Bearer abc"); rec.Code != 401 {
			t.Errorf("the same address on another route: %d, want 401", rec.Code)
		}
		clock.add(time.Minute)
		wantError(t, "a minute later", wrong(appAddress), 401, "unauthorized")
	})

	t.Run("connection", func(t *testing.T) {
		s, _, app := setup(t, func(c *config.Config) { c.RateLimitToken = small })
		second := connectApp(t, s, newWebBoard(t, s, "read"))
		for i := range 5 {
			if rec := app.send(toolsList); rec.Code != 200 {
				t.Fatalf("request %d: %d", i+1, rec.Code)
			}
		}
		want429(t, app.send(toolsList))
		if rec := second.send(toolsList); rec.Code != 200 {
			t.Errorf("another connection from the same address: %d", rec.Code)
		}
	})

	t.Run("token of a board", func(t *testing.T) {
		s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimitToken = small })
		b := newWebBoard(t, s, "read")
		// Two connections with the same entry share what the board allows its token.
		one, two := connectApp(t, s, b), connectApp(t, s, b)
		for i, app := range []*aiApp{one, one, one, two, two} {
			if text, failed := toolText(t, app.send(boardCall)); failed {
				t.Fatalf("call %d: %q", i+1, text)
			}
		}
		if text, failed := toolText(t, two.send(boardCall)); !failed || text != "Rate limit reached. Try again in 12 seconds." {
			t.Errorf("one call too many: %v %q", failed, text)
		}
		free(t, s)
	})

	t.Run("list_boards", func(t *testing.T) {
		s, clock, app := setup(t, nil)
		for i := range 10 {
			if text, failed := toolText(t, app.send(listCall)); failed {
				t.Fatalf("call %d: %q", i+1, text)
			}
		}
		if text, failed := toolText(t, app.send(listCall)); !failed || text != "Rate limit reached. Try again in 6 seconds." {
			t.Errorf("one call too many: %v %q", failed, text)
		}
		if text, failed := toolText(t, app.send(boardCall)); failed {
			t.Errorf("get_board: %q", text)
		}
		if text, failed := toolText(t, connectApp(t, s, newWebBoard(t, s, "read")).send(listCall)); failed {
			t.Errorf("another connection from the same address: %q", text)
		}
		clock.add(6 * time.Second)
		if text, failed := toolText(t, app.send(listCall)); failed {
			t.Errorf("6 seconds later: %q", text)
		}
	})
}

func TestMCPBodies(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	padded := func(size int) string { return listCall + strings.Repeat(" ", size-len(listCall)) }
	if rec := app.send(padded(mcpBodyLimit)); rec.Code != 200 {
		t.Errorf("a body of the full size: %d", rec.Code)
	}
	wantError(t, "a larger body", app.send(padded(mcpBodyLimit+1)), 413, "payload_too_large")
	create := `{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":"create_card","arguments":{"title":"Batch","column":"To do"}}}`
	for _, batch := range []string{
		"[" + fmt.Sprintf(create, 1) + "," + fmt.Sprintf(create, 2) + "]",
		" \r\n\t[" + fmt.Sprintf(create, 1) + "]",
		"[]", "[",
	} {
		wantError(t, batch[:min(10, len(batch))], app.send(batch), 400, "bad_request")
		wantError(t, "with an old version", app.send(batch, "Mcp-Protocol-Version: 2025-03-26"), 400, "bad_request")
	}
	if payloads, _ := b.stored(t); len(payloads) != 1 {
		t.Errorf("%d events are stored, want 1", len(payloads))
	}
	for _, body := range []string{"null", "{}", `"text"`, `{"jsonrpc":"2.0"`} {
		if rec := app.send(body); rec.Code != 400 {
			t.Errorf("%s: %d", body, rec.Code)
		}
	}

	// A body that breaks off, and one that nobody has memory for.
	broken := httptest.NewRequest("POST", mcpPath, io.MultiReader(strings.NewReader(`{"json`), brokenReader{}))
	broken.Header.Set("Authorization", "Bearer "+app.token.String())
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, broken)
	wantError(t, "a body that breaks off", rec, 400, "bad_request")
	s.memoryWait = 10 * time.Millisecond
	if !s.mcpBodies.budget.TryAcquire("someone", mcpBodyMemoryPerClient) || !s.mcpBodies.budget.TryAcquire("198.51.100.9", mcpBodyMemoryPerClient) {
		t.Fatal("the memory is not free")
	}
	if msg := wantError(t, "a large body", app.send(padded(100<<10)), 429, "rate_limited"); !strings.Contains(msg, "busy") {
		t.Errorf("a large body: %q", msg)
	}
	if rec := app.send(listCall); rec.Code != 200 {
		t.Errorf("a small body needs no memory: %d", rec.Code)
	}
}

// brokenReader is a client that hangs up.
type brokenReader struct{}

func (brokenReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestCalledTool(t *testing.T) {
	for message, want := range map[string]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_card","arguments":{"name":"x"}}}`: "get_card",
		`{"jsonrpc":"2.0","id":1,"method":"tools/call"}`:                                                       "",
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":7}}`:                                   "",
		`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"name":"x"}}`:                                 "",
		`{"jsonrpc":"2.0","id":1,"method":"initialize"}`:                                                       "",
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_ca`:                               "",
		`{"method":"tools/call","params":{"name":"get_card","Name":"x","NAME":"x"},"Params":{"name":"x"}}`:     "get_card",
		`{"method":"tools/list","Method":"tools/call","params":{"name":"get_card"}}`:                           "",
		`{"method":"tools/call","params":{"Name":"get_card"}}`:                                                 "",
		`{"method":"tools/call","params":{"name":"x"},"params":{"name":"x","name":"get_card"}}`:                "get_card",
		`{"method":"tools/call","params":{"name":"get_card"},"params":{}}`:                                     "",
		`{"method":"tools/call","params":{"\u006eame":"get\u005fcard"}}`:                                       "get_card",
		`{"method":"tools/call","params":["name"]}`:                                                            "",
		`[]`: "",
		``:   "",
	} {
		if got := calledTool([]byte(message)); got != want {
			t.Errorf("%s: %q, want %q", message, got, want)
		}
	}
}

// TestMCPOnlyCalledTool: a call makes only its own tool, and every other message sees all of them.
func TestMCPOnlyCalledTool(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	for message, want := range map[string]int{boardCall: 1, listCall: 1, toolsList: 17} {
		client, server := mcpsdk.NewInMemoryTransports()
		if _, err := (&mcpCall{s: s}).server(t.Context(), []byte(message)).Connect(t.Context(), server, nil); err != nil {
			t.Fatal(err)
		}
		cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(t.Context(), client, nil)
		if err != nil {
			t.Fatal(err)
		}
		list, err := cs.ListTools(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(list.Tools) != want {
			t.Errorf("%s: %d tools, want %d", message, len(list.Tools), want)
		}
		_ = cs.Close()
	}
}

// TestMCPFieldCase: a field that differs from a known one only in its case changes nothing.
func TestMCPFieldCase(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	if text, failed := toolText(t, app.send(`{"jsonrpc":"2.0","id":1,"method":"tools/call","Params":{},"params":{"name":"get_board","Name":"x","arguments":{}}}`)); failed || !strings.Contains(text, webName) {
		t.Errorf("get_board: %q", text)
	}
	if rec := app.send(`{"jsonrpc":"2.0","id":1,"method":"tools/list","Method":"tools/call","params":{"name":"get_board"}}`); strings.Count(rec.Body.String(), `"inputSchema"`) != 17 {
		t.Errorf("tools/list: %s", rec.Body)
	}
}

func TestMCPMethods(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	for _, method := range []string{"GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PROPFIND"} {
		req := httptest.NewRequest(method, mcpPath, unreadBody{t})
		req.Header.Set("Accept", "text/event-stream")
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		if rec.Code != 401 || rec.Header().Get("WWW-Authenticate") == "" {
			t.Errorf("%s without a token: %d", method, rec.Code)
		}
		req.Header.Set("Authorization", "Bearer "+app.token.String())
		rec = httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		if rec.Code != 405 || rec.Header().Get("Allow") != "POST" {
			t.Errorf("%s: %d, Allow %q", method, rec.Code, rec.Header().Get("Allow"))
		}
	}
	for _, method := range []string{"POST", "TRACE", "PROPFIND"} { // paths that only begin like it
		if rec := reqFrom(s, method, mcpPath+"/x", appAddress, ""); rec.Code != 404 {
			t.Errorf("%s %s/x: %d, want 404", method, mcpPath, rec.Code)
		}
	}
}

// TestMCPFromAWebsite: a page on another site gets no permission to read an answer or to send a token,
// and has nothing to gain from a request without one.
func TestMCPFromAWebsite(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	site := []string{"Origin: https://evil.example", "Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: cors", "Cookie: a=b"}
	preflight := reqFrom(s, "OPTIONS", mcpPath, appAddress, "", append(site, "Access-Control-Request-Method: POST",
		"Access-Control-Request-Headers: authorization,content-type")...)
	plain := reqFrom(s, "POST", mcpPath, appAddress, boardCall, append(site, acceptBoth)...)
	withToken := app.send(boardCall, site...)
	for name, rec := range map[string]*httptest.ResponseRecorder{"preflight": preflight, "without a token": plain, "with the token": withToken} {
		if name != "with the token" && rec.Code != 401 {
			t.Errorf("%s: %d, want 401", name, rec.Code)
		}
		for header := range rec.Header() {
			if strings.HasPrefix(header, "Access-Control-") || header == "Set-Cookie" {
				t.Errorf("%s: the answer has %s", name, header)
			}
		}
	}
	// Programs send such headers too; the token alone decides.
	if withToken.Code != 200 {
		t.Errorf("with the token: %d", withToken.Code)
	}
}

// postTo sends one message over a real connection, with the host a reverse proxy passes on.
func postTo(t *testing.T, base string, a *aiApp, body string) (status int, answer string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), "POST", base+mcpPath, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "board.example.com"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+a.token.String())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res.StatusCode, string(b)
}

// TestMCPLocalhostHost: a reverse proxy on the same machine connects to 127.0.0.1 with the public host.
func TestMCPLocalhostHost(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	if status, body := postTo(t, newHTTP(t, s), app, boardCall); status != 200 {
		t.Errorf("status %d %s, want 200", status, body)
	}
}

// TestMCPProtocol: what the SDK does with versions and messages that are no tool call.
func TestMCPProtocol(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	if rec := app.send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`); rec.Code != 202 || rec.Body.Len() != 0 {
		t.Errorf("a notification: %d %q, want 202", rec.Code, rec.Body.String())
	}
	for _, version := range []string{"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"} {
		if text, failed := toolText(t, app.send(boardCall, "Mcp-Protocol-Version: "+version)); failed {
			t.Errorf("%s: %q", version, text)
		}
	}
	if rec := app.send(boardCall, "Mcp-Protocol-Version: 2020-01-01"); rec.Code != 400 {
		t.Errorf("an unknown version: %d", rec.Code)
	}
	rec := app.send(boardCall, "Mcp-Session-Id: made-up")
	if rec.Code != 200 || rec.Header().Get("Mcp-Session-Id") != "" {
		t.Errorf("a session id: %d %v", rec.Code, rec.Header())
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q", got)
	}

	// The newest version lets a client wait for news. There are none, so the answer comes at once and no
	// list stays open behind it.
	const listen = `{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",` +
		`"io.modelcontextprotocol/clientInfo":{"name":"t","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}},` +
		`"notifications":{"toolsListChanged":true,"promptsListChanged":true,"resourcesListChanged":true,"resourceSubscriptions":["a"]}}}`
	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		answer <- app.send(listen, "Mcp-Protocol-Version: 2026-07-28", "Mcp-Method: subscriptions/listen")
	}()
	select {
	case rec := <-answer:
		if !strings.Contains(rec.Body.String(), "subscriptions/acknowledged") {
			t.Errorf("subscriptions/listen: %d %s", rec.Code, rec.Body.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("subscriptions/listen keeps the request open")
	}
}

func TestMCPWithoutInstance(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimit = config.RateLimit{N: 5, Per: time.Minute} })
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	in := s.instance
	s.instance = nil
	for range 6 { // not the app's fault, so not charged
		wantError(t, "no instance.db", app.send(boardCall), 503, "storage_unavailable")
	}
	s.instance = in
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	wantError(t, "closed", app.send(boardCall), 503, "storage_unavailable")
}

// TestAITokenOnlyForMCP: the token of an AI app opens no other route, whatever form it is sent in.
func TestAITokenOnlyForMCP(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	room := "/api/v1/rooms/" + b.entry.RoomID
	routes := map[string]string{
		"GET " + room: "", "POST " + room + "/events": `{}`, "GET " + room + "/events": "", "GET " + room + "/snapshot": "",
		"PUT " + room + "/snapshot": `{}`, "POST " + room + "/links/edit": `{}`, "GET " + room + "/stream": "", "POST " + room + "/presence": `{}`,
		"GET " + room + "/tokens": "", "POST " + room + "/tokens": `{}`, "PATCH " + room + "/tokens/" + b.entry.TokenID: `{}`,
		"DELETE " + room + "/tokens/" + b.entry.TokenID: "",
	}
	for _, r := range recordRequests(t, b.entry.RoomID, b.secrets[store.RoleOwner]) {
		if !r.isCreate() { // a new record takes any fresh secret
			routes[r.name()] = `{}`
		}
	}
	if len(routes) < 20 {
		t.Fatalf("only %d routes", len(routes))
	}
	for route, body := range routes {
		method, path, _ := strings.Cut(route, " ")
		if rec := reqFrom(s, method, path, appAddress, body, "Authorization: Bearer "+app.token.String()); rec.Code != 401 {
			t.Errorf("%s with the token: %d, want 401", route, rec.Code)
		}
		if rec := reqFrom(s, method, path, appAddress, body, "Authorization: Bearer "+bearer(app.token[:])); rec.Code != 401 && rec.Code != 404 {
			t.Errorf("%s with the bytes of the token: %d, want 401 or 404", route, rec.Code)
		}
	}
	if rec := app.send(boardCall); rec.Code != 200 {
		t.Errorf("/mcp afterwards: %d", rec.Code)
	}
}

// slowServer serves s with a short ReadTimeout.
func slowServer(t *testing.T, s *Server) string {
	t.Helper()
	ts := httptest.NewUnstartedServer(s.Handler())
	ts.Config.ReadTimeout = 200 * time.Millisecond
	ts.Start()
	t.Cleanup(ts.Close)
	return ts.URL
}

// TestMCPWaitsForAPlace: a call that waits longer than the server waits for a request still gets its
// answer, one that waits too long is told so, and one whose client is gone stops waiting.
func TestMCPWaitsForAPlace(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	s.memoryWait = time.Minute
	b, revoked := newWebBoard(t, s, "read"), newWebBoard(t, s, "read")
	app := connectApp(t, s, b)
	base := slowServer(t, s)
	_, done := b.open(t, app.id) // another call of the same connection
	time.AfterFunc(600*time.Millisecond, done)
	if status, body := postTo(t, base, app, boardCall); status != 200 || !strings.Contains(body, webName) {
		t.Errorf("after the wait: %d %q", status, body)
	}

	_, done = b.open(t, app.id)
	ended := make(chan struct{})
	s.mcpDone = func(*mcpCall) { close(ended) }
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("tcp", u.Host)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fmt.Fprintf(c, "POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nAccept: application/json, text/event-stream\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", app.token, len(boardCall), boardCall)
	select {
	case <-ended:
		t.Fatal("the call did not wait")
	case <-time.After(400 * time.Millisecond):
	}
	_ = c.Close()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Fatal("the call goes on without its client")
	}
	s.mcpDone = nil
	s.memoryWait = 10 * time.Millisecond
	if text, failed := toolText(t, app.send(boardCall)); !failed || text != "The server is busy. Try again in a moment." {
		t.Errorf("no place: %v %q", failed, text)
	}
	// A closed board is reported all the same.
	app.setBoards(t, b, revoked)
	path := "/api/v1/rooms/" + revoked.entry.RoomID + "/tokens/" + revoked.entry.TokenID
	if rec := doReq(t, s, "DELETE", path, nil, bearer(revoked.secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	call := strings.Replace(boardCall, `"arguments":{}`, `"arguments":{"board":"`+revoked.entry.RoomID+`"}`, 1)
	if text, failed := toolText(t, app.send(call)); !failed || !strings.HasSuffix(text, "is not open to this AI app any more.") {
		t.Errorf("a closed board without a place: %v %q", failed, text)
	}
	done()
	free(t, s)
}

// TestMCPRunsToItsEnd: a change that has begun is finished when the client is gone.
func TestMCPRunsToItsEnd(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)
	base := newHTTP(t, s)
	reached, resume := make(chan struct{}), make(chan struct{})
	s.writer = &pausedWriter{roomWriter: s.st, reached: reached, resume: resume}
	ended := make(chan struct{})
	s.mcpDone = func(*mcpCall) { close(ended) }
	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(ctx, "POST", base+mcpPath, strings.NewReader(
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_card","arguments":{"title":"Whole","column":"To do","labels":["one","two"]}}}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+app.token.String())
	go func() {
		if res, err := http.DefaultClient.Do(req); err == nil {
			_ = res.Body.Close()
		}
	}()
	<-reached
	cancel()
	time.Sleep(100 * time.Millisecond)
	select {
	case <-ended:
		t.Error("the list was dropped while the tool runs")
	default:
	}
	close(resume)
	<-ended
	payloads, _ := b.stored(t)
	labels := 0
	for _, p := range payloads {
		if p.Type == events.TypeCardLabeled {
			labels++
		}
	}
	if labels != 2 {
		t.Errorf("the card has %d labels, want 2", labels)
	}
	free(t, s)
}

// pausedWriter stops at the first event until resume is closed.
type pausedWriter struct {
	roomWriter
	reached, resume chan struct{}
	seen            bool
}

func (w *pausedWriter) AppendEvents(ctx context.Context, roomID string, by store.Credential, evs []store.NewEvent, now int64) ([]store.AppendResult, error) {
	if !w.seen {
		w.seen = true
		close(w.reached)
		<-w.resume
	}
	return w.roomWriter.AppendEvents(ctx, roomID, by, evs, now)
}

// TestMCPOverRun: the server as the program runs it, with its connection limits. It ends a connection
// that carried a token, whatever the answer was, and keeps one that did not.
func TestMCPOverRun(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	addr := runServer(t, s)
	wrong := *app
	wrong.token[0] ^= 1
	for name, c := range map[string]struct {
		request string
		status  int
		kept    bool
	}{
		"a call":       {app.raw(boardCall), 200, false},
		"a wrong one":  {wrong.raw(boardCall), 401, false},
		"no JSON":      {app.raw("[]"), 400, false},
		"GET":          {"GET /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + app.token.String() + "\r\n\r\n", 405, false},
		"sign in":      {"GET /mcp HTTP/1.1\r\nHost: x\r\n\r\n", 401, true},
		"another page": {"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n", 200, true},
	} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
		in := bufio.NewReader(conn)
		_, _ = io.WriteString(conn, c.request)
		res, err := http.ReadResponse(in, nil)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != c.status || c.status == 200 && name == "a call" && !strings.Contains(string(body), webName) {
			t.Errorf("%s: %d %v %s", name, res.StatusCode, err, body)
		}
		_, _ = io.WriteString(conn, "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
		_, err = http.ReadResponse(in, nil)
		if kept := err == nil; kept != c.kept || res.Close == c.kept {
			t.Errorf("%s: the connection is kept: %v, want %v", name, kept, c.kept)
		}
		_ = conn.Close()
	}
}
