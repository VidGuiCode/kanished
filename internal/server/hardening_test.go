package server

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// One place for what every route has to do. The routes come from s.api.methods, so a new one is looked at
// without a change here, or fails until it has a line in the table.

const internalBody = `{"error":{"code":"internal","message":"internal server error"}}` + "\n"

// placeholders fills the path of a route with a room and well-formed other values.
func placeholders(path, roomID string) string {
	return strings.NewReplacer("{id}", roomID, "{role}", "view", "{tokenId}", "AAAAAAAAAAA").Replace(path)
}

func TestSecurityHeadersEverywhere(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	stream, _ := openStream(t, ts, roomID, secrets[store.RoleView], "")
	checkHeaders(t, stream)
	broken := &errWriter{roomWriter: s.st, err: errors.New("x")}
	for name, c := range map[string]struct {
		status int
		send   func() *httptest.ResponseRecorder
	}{
		"page":                 {200, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/", nil, "") }},
		"file":                 {200, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/app.js", nil, "") }},
		"no file":              {404, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/x.js", nil, "") }},
		"cleaned path":         {307, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "//app.js", nil, "") }},
		"dot segments":         {404, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/a/../app.js", nil, "") }},
		"wrong method":         {405, func() *httptest.ResponseRecorder { return doReq(t, s, "OPTIONS", "/api/v1/rooms", nil, "") }},
		"api":                  {200, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, view) }},
		"api, no such address": {404, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/api/v1/x", nil, "") }},
		"api, no credential":   {401, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, "") }},
		"api, 500": {500, func() *httptest.ResponseRecorder {
			s.writer = broken
			defer func() { s.writer = s.st }()
			return doReq(t, s, "POST", "/api/v1/rooms", createBody(t, nil), "")
		}},
		"mcp, no token": {401, func() *httptest.ResponseRecorder { return doReq(t, s, "POST", mcpPath, []byte("{}"), "") }},
		"mcp":           {200, func() *httptest.ResponseRecorder { return app.send(listCall) }},
		"metadata":      {200, func() *httptest.ResponseRecorder { return doReq(t, s, "GET", authServerPath, nil, "") }},
		"registration":  {400, func() *httptest.ResponseRecorder { return register(s, "{}") }},
		"token":         {400, func() *httptest.ResponseRecorder { return postForm(s, url.Values{}) }},
	} {
		t.Run(name, func(t *testing.T) {
			rec := c.send()
			if rec.Code != c.status {
				t.Fatalf("%d %s, want %d", rec.Code, rec.Body, c.status)
			}
			checkHeaders(t, rec.Result())
		})
	}
	t.Run("OPTIONS *", func(t *testing.T) { // net/http must not answer it by itself
		checkHeaders(t, answerOf(t, rawRequest(t, runServer(t, s), "OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n")))
	})
}

// errWriter is a store that fails.
type errWriter struct {
	roomWriter
	err error
}

func (e *errWriter) CreateRoom(context.Context, string, map[store.Role]string, int, int64) error {
	return e.err
}

func (e *errWriter) AppendEvents(context.Context, string, store.Credential, []store.NewEvent, int64) ([]store.AppendResult, error) {
	return nil, e.err
}

func (e *errWriter) PutSnapshot(context.Context, string, store.Credential, int64, string, int, int64) (bool, error) {
	return false, e.err
}

func (e *errWriter) SetInactivity(context.Context, string, store.Credential, int, int64) error {
	return e.err
}

func TestHSTSOnlyViaTrustedHTTPSProxy(t *testing.T) {
	s, _ := newLimitServer(t, []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}, nil)
	for name, c := range map[string]struct {
		peer    string
		headers []string
		want    string
	}{
		"trusted, https":          {"10.0.0.2:1", []string{"X-Forwarded-Proto: https"}, "max-age=31536000"},
		"trusted, http":           {"10.0.0.2:1", []string{"X-Forwarded-Proto: http"}, ""},
		"trusted, says nothing":   {"10.0.0.2:1", nil, ""},
		"trusted, header twice":   {"10.0.0.2:1", []string{"X-Forwarded-Proto: https", "X-Forwarded-Proto: http"}, ""},
		"not trusted, https":      {"203.0.113.9:1", []string{"X-Forwarded-Proto: https"}, ""},
		"this computer, no proxy": {"127.0.0.1:1", nil, ""},
	} {
		for _, path := range []string{"/", "/api/v1/x"} {
			if got := reqFrom(s, "GET", path, c.peer, "", c.headers...).Header().Get("Strict-Transport-Security"); got != c.want {
				t.Errorf("%s, %s: %q, want %q", name, path, got, c.want)
			}
		}
	}
}

func TestNoStoreOnAPI(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"room":             doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleView])),
		"refused":          doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, ""),
		"no such address":  doReq(t, s, "GET", "/api/v1/x", nil, ""),
		"wrong method":     doReq(t, s, "PUT", "/api/v1/rooms", nil, ""),
		"mcp":              app.send(boardCall),
		"mcp, notice":      app.send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`),
		"mcp, no token":    doReq(t, s, "POST", mcpPath, nil, ""),
		"registration":     register(s, registerBody(t, "A", claudeReturn)),
		"info":             doReq(t, s, "GET", infoPath, nil, ""),
		"no oauth address": doReq(t, s, "GET", "/oauth/x", nil, ""),
		"no metadata":      doReq(t, s, "GET", "/.well-known/x", nil, ""),
	} {
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: %d Cache-Control %q", name, rec.Code, got)
		}
	}
}

// bodyRoute is a route that reads a body: its limit, and a credential that lets a request get that far.
type bodyRoute struct {
	limit int
	auth  string
}

// bodyRoutes has the limits of PROTOCOL.md §6. record opens a record of each kind, unused none.
func bodyRoutes(secrets map[store.Role][]byte, record, unused string) map[string]bodyRoute {
	edit, owner := bearer(secrets[store.RoleEdit]), bearer(secrets[store.RoleOwner])
	const kib = 1 << 10
	return map[string]bodyRoute{
		"POST /api/v1/rooms":                        {128 * kib, ""},
		"PATCH /api/v1/rooms/{id}":                  {128 * kib, owner},
		"POST /api/v1/rooms/{id}/events":            {128 * kib, edit},
		"POST /api/v1/rooms/{id}/events/batch":      {4096 * kib, edit},
		"PUT /api/v1/rooms/{id}/snapshot":           {8192 * kib, edit},
		"POST /api/v1/rooms/{id}/links/{role}":      {128 * kib, owner},
		"POST /api/v1/rooms/{id}/presence":          {2 * kib, edit},
		"POST /api/v1/rooms/{id}/tokens":            {8 * kib, edit},
		"PATCH /api/v1/rooms/{id}/tokens/{tokenId}": {8 * kib, owner},
		"POST /api/v1/ai-connection":                {64 * kib, unused},
		"PUT /api/v1/ai-connection":                 {64 * kib, record},
		"POST /api/v1/ai-connection/token":          {64 * kib, record},
		"POST /api/v1/ai-connection/secret":         {64 * kib, record},
		"POST /api/v1/my-boards":                    {256 * kib, unused},
		"PUT /api/v1/my-boards":                     {256 * kib, record},
		"POST /api/v1/my-boards/code":               {256 * kib, record},
	}
}

// newBodyServer is a server with a room and a record of each kind under one secret, and its routes with a
// body. Every such route must be in the table.
func newBodyServer(t *testing.T) (s *Server, roomID string, routes map[string]bodyRoute) {
	t.Helper()
	s, _ = newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	wantVersion(t, "connection", sendJSON(t, s, "POST", aiPath, auth, newAIConnection(t, roomID, secrets[store.RoleOwner])), 201, 1)
	wantVersion(t, "list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)
	unused, _ := newAuth(t)
	routes = bodyRoutes(secrets, auth, unused)
	for path, methods := range s.api.methods {
		for _, m := range methods {
			_, known := routes[m+" "+path]
			if m != "GET" && m != "HEAD" && m != "DELETE" && !known {
				t.Errorf("%s %s is not in the table", m, path)
			}
		}
	}
	return s, roomID, routes
}

// send sends body to a route of the table.
func (b bodyRoute) send(s *Server, route, roomID, body string, headers ...string) *httptest.ResponseRecorder {
	method, path, _ := strings.Cut(route, " ")
	if b.auth != "" {
		headers = append(headers, "Authorization: Bearer "+b.auth)
	}
	return reqFrom(s, method, placeholders(path, roomID), appAddress, body, headers...)
}

// TestBodyLimits sends every route a body of its limit (PROTOCOL.md §6, §12) and one byte more, in the
// JSON value and after it. /oauth/register, /oauth/token and /mcp have tests of their own
// (TestRegisterValidation, TestTokenRequestForm, TestMCPBodies).
func TestBodyLimits(t *testing.T) {
	s, roomID, routes := newBodyServer(t)
	for route, r := range routes {
		for name, pad := range map[string]func(n int) string{
			"spaces after it": func(n int) string { return "{}" + strings.Repeat(" ", n-2) },
			"in the value":    func(n int) string { return `{"x":"` + strings.Repeat("x", n-8) + `"}` },
		} {
			if rec := r.send(s, route, roomID, pad(r.limit)); rec.Code == 413 || rec.Code >= 500 {
				t.Errorf("%s, a body of the limit, %s: %d %s", route, name, rec.Code, rec.Body)
			}
			wantError(t, route+", one byte more, "+name, r.send(s, route, roomID, pad(r.limit+1)), 413, "payload_too_large")
		}
	}
	page := func(n int) *httptest.ResponseRecorder {
		return reqFrom(s, "POST", consentPath, consentPeer, "{}"+strings.Repeat(" ", n-2))
	}
	if rec := page(16 << 10); rec.Code != 400 {
		t.Errorf("consent, a body of the limit: %d", rec.Code)
	}
	wantError(t, "consent, one byte more", page(16<<10+1), 413, "payload_too_large")
}

// TestStrictJSON: an unknown field and a second value are refused on every route of the API. Registration
// ignores unknown fields (RFC 7591).
func TestStrictJSON(t *testing.T) {
	s, roomID, routes := newBodyServer(t)
	for route, r := range routes {
		if msg := wantError(t, route, r.send(s, route, roomID, `{"unknownField":1}`), 400, "bad_request"); msg != "unknown field unknownField" {
			t.Errorf("%s: %q", route, msg)
		}
		for _, more := range []string{"{}", "[", "]", "1", "x", `"a"`, " \n null"} {
			if msg := wantError(t, route, r.send(s, route, roomID, "{}"+more), 400, "bad_request"); msg != "unexpected data after JSON body" {
				t.Errorf("%s, {}%s: %q", route, more, msg)
			}
		}
	}
	if rec := register(s, `{"redirect_uris":["`+claudeReturn+`"],"software_id":"x","x":{"y":[1]}}`); rec.Code != 201 {
		t.Errorf("registration with unknown fields: %d %s", rec.Code, rec.Body)
	}
}

// TestDataAfterBodyMemory: a list after the JSON value is not built. This one needed 400 MB.
func TestDataAfterBodyMemory(t *testing.T) {
	s, roomID, routes := newBodyServer(t)
	const route = "PUT /api/v1/rooms/{id}/snapshot"
	body := `{"upToSeq":1}[` + strings.Repeat("[],", snapshotBodyLimit/3-10) + "0]"
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	rec := routes[route].send(s, route, roomID, body)
	runtime.ReadMemStats(&after)
	wantError(t, "a list after the body", rec, 400, "bad_request")
	if used := after.TotalAlloc - before.TotalAlloc; used > 4<<20 {
		t.Errorf("%d bytes for a body that is refused", used)
	}
}

func TestCompressedBodyRefused(t *testing.T) {
	s, roomID, routes := newBodyServer(t)
	for route, r := range routes {
		for _, encoding := range []string{"gzip", "br", "identity, GZIP", "x"} {
			if msg := wantError(t, route+" "+encoding, r.send(s, route, roomID, "{}", "Content-Encoding: "+encoding), 400, "bad_request"); msg != compressedBody {
				t.Errorf("%s, %s: %q", route, encoding, msg)
			}
		}
		if _, _, msg := errorBody(t, r.send(s, route, roomID, "{}", "Content-Encoding: Identity")); msg == compressedBody {
			t.Errorf("%s: identity is refused", route)
		}
	}
	const gzip = "Content-Encoding: gzip"
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	if msg := wantError(t, "mcp", app.send(listCall, gzip), 400, "bad_request"); msg != compressedBody {
		t.Errorf("mcp: %q", msg)
	}
	if msg := wantError(t, "consent", reqFrom(s, "POST", consentPath, consentPeer, "{}", gzip), 400, "bad_request"); msg != compressedBody {
		t.Errorf("consent: %q", msg)
	}
	if text := wantOAuthError(t, reqFrom(s, "POST", registerPath, appAddress, "{}", gzip), 400, "invalid_client_metadata"); text != compressedBody {
		t.Errorf("registration: %q", text)
	}
	if text := wantOAuthError(t, postForm(s, url.Values{}, gzip), 400, "invalid_request"); text != compressedBody {
		t.Errorf("token: %q", text)
	}
}

// TestSlowHeaderCut sends the headers of a request bit by bit: the connection ends when their time is over,
// although something arrives all the time.
func TestSlowHeaderCut(t *testing.T) {
	s := testServer(t, t.TempDir())
	srv := s.httpServer()
	if srv.ReadHeaderTimeout != 5*time.Second || srv.ReadTimeout != 30*time.Second || srv.IdleTimeout != 120*time.Second || srv.MaxHeaderBytes != 16<<10 {
		t.Errorf("header time %s, read time %s, idle time %s, %d bytes of headers", srv.ReadHeaderTimeout, srv.ReadTimeout, srv.IdleTimeout, srv.MaxHeaderBytes)
	}
	srv.ReadHeaderTimeout = 200 * time.Millisecond
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	c := rawRequest(t, ln.Addr().String(), "GET /healthz HTTP/1.1\r\nHost: x\r\nX-Slow: ")
	ended := make(chan error, 1)
	go func() {
		_, err := bufio.NewReader(c).ReadByte()
		ended <- err
	}()
	start, drip := time.Now(), time.NewTicker(20*time.Millisecond)
	defer drip.Stop()
	for {
		select {
		case err := <-ended:
			if err == nil {
				t.Error("the server answered")
			}
			if took := time.Since(start); took < 100*time.Millisecond {
				t.Errorf("cut after %s", took)
			}
			return
		case <-drip.C:
			_, _ = c.Write([]byte("a"))
			if time.Since(start) > 5*time.Second {
				t.Fatal("the connection is still open")
			}
		}
	}
}

// TestStreamRefusedLog: the operator reads once an hour why pages get no live stream, without an address, a
// room or a token in the line.
func TestStreamRefusedLog(t *testing.T) {
	var log bytes.Buffer
	s, clock := newLimitServer(t, []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}, &log)
	roomID, secrets := newTestRoom(t, s)
	ask := func(peer string) {
		t.Helper()
		rec := reqFrom(s, "GET", "/api/v1/rooms/"+roomID+"/stream", peer, "", "Authorization: Bearer "+bearer(secrets[store.RoleView]), "X-Forwarded-For: 203.0.113.7")
		if rec.Code != 429 || rec.Header().Get("Retry-After") != "10" {
			t.Fatalf("%d, Retry-After %q", rec.Code, rec.Header().Get("Retry-After"))
		}
	}
	const hint = "every proxy between them and this server has to be in KANISHED_TRUSTED_PROXIES and to send X-Forwarded-For"
	for _, c := range []struct {
		name   string
		limits *streamLimits
		peer   string
		want   string
		hint   bool // also behind a known proxy: another one can stand in front of it
	}{
		{"address behind an unknown proxy", newStreamLimits(9, 0, 9), "172.18.0.1:1", "one client address has as many open as it may", true},
		{"address behind a known proxy", newStreamLimits(9, 0, 9), "10.0.0.2:1", "one client address has as many open as it may", true},
		{"credential", newStreamLimits(9, 9, 0), "10.0.0.2:1", "one link or token of a room has as many open as it may", false},
		{"server", newStreamLimits(1, 1, 1), "10.0.0.2:1", "the server has as many open as it allows", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			s.streamLimits = c.limits
			c.limits.open("another address", "another link") // takes the only place of "server"
			log.Reset()
			ask(c.peer)
			ask(c.peer)
			clock.add(warnEvery)
			ask(c.peer)
			var lines []string
			for line := range strings.Lines(log.String()) {
				if strings.Contains(line, "live stream refused") {
					lines = append(lines, line)
				}
			}
			if len(lines) != 2 || !strings.Contains(lines[0], c.want) || strings.Contains(lines[0], hint) != c.hint {
				t.Fatalf("%d lines: %s", len(lines), lines)
			}
			for _, private := range []string{roomID, "203.0.113.7", "172.18.0.1", "10.0.0.2"} {
				if strings.Contains(lines[0], private) {
					t.Errorf("the line has %s: %s", private, lines[0])
				}
			}
		})
	}
}

// TestStreamRefusedLogEach: one full limit does not hide another one that is full in the same hour.
func TestStreamRefusedLogEach(t *testing.T) {
	var log bytes.Buffer
	s, _ := newLimitServer(t, nil, &log)
	for range 2 {
		for _, full := range []fullLimit{fullServer, fullAddress, fullCredential} {
			s.warnStreamRefused(full)
		}
	}
	for _, reason := range []string{"the server has", "one client address has", "one link or token of a room has"} {
		if n := strings.Count(log.String(), "live stream refused: "+reason); n != 1 {
			t.Errorf("%d lines for %q, want 1: %s", n, reason, log.String())
		}
	}
}

// malformedIDs are no ids of n characters, as a path has them.
func malformedIDs(n int) []string {
	return []string{
		"..%2F..%2Fetc", "..%2F..%2F..%2Fetc%2Fpasswd", "%2e%2e", "%00", strings.Repeat("%00", n),
		strings.Repeat("A", n-1), strings.Repeat("A", n+1), strings.Repeat("A", n-1) + "%00", strings.Repeat("A", n-1) + "=",
		strings.Repeat("A", n-1) + "+", strings.Repeat("A", n-1) + "%2F", strings.Repeat("A", n-1) + "%20", strings.Repeat("A", n-1) + "%0A",
		strings.Repeat("A", n-1) + url.PathEscape("А"), // Cyrillic
		url.PathEscape(strings.Repeat("Ａ", n)),         // full width
	}
}

// TestRoomIDValidation: a malformed room id is a room that does not exist, on every route, and no file is
// looked for.
func TestRoomIDValidation(t *testing.T) {
	s := testServer(t, t.TempDir())
	upper := strings.Repeat("ABCDEFGHIJK", 2)[:21] + "Q"
	if !crypto.ValidRoomID(upper) {
		t.Errorf("%s is an id", upper)
	}
	auth := bearer(make([]byte, 32))
	for path, methods := range s.api.methods {
		if !strings.Contains(path, "{id}") {
			continue
		}
		for _, method := range slices.DeleteFunc(slices.Clone(methods), func(m string) bool { return m == "HEAD" }) {
			for _, id := range append(malformedIDs(22), upper, strings.Repeat("A", 21)+"B") { // B leaves bits over
				wantError(t, method+" "+placeholders(path, id), doReq(t, s, method, placeholders(path, id), nil, auth), 404, "room_not_found")
			}
			// Without a credential nothing but the check of the id can say this.
			wantError(t, method+" "+path, doReq(t, s, method, placeholders(path, "%00"), nil, ""), 404, "room_not_found")
			wantError(t, method+" "+path, doReq(t, s, method, placeholders(path, upper), nil, ""), 401, "unauthorized")
			for _, id := range []string{"../x", "..", "."} {
				wantError(t, method+" "+placeholders(path, id), doReq(t, s, method, placeholders(path, id), nil, auth), 404, "not_found")
			}
		}
	}
}

func TestTokenIDValidation(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	owner := bearer(secrets[store.RoleOwner])
	for _, id := range append(malformedIDs(11), "ABCDEFGHIJK") {
		path := "/api/v1/rooms/" + roomID + "/tokens/" + id
		wantError(t, "DELETE "+path, doReq(t, s, "DELETE", path, nil, owner), 404, "not_found")
		wantError(t, "PATCH "+path, doReq(t, s, "PATCH", path, []byte(`{"rights":"read"}`), owner), 404, "not_found")
	}

	// A malformed id is not looked up. The list of the tokens cannot be read here, which only a well-formed id
	// comes to notice, and PATCH reads its body only for such an id.
	mustToken(t, s, roomID, secrets[store.RoleOwner], "local", "read")
	db, err := sql.Open("sqlite", filepath.Join(s.cfg.DataDir, "rooms", roomID+".db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec("UPDATE credentials SET name_blob = NULL"); err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/rooms/" + roomID + "/tokens/"
	wantError(t, "DELETE of an id", doReq(t, s, "DELETE", base+"AAAAAAAAAAA", nil, owner), 500, "internal")
	wantError(t, "DELETE of no id", doReq(t, s, "DELETE", base+"AAAAAAAAAA", nil, owner), 404, "not_found")
	wantError(t, "PATCH of an id", doReq(t, s, "PATCH", base+"AAAAAAAAAAA", []byte("{}"), owner), 400, "bad_request")
	wantError(t, "PATCH of no id", doReq(t, s, "PATCH", base+"AAAAAAAAAA", []byte("{}"), owner), 404, "not_found")
}

// TestStaticPathTraversal: a path that leaves the web app gets 404, as it is written and as a proxy may pass
// it on, and never a redirect or a page.
func TestStaticPathTraversal(t *testing.T) {
	addr := runServer(t, testServer(t, t.TempDir()))
	for _, path := range []string{
		"/../go.mod", "/%2e%2e/", "/%2e%2e/go.mod", "/%2e%2e/go", "/..%2fgo.mod", "/web/dist/../embed.go", "/web/dist/%2e%2e/embed.go",
		"/./app.js", "/a/..", "/..", "/../../../../etc/passwd", "/..%2f..%2f..%2fetc%2fpasswd", "/..%5cgo.mod", "/app.js%00.css",
		"/dist/app.js", "/.gitkeep", "/api/v1/rooms/../../go.mod", "/api/v1/rooms/../../../app.js", "/oauth/../app.js",
	} {
		res := answerOf(t, rawRequest(t, addr, "GET "+path+" HTTP/1.1\r\nHost: x\r\n\r\n"))
		if status, code, _ := readErr(t, res); status != 404 || code != "not_found" {
			t.Errorf("%s: %d %s, want 404 not_found", path, status, code)
		}
	}
	res := answerOf(t, rawRequest(t, addr, "GET /api/v1/rooms/..%2F..%2Fgo.mod HTTP/1.1\r\nHost: x\r\n\r\n"))
	if status, code, _ := readErr(t, res); status != 404 || code != "room_not_found" {
		t.Errorf("a path as a room id: %d %s", status, code)
	}
}

// TestErrorBodiesGeneric makes the store fail with an error that names everything: the client reads only
// that the server failed.
func TestErrorBodiesGeneric(t *testing.T) {
	s := testServer(t, t.TempDir())
	roomID, secrets := newTestRoom(t, s)
	edit, owner := bearer(secrets[store.RoleEdit]), bearer(secrets[store.RoleOwner])
	base := "/api/v1/rooms/" + roomID
	event := `{"id":"` + newEventID(t) + `","blob":"` + sealTestBlob(t, roomID) + `"}`

	s.writer = &errWriter{s.st, fmt.Errorf("open %s: SQL logic error: no such table: events; kan_local_x %s", s.cfg.DataDir, edit)}
	for _, c := range []struct{ method, path, auth, body string }{
		{"POST", "/api/v1/rooms", "", string(createBody(t, nil))},
		{"PATCH", base, owner, `{"inactivityDays":7}`},
		{"POST", base + "/events", edit, event},
		{"POST", base + "/events/batch", edit, `{"events":[` + event + `]}`},
		{"PUT", base + "/snapshot", edit, `{"upToSeq":1,"blob":"` + sealTestBlob(t, roomID) + `","formatVersion":1}`},
	} {
		if rec := doReq(t, s, c.method, c.path, []byte(c.body), c.auth); rec.Code != 500 || rec.Body.String() != internalBody {
			t.Errorf("%s %s: %d %s", c.method, c.path, rec.Code, rec.Body)
		}
	}

	// A real error of SQLite, which names the table.
	db, err := sql.Open("sqlite", filepath.Join(s.cfg.DataDir, "rooms", roomID+".db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	for _, table := range []string{"events", "snapshots"} {
		if _, err := db.Exec("DROP TABLE " + table); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{base + "/events", base + "/snapshot"} {
		if rec := doReq(t, s, "GET", path, nil, edit); rec.Code != 500 || rec.Body.String() != internalBody {
			t.Errorf("GET %s of a damaged room: %d %s", path, rec.Code, rec.Body)
		}
	}
}

// TestLogsCarryNoSecrets sends everything private at every place of a request where it can stand. The log of
// this server is not redacted, so a slip shows.
func TestLogsCarryNoSecrets(t *testing.T) {
	var log syncBuffer
	s, _ := newRecordServer(t, &log, nil)
	roomID, secrets := newTestRoom(t, s)
	key, _ := newAuth(t)
	edit := bearer(secrets[store.RoleEdit])
	const webToken, password, title, query = "kan_web_Zebra0123456789", "Wombat-password", "Echidna plan", "Platypus"
	fragment := "k=" + key + "&t=" + edit

	paths := []string{"/r/" + roomID + "%23" + fragment, "/r/" + roomID + "?q=" + query + "&" + fragment, "/api/v1/rooms/" + roomID + "?q=" + query,
		"/api/v1/rooms/" + webToken, "/" + webToken, mcpPath + "?token=" + webToken, "/oauth/x?code=" + query, "/api/v1/" + webToken + "/../x"}
	auths := []string{"Bearer " + edit, "Bearer " + webToken, webToken, "Basic " + webToken}
	bodies := []string{"", `{"title":"` + title + `"}`, `{"` + title + `":1}`, `{"createPassword":"` + password + `"}`, title, `{}{"title":"` + title + `"}`}
	for _, path := range paths {
		for _, auth := range auths {
			for _, method := range []string{"GET", "POST", "OPTIONS"} {
				for _, body := range bodies {
					reqFrom(s, method, path, appAddress, body, "Authorization: "+auth, "Content-Encoding: identity", "Referer: https://board.example/r/"+roomID+"#"+fragment)
				}
			}
		}
	}
	s.cfg.CreatePassword = "Quokka-password"
	for _, given := range []string{password, s.cfg.CreatePassword} {
		reqFrom(s, "POST", "/api/v1/rooms", appAddress, `{"secretHashes":{},"createPassword":"`+given+`"}`)
	}
	s.writer = &errWriter{s.st, errors.New("the disk is broken")}
	doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", []byte(`{"id":"`+newEventID(t)+`","blob":"`+sealTestBlob(t, roomID)+`"}`), edit)

	out := log.String()
	if lines := strings.Count(out, "\n"); lines < len(paths)*len(auths)*3*len(bodies) || !strings.Contains(out, "the disk is broken") {
		t.Fatalf("%d lines in the log", lines)
	}
	for _, private := range []string{key, edit, crypto.HashSecret(secrets[store.RoleEdit]), "Zebra", password, "Quokka", "Echidna", query, "Bearer", "board.example"} {
		if strings.Contains(out, private) {
			t.Errorf("the log has %q", private)
		}
	}
}

// TestOAuthRegisterCaps checks the values of PROTOCOL.md §12. The server keeps no clients, so there is no
// number of them to use up (TestRegisterStoresNothing).
func TestOAuthRegisterCaps(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	long := func(n int) string { return "https://a.example/" + strings.Repeat("x", n-len("https://a.example/")) }
	for name, c := range map[string]struct {
		addresses []string
		ok        bool
	}{
		"5 addresses":            {slices.Repeat([]string{claudeReturn}, 5), true},
		"6 addresses":            {slices.Repeat([]string{claudeReturn}, 6), false},
		"2000 characters":        {[]string{long(1500), long(500)}, true},
		"2001 characters":        {[]string{long(1500), long(501)}, false},
		"this computer":          {[]string{"http://localhost/", "http://127.0.0.1:1/", "http://[::1]:65535/"}, true},
		"http elsewhere":         {[]string{"http://a.example/"}, false},
		"127.0.0.2":              {[]string{"http://127.0.0.2/"}, false},
		"scheme with a point":    {[]string{"com.example.app:/cb"}, true},
		"scheme without a point": {[]string{"myapp:/cb"}, false},
	} {
		rec := register(s, registerBody(t, "A", c.addresses...))
		if c.ok && rec.Code != 201 {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
		if !c.ok {
			wantOAuthError(t, rec, 400, "invalid_redirect_uri")
		}
	}
	if registerBodyLimit != 16<<10 || consentBodyLimit != 16<<10 || tokenFormLimit != 16<<10 {
		t.Error("the body limits of /oauth/ are not 16 KiB")
	}
}

// TestMethodNotAllowed asks every route with every method that it does not take. No answer opens the server
// to other websites (CORS).
func TestMethodNotAllowed(t *testing.T) {
	s := testServer(t, t.TempDir())
	refused := func(method, path, allow string) {
		t.Helper()
		rec := doReq(t, s, method, path, nil, "")
		if rec.Header().Get("Allow") != allow {
			t.Errorf("%s %s: Allow %q, want %q", method, path, rec.Header().Get("Allow"), allow)
		}
		wantError(t, method+" "+path, rec, 405, "method_not_allowed")
		for name := range rec.Header() {
			if strings.HasPrefix(name, "Access-Control-") {
				t.Errorf("%s %s: %s", method, path, name)
			}
		}
	}
	all := []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PROPFIND"}
	if len(s.api.methods) < 15 {
		t.Fatalf("only %d paths", len(s.api.methods))
	}
	for path, methods := range s.api.methods {
		for _, method := range all {
			if !slices.Contains(methods, method) && (method != "HEAD" || path != streamPath) { // TestStreamHead
				refused(method, placeholders(path, "AAAAAAAAAAAAAAAAAAAAAA"), strings.Join(methods, ", "))
			}
		}
	}
	room := "/api/v1/rooms/AAAAAAAAAAAAAAAAAAAAAA"
	for _, c := range [][3]string{
		{"OPTIONS", "/api/v1/rooms", "POST"},
		{"GET", "/api/v1/rooms", "POST"},
		{"OPTIONS", room, "DELETE, GET, HEAD, PATCH"},
		{"PUT", room + "/events", "GET, HEAD, POST"},
		{"POST", room + "/stream", "GET"},
		{"POST", "/healthz", "GET, HEAD"},
		{"OPTIONS", "/", "GET, HEAD"},
		{"DELETE", "/app.js", "GET, HEAD"},
	} {
		refused(c[0], c[1], c[2])
	}
	for _, path := range []string{"/api/v1/x", room + "/x", "/x.js", "/x"} {
		wantError(t, "OPTIONS "+path, doReq(t, s, "OPTIONS", path, nil, ""), 404, "not_found")
	}
}
