package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	neturl "net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/server"
	"github.com/VidGuiCode/kanished/internal/store"
)

// noEnv is a getenv without any variable.
func noEnv(string) string { return "" }

// syncBuf is a buffer runMCP's logger may write while the test reads it.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestRunMCPNoToken(t *testing.T) {
	var out, errOut bytes.Buffer
	if code := runMCP(nil, strings.NewReader(""), &out, &errOut, noEnv); code != 2 {
		t.Fatalf("exit %d, want 2", code)
	}
	if errOut.String() != "kanished mcp: no token; pass --token or set KANISHED_TOKEN\n" || out.Len() != 0 {
		t.Fatalf("stderr %q, stdout %q", errOut.String(), out.String())
	}
}

func TestRunMCPBadToken(t *testing.T) {
	for _, args := range [][]string{
		{"--token", "garbage-token-value"},
		{"--token=kan_local_garbagevalue"},
		{"kan_local_positionalvalue"},
		{"--nope=secretvalue"},
		{"--kan_local_secretvalue"},
	} {
		var out, errOut bytes.Buffer
		if code := runMCP(args, strings.NewReader(""), &out, &errOut, noEnv); code != 2 {
			t.Fatalf("%v: exit %d, want 2", args, code)
		}
		for _, s := range []string{"garbage", "positionalvalue", "secretvalue"} {
			if strings.Contains(errOut.String(), s) {
				t.Fatalf("%v: stderr echoes the input: %q", args, errOut.String())
			}
		}
		if out.Len() != 0 {
			t.Fatalf("%v: stdout %q", args, out.String())
		}
	}
	var errOut bytes.Buffer
	runMCP([]string{"--token", "garbage"}, strings.NewReader(""), io.Discard, &errOut, noEnv)
	if errOut.String() != "kanished mcp: the token is not valid (copy it again from the API tokens page)\n" {
		t.Fatalf("stderr %q", errOut.String())
	}
}

// webToken is a valid token of the retired kind.
func webToken(t *testing.T) string {
	t.Helper()
	secret, _ := crypto.NewSecret()
	key, _ := crypto.NewKey()
	return crypto.Token{Kind: "web", URL: "https://kanished.example", RoomID: "Qm9hcmQxMjM0NTY3ODkwMQ", TokenID: "tokenAAAAAA", Secret: secret, Key: key}.String()
}

func TestRunMCPWebToken(t *testing.T) {
	var errOut bytes.Buffer
	if code := runMCP([]string{"--token", webToken(t)}, strings.NewReader(""), io.Discard, &errOut, noEnv); code != 2 {
		t.Fatalf("exit %d, want 2", code)
	}
	if errOut.String() != "kanished mcp: tokens that begin with kan_web_ are not used any more; create a local token on the API tokens page\n" {
		t.Fatalf("stderr %q", errOut.String())
	}
}

// TestRunMCPAIToken: the token of a web AI app does not work here, and what comes back says what does.
func TestRunMCPAIToken(t *testing.T) {
	token, err := crypto.NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{token.String(), " " + token.String()[:20]} {
		var errOut bytes.Buffer
		code := runMCP([]string{"--token", value}, strings.NewReader(""), io.Discard, &errOut, noEnv)
		if code != 2 || errOut.String() != "kanished mcp: this token is for a web AI app; the bridge needs a local token (create one on the API tokens page)\n" {
			t.Errorf("exit %d, stderr %q", code, errOut.String())
		}
	}
}

func TestRunMCPEnvToken(t *testing.T) {
	// The env token is used when there is no flag: a web token from the env gives the web sentence.
	tok := webToken(t)
	var errOut bytes.Buffer
	env := func(k string) string {
		if k == "KANISHED_TOKEN" {
			return tok
		}
		return ""
	}
	if code := runMCP(nil, strings.NewReader(""), io.Discard, &errOut, env); code != 2 || !strings.Contains(errOut.String(), "kan_web_ are not used any more") {
		t.Fatalf("exit %d, stderr %q", code, errOut.String())
	}
}

func TestRunMCPFlagWins(t *testing.T) {
	// The flag beats the env: a garbage flag with a valid env token is refused as not valid.
	tok := webToken(t)
	var errOut bytes.Buffer
	env := func(k string) string {
		if k == "KANISHED_TOKEN" {
			return tok
		}
		return ""
	}
	if code := runMCP([]string{"--token", "garbage"}, strings.NewReader(""), io.Discard, &errOut, env); code != 2 ||
		!strings.Contains(errOut.String(), "the token is not valid") {
		t.Fatalf("exit %d, stderr %q", code, errOut.String())
	}
}

func TestRunMCPServerDown(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	tok := localToken(t, url, "Qm9hcmQxMjM0NTY3ODkwMQ", "tokenAAAAAA")
	var out, errOut bytes.Buffer
	if code := runMCP([]string{"--token", tok.String()}, strings.NewReader(""), &out, &errOut, noEnv); code != 1 {
		t.Fatalf("exit %d, want 1; stderr %q", code, errOut.String())
	}
	// The retries log a warn line each; the last line is the plain sentence.
	lines := strings.Split(strings.TrimSpace(errOut.String()), "\n")
	if !strings.HasPrefix(lines[len(lines)-1], "kanished mcp: ") || out.Len() != 0 {
		t.Fatalf("stderr %q, stdout %q", errOut.String(), out.String())
	}
	if strings.Contains(errOut.String(), crypto.B64U(tok.Secret)) {
		t.Fatal("stderr holds the secret")
	}
}

// localToken returns a local token with fresh secret and key.
func localToken(t *testing.T, url, roomID, tokenID string) crypto.Token {
	t.Helper()
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	return crypto.Token{Kind: "local", URL: url, RoomID: roomID, TokenID: tokenID, Secret: secret, Key: key}
}

// e2eRoom is a room on a real server: its key and the edit link secret.
type e2eRoom struct {
	base   string
	id     string
	key    crypto.Key
	edit   string // bearer of the edit link
	client *http.Client
}

// call sends a JSON request to the real server and decodes the answer.
func (r *e2eRoom) call(t *testing.T, method, path, bearer string, body, out any) int {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rdr = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, r.base+path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := r.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil {
		_ = json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode
}

// post encrypts p with the room key and posts it with the edit link.
func (r *e2eRoom) post(t *testing.T, p events.Payload) {
	t.Helper()
	blob, err := events.Encrypt(r.key, r.id, p)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := crypto.NewID(16)
	if code := r.call(t, "POST", "/api/v1/rooms/"+r.id+"/events", r.edit, map[string]string{"id": id, "blob": blob}, nil); code != 201 {
		t.Fatalf("post %s: %d", p.Type, code)
	}
}

// newE2ERoom starts the real server.Handler() on a temp data dir and creates a room with Go crypto.
func newE2ERoom(t *testing.T) (*e2eRoom, string) {
	t.Helper()
	cfg := config.Default()
	cfg.DataDir = t.TempDir()
	cfg.RateLimit = config.RateLimit{N: 100000, Per: time.Minute}
	log := slog.New(slog.NewJSONHandler(io.Discard, nil))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	webFS := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<!doctype html>")}}
	srv := httptest.NewServer(server.New(cfg, log, fs.FS(webFS), st).Handler())
	t.Cleanup(srv.Close)

	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	secrets := map[string][]byte{}
	hashes := map[string]string{}
	for _, role := range []string{"view", "edit", "owner"} {
		s, _ := crypto.NewSecret()
		secrets[role], hashes[role] = s, crypto.HashSecret(s)
	}
	r := &e2eRoom{base: srv.URL, key: key, edit: crypto.B64U(secrets["edit"]), client: srv.Client()}
	var created struct {
		RoomID string `json:"roomId"`
	}
	if code := r.call(t, "POST", "/api/v1/rooms", "", map[string]any{"secretHashes": hashes}, &created); code != 201 {
		t.Fatalf("create room: %d", code)
	}
	r.id = created.RoomID
	owner := crypto.B64U(secrets["owner"])
	blob, _ := events.Encrypt(key, r.id, events.Payload{V: 1, Type: events.TypeRoomCreated, By: "memberAna01", At: 1,
		Data: []byte(`{"name":"Bridge room","columns":[{"columnId":"colTodo0001","title":"To do","done":false},{"columnId":"colDone0001","title":"Done","done":true}]}`)})
	id, _ := crypto.NewID(16)
	if code := r.call(t, "POST", "/api/v1/rooms/"+r.id+"/events", owner, map[string]string{"id": id, "blob": blob}, nil); code != 201 {
		t.Fatalf("room.created: %d", code)
	}
	r.post(t, events.Payload{V: 1, Type: events.TypeMemberJoined, By: "memberAna01", At: 2,
		Data: []byte(`{"memberId":"memberAna01","name":"Ana","kind":"human"}`)})
	return r, srv.URL
}

// newE2EToken creates a local token through POST …/tokens with the edit link.
func (r *e2eRoom) newToken(t *testing.T, rights string) crypto.Token {
	t.Helper()
	tok := localToken(t, r.base, r.id, "")
	nameBlob, err := crypto.Seal(r.key, r.id, crypto.PurposeTokenName, []byte(`{"name":"Test agent"}`))
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		TokenID string `json:"tokenId"`
	}
	body := map[string]any{"secretHash": crypto.HashSecret(tok.Secret), "kind": "local", "rights": rights, "nameBlob": nameBlob}
	if code := r.call(t, "POST", "/api/v1/rooms/"+r.id+"/tokens", r.edit, body, &out); code != 201 {
		t.Fatalf("create token: %d", code)
	}
	tok.TokenID, tok.Key = out.TokenID, r.key
	return tok
}

// bridgeSession runs runMCP over pipes and returns a connected SDK client session and the exit
// code channel.
func bridgeSession(t *testing.T, args []string, env func(string) string, stdout io.Writer, stderr io.Writer) (*mcpsdk.ClientSession, chan int) {
	t.Helper()
	inR, inW := io.Pipe()   // client → bridge stdin
	outR, outW := io.Pipe() // bridge stdout → client
	done := make(chan int, 1)
	go func() {
		code := runMCP(args, inR, io.MultiWriter(outW, stdout), stderr, env)
		_ = outW.Close()
		done <- code
	}()
	cs, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "test"}, nil).Connect(context.Background(),
		&mcpsdk.IOTransport{Reader: outR, Writer: inW}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return cs, done
}

// callText calls a tool and returns its text and IsError.
func callText(t *testing.T, cs *mcpsdk.ClientSession, name string, args map[string]any) (string, bool) {
	t.Helper()
	res, err := cs.CallTool(context.Background(), &mcpsdk.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if len(res.Content) != 1 {
		t.Fatalf("%s: %d content items", name, len(res.Content))
	}
	tc, ok := res.Content[0].(*mcpsdk.TextContent)
	if !ok {
		t.Fatalf("%s: content %T", name, res.Content[0])
	}
	return tc.Text, res.IsError
}

func TestRunMCPEndToEnd(t *testing.T) {
	room, _ := newE2ERoom(t)
	tok := room.newToken(t, "edit")
	var stdout bytes.Buffer
	stderr := &syncBuf{}
	env := func(k string) string {
		if k == "KANISHED_LOG_LEVEL" {
			return "debug" // the most log lines, for the no-secrets check
		}
		return ""
	}
	cs, done := bridgeSession(t, []string{"--token", tok.String()}, env, &stdout, stderr)

	tools, err := cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(tools.Tools) != 17 {
		t.Fatalf("%d tools, want 17", len(tools.Tools))
	}
	text, isErr := callText(t, cs, "get_board", nil)
	if isErr || !strings.Contains(text, "Bridge room") || !strings.Contains(text, "To do") {
		t.Fatalf("get_board: %v %s", isErr, text)
	}
	const title = "Try the bridge zq7"
	text, isErr = callText(t, cs, "create_card", map[string]any{"title": title, "column": "To do", "assignees": []string{"me"}})
	if isErr || !strings.HasPrefix(text, "Created card ") {
		t.Fatalf("create_card: %s", text)
	}
	cardID := strings.Fields(text)[2]
	text, isErr = callText(t, cs, "get_card", map[string]any{"cardId": cardID})
	if isErr || !strings.Contains(text, title) {
		t.Fatalf("get_card: %s", text)
	}

	// Another client changes the board between two tool calls: the next call sees it.
	room.post(t, events.Payload{V: 1, Type: events.TypeCardMoved, By: "memberAna01", At: 3,
		Data: fmt.Appendf(nil, `{"cardId":%q,"columnId":"colDone0001","after":null}`, cardID)})
	text, _ = callText(t, cs, "get_board", nil)
	done1 := strings.Index(text, "Done")
	if done1 < 0 || !strings.Contains(text[done1:], title) {
		t.Fatalf("the moved card is not under Done:\n%s", text)
	}

	// The stored data holds no plaintext.
	assertNoPlaintext(t, title)

	// Revoke the token: the next tool call says so.
	if code := room.call(t, "DELETE", "/api/v1/rooms/"+room.id+"/tokens/"+tok.TokenID, room.edit, nil, nil); code != 204 {
		t.Fatalf("revoke: %d", code)
	}
	text, isErr = callText(t, cs, "get_board", nil)
	if !isErr || !strings.HasPrefix(text, "This token is not valid anymore: ") {
		t.Fatalf("after revoke: %v %s", isErr, text)
	}

	// Closing stdin ends the session with exit 0.
	_ = cs.Close()
	select {
	case code := <-done:
		if code != 0 {
			t.Fatalf("exit %d, want 0; stderr %s", code, stderr.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runMCP did not end after stdin closed")
	}

	// stdout held only JSON-RPC lines; stderr holds no secret and no content.
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		var msg map[string]any
		if err := json.Unmarshal([]byte(line), &msg); err != nil || msg["jsonrpc"] != "2.0" {
			t.Fatalf("stdout line is not JSON-RPC: %q", line)
		}
	}
	for _, s := range []string{tok.String(), crypto.B64U(tok.Secret), crypto.B64U(tok.Key[:]), title, "Bridge room"} {
		if strings.Contains(stderr.String(), s) {
			t.Fatalf("stderr holds a secret or content: %s", stderr.String())
		}
	}
}

// assertNoPlaintext fails when any file under the test's temp dirs holds s.
func assertNoPlaintext(t *testing.T, s string) {
	t.Helper()
	root := filepath.Dir(t.TempDir()) // the parent holds every TempDir of this test
	n := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		n++
		if bytes.Contains(b, []byte(s)) {
			t.Errorf("%s holds the plaintext", filepath.Base(path))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if n == 0 {
		t.Fatal("no stored file was checked")
	}
}

func TestRunMCPReadToken(t *testing.T) {
	room, _ := newE2ERoom(t)
	tok := room.newToken(t, "read")
	cs, done := bridgeSession(t, []string{"--token", tok.String()}, noEnv, io.Discard, &syncBuf{})
	text, isErr := callText(t, cs, "create_card", map[string]any{"title": "x", "column": "To do"})
	if !isErr || text != "This token is read-only. Its rights cannot be changed: a person who can edit this board can create a new token with Read and edit in Kanished, under Room > API tokens." {
		t.Fatalf("create_card with a read token: %v %s", isErr, text)
	}
	_ = cs.Close()
	if code := <-done; code != 0 {
		t.Fatalf("exit %d", code)
	}
}

func TestRunMCPRevokedAtStart(t *testing.T) {
	room, _ := newE2ERoom(t)
	tok := room.newToken(t, "edit")
	if code := room.call(t, "DELETE", "/api/v1/rooms/"+room.id+"/tokens/"+tok.TokenID, room.edit, nil, nil); code != 204 {
		t.Fatalf("revoke: %d", code)
	}
	var out, errOut bytes.Buffer
	if code := runMCP([]string{"--token", tok.String()}, strings.NewReader(""), &out, &errOut, noEnv); code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	if !strings.HasPrefix(errOut.String(), "kanished mcp: This token is not valid anymore") || out.Len() != 0 {
		t.Fatalf("stderr %q stdout %q", errOut.String(), out.String())
	}
}

// wantExit closes the session and checks how the program ends.
func wantExit(t *testing.T, cs *mcpsdk.ClientSession, done chan int, want int) {
	t.Helper()
	_ = cs.Close()
	select {
	case code := <-done:
		if code != want {
			t.Fatalf("exit %d, want %d", code, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("runMCP did not end after stdin closed")
	}
}

// TestRunMCPSaysWhyRevoked: an MCP client gets the reason, not only a closed connection.
func TestRunMCPSaysWhyRevoked(t *testing.T) {
	room, _ := newE2ERoom(t)
	tok := room.newToken(t, "edit")
	if code := room.call(t, "DELETE", "/api/v1/rooms/"+room.id+"/tokens/"+tok.TokenID, room.edit, nil, nil); code != 204 {
		t.Fatalf("revoke: %d", code)
	}
	const why = "This token is not valid anymore: it was revoked, or the room was burned or has expired."
	stderr := &syncBuf{}
	cs, done := bridgeSession(t, []string{"--token", tok.String()}, noEnv, io.Discard, stderr)
	if got := cs.InitializeResult().Instructions; !strings.HasPrefix(got, "The board could not be opened when this program started: "+why) {
		t.Errorf("instructions: %s", got)
	}
	if tools, err := cs.ListTools(t.Context(), nil); err != nil || len(tools.Tools) != 17 {
		t.Fatalf("tools/list: %v", err)
	}
	for _, name := range []string{"get_board", "next_task", "list_boards"} {
		if text, isErr := callText(t, cs, name, nil); !isErr || text != why {
			t.Errorf("%s: %v %s", name, isErr, text)
		}
	}
	wantExit(t, cs, done, 1)
	if stderr.String() != "kanished mcp: "+why+"\n" {
		t.Errorf("stderr %q", stderr.String())
	}
}

// TestRunMCPServerComesBack: a server that was not there at the start is tried again by the next call.
func TestRunMCPServerComesBack(t *testing.T) {
	was := startTime
	startTime = 100 * time.Millisecond
	t.Cleanup(func() { startTime = was })
	room, url := newE2ERoom(t)
	tok := room.newToken(t, "edit")
	var up atomic.Bool
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up.Load() {
			<-r.Context().Done() // no answer at all
			return
		}
		target, err := neturl.Parse(url)
		if err != nil {
			t.Error(err)
		}
		httputil.NewSingleHostReverseProxy(target).ServeHTTP(w, r)
	}))
	t.Cleanup(gate.Close)
	tok.URL = gate.URL
	stderr := &syncBuf{}
	cs, done := bridgeSession(t, []string{"--token", tok.String()}, noEnv, io.Discard, stderr)
	if got := cs.InitializeResult().Instructions; !strings.Contains(got, "The Kanished server did not answer in time.") {
		t.Errorf("instructions: %s", got)
	}
	if !strings.HasPrefix(stderr.String(), "kanished mcp: cannot reach the server (") {
		t.Errorf("stderr %q", stderr.String())
	}
	up.Store(true)
	if text, isErr := callText(t, cs, "create_card", map[string]any{"title": "Late", "column": "To do"}); isErr {
		t.Errorf("create_card: %s", text)
	}
	if text, isErr := callText(t, cs, "get_board", nil); isErr || !strings.Contains(text, "**Late**") {
		t.Errorf("get_board: %s", text)
	}
	wantExit(t, cs, done, 0)
}

// TestRunMCPUntrustedCertificate: the reason names the certificate.
func TestRunMCPUntrustedCertificate(t *testing.T) {
	t.Parallel() // the bridge tries four times
	srv := httptest.NewUnstartedServer(http.NotFoundHandler())
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.StartTLS()
	t.Cleanup(srv.Close)
	tok := localToken(t, srv.URL, "Qm9hcmQxMjM0NTY3ODkwMQ", "tokenAAAAAA")
	stderr := &syncBuf{}
	cs, done := bridgeSession(t, []string{"--token", tok.String()}, noEnv, io.Discard, stderr)
	if got := cs.InitializeResult().Instructions; !strings.Contains(got, "This computer does not trust the certificate of the Kanished server") {
		t.Errorf("instructions: %s", got)
	}
	if !strings.Contains(stderr.String(), "kanished mcp: cannot reach the server (") || strings.Contains(stderr.String(), crypto.B64U(tok.Secret)) {
		t.Errorf("stderr %q", stderr.String())
	}
	wantExit(t, cs, done, 1)
}
