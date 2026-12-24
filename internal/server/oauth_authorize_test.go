package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
)

const (
	// The pair of RFC 7636 appendix B.
	testVerifier  = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	testChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	testOrigin    = "http://example.com" // the host of httptest.NewRequest
	consentPeer   = "198.51.100.20:4000" // the browser of a person
)

// authQuery is the query of a good authorization request; changes are name, value, … and an empty value
// removes the parameter.
func authQuery(clientID, address string, changes ...string) url.Values {
	q := url.Values{"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {address}, "state": {"a b&c=d"},
		"code_challenge": {testChallenge}, "code_challenge_method": {"S256"}, "resource": {testOrigin + "/mcp"}}
	for i := 0; i < len(changes); i += 2 {
		if q.Set(changes[i], changes[i+1]); changes[i+1] == "" {
			q.Del(changes[i])
		}
	}
	return q
}

// clientIDOf registers an app with these return addresses.
func clientIDOf(t *testing.T, s *Server, addresses ...string) string {
	t.Helper()
	return registeredID(t, register(s, registerBody(t, "Claude", addresses...)))
}

// consent sends the decision of a person, as the page does.
func consent(t *testing.T, s *Server, query, decision, token string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]string{"query": query, "decision": decision, "token": token})
	if err != nil {
		t.Fatal(err)
	}
	return reqFrom(s, "POST", consentPath, consentPeer, string(body), append([]string{"Sec-Fetch-Site: same-origin"}, headers...)...)
}

// answered reads a JSON object of texts from a good answer.
func answered(t *testing.T, rec *httptest.ResponseRecorder) map[string]string {
	t.Helper()
	var m map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil || rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	return m
}

func TestAuthorizeInfo(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	id := clientIDOf(t, s, claudeReturn)
	two := clientIDOf(t, s, claudeReturn, "https://a.example/cb?x=1")
	info := func(q string) *httptest.ResponseRecorder { return reqFrom(s, "GET", infoPath+"?"+q, consentPeer, "") }

	for name, q := range map[string]url.Values{
		"complete":            authQuery(id, claudeReturn),
		"no address, one app": authQuery(id, claudeReturn, "redirect_uri", ""),
		"no resource":         authQuery(id, claudeReturn, "resource", ""),
		"resource with slash": authQuery(id, claudeReturn, "resource", testOrigin+"/mcp/"),
		"no state":            authQuery(id, claudeReturn, "state", ""),
		"longest state":       authQuery(id, claudeReturn, "state", strings.Repeat("s", 2000)),
		"unknown parameter":   authQuery(id, claudeReturn, "scope", "x"),
	} {
		if got := answered(t, info(q.Encode())); len(got) != 2 || got["clientName"] != "Claude" || got["redirectUri"] != claudeReturn {
			t.Errorf("%s: %v", name, got)
		}
	}
	if got := answered(t, info(authQuery(two, "https://a.example/cb?x=1").Encode())); got["redirectUri"] != "https://a.example/cb?x=1" {
		t.Errorf("the second address: %v", got)
	}

	// Nobody is sent to an address that is not known to be one of the app.
	twice := authQuery(id, claudeReturn)
	twice.Add("redirect_uri", "https://evil.example/cb")
	otherApp := authQuery(id, claudeReturn)
	otherApp.Add("client_id", two)
	for name, c := range map[string]struct{ query, message string }{
		"nothing":                    {"", badLinkApp},
		"unknown app":                {authQuery("kc1_x", claudeReturn).Encode(), badLinkApp},
		"changed app":                {authQuery(id[:len(id)-2], claudeReturn).Encode(), badLinkApp},
		"address of another app":     {authQuery(id, "https://a.example/cb?x=1").Encode(), badLinkAddress},
		"address that begins so":     {authQuery(id, claudeReturn+"x").Encode(), badLinkAddress},
		"address in capitals":        {authQuery(id, "https://CLAUDE.ai/api/mcp/auth_callback").Encode(), badLinkAddress},
		"no address, two registered": {authQuery(two, "").Encode(), badLinkAddress},
		"address twice":              {twice.Encode(), badLinkQuery},
		"app twice":                  {otherApp.Encode(), badLinkQuery},
		"broken escape":              {authQuery(id, claudeReturn).Encode() + "&x=%zz", badLinkQuery},
	} {
		rec := info(c.query)
		if msg := wantError(t, name, rec, 400, "bad_request"); msg != c.message {
			t.Errorf("%s: %q", name, msg)
		}
		if strings.Contains(rec.Body.String(), "redirect") {
			t.Errorf("%s: the answer leads somewhere: %s", name, rec.Body)
		}
	}
}

// TestAuthorizeErrors: what is wrong with a request of a known app is told to the app.
func TestAuthorizeErrors(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const address = "https://a.example/cb?b=2&a=1&flag"
	id := clientIDOf(t, s, address)
	twice := func(name string) url.Values {
		q := authQuery(id, address)
		q.Add(name, "two")
		return q
	}
	for name, c := range map[string]struct {
		q    url.Values
		code string
	}{
		"no response type":     {authQuery(id, address, "response_type", ""), "unsupported_response_type"},
		"token":                {authQuery(id, address, "response_type", "token"), "unsupported_response_type"},
		"no challenge":         {authQuery(id, address, "code_challenge", ""), "invalid_request"},
		"short challenge":      {authQuery(id, address, "code_challenge", testChallenge[:42]), "invalid_request"},
		"padded challenge":     {authQuery(id, address, "code_challenge", testChallenge+"="), "invalid_request"},
		"line after challenge": {authQuery(id, address, "code_challenge", testChallenge+"\n"), "invalid_request"},
		"no method":            {authQuery(id, address, "code_challenge_method", ""), "invalid_request"},
		"plain":                {authQuery(id, address, "code_challenge_method", "plain"), "invalid_request"},
		"another server":       {authQuery(id, address, "resource", "https://other.example/mcp"), "invalid_target"},
		"this server's root":   {authQuery(id, address, "resource", testOrigin), "invalid_target"},
		"two slashes":          {authQuery(id, address, "resource", testOrigin+"/mcp//"), "invalid_target"},
		"state too long":       {authQuery(id, address, "state", strings.Repeat("s", 2001)), "invalid_request"},
		"response type twice":  {twice("response_type"), "invalid_request"},
		"challenge twice":      {twice("code_challenge"), "invalid_request"},
		"method twice":         {twice("code_challenge_method"), "invalid_request"},
		"state twice":          {twice("state"), "invalid_request"},
		"two servers":          {twice("resource"), "invalid_target"},
	} {
		for from, rec := range map[string]*httptest.ResponseRecorder{
			"info":    reqFrom(s, "GET", infoPath+"?"+c.q.Encode(), consentPeer, ""),
			"consent": consent(t, s, c.q.Encode(), "allow", "never looked at"),
		} {
			got := answered(t, rec)
			if len(got) != 2 || got["redirectUri"] != address {
				t.Errorf("%s, %s: %v", name, from, got)
			}
			rest, found := strings.CutPrefix(got["redirectTo"], address+"&error="+c.code+"&error_description=")
			q, err := url.ParseQuery(rest)
			if !found || err != nil || q.Get("state") != c.q.Get("state") || q.Get("iss") != testOrigin {
				t.Errorf("%s, %s: redirectTo %s", name, from, got["redirectTo"])
			}
		}
	}
}

func TestSameLoopback(t *testing.T) {
	for _, c := range []struct {
		registered, requested string
		same                  bool
	}{
		{"http://localhost:5/callback", "http://localhost:9/callback", true},
		{"http://localhost/callback", "http://localhost:9/callback", true},
		{"http://localhost:5/callback", "http://localhost/callback", true},
		{"http://127.0.0.1:5/callback", "http://127.0.0.1:65535/callback", true},
		{"http://[::1]:5/callback", "http://[::1]:9/callback", true},
		{"http://[::1]/callback", "http://[::1]:9/callback", true},
		{"http://localhost:5/cb?b=2&a=1&flag", "http://localhost:9/cb?b=2&a=1&flag", true},
		{"http://localhost:5/callback", "http://localhost:9/callback?code=x", false},
		{"http://localhost:5/callback", "http://localhost:9/callback?x=1", false},
		{"http://localhost:5/callback", "http://localhost:9/other", false},
		{"http://localhost:5/callback", "http://localhost:9/%63allback", false},
		{"http://localhost:5/callback", "http://127.0.0.1:9/callback", false},
		{"http://localhost:5/callback", "http://LOCALHOST:9/callback", false},
		{"http://localhost:5/callback", "HTTP://localhost:9/callback", false},
		{"http://localhost:5/callback", "http://user@localhost:9/callback", false},
		{"http://localhost:5/callback", "http://localhost:9@evil.example/callback", false},
		{"http://localhost:5/callback", "http://localhost.evil.example:9/callback", false},
		{"http://localhost:5/callback", "http://localhost:0/callback", false},
		{"http://localhost:5/callback", "http://localhost:99999/callback", false},
		{"http://localhost:5/callback", "http://localhost:/callback", false},
		{"http://localhost:5/callback", "http://localhost:9/callback#x", false},
		{"http://localhost:5/callback", "https://localhost:9/callback", false},
		{"https://localhost:5/callback", "https://localhost:9/callback", false},
		{"https://a.example:5/cb", "https://a.example:9/cb", false},
		{"com.example.app:/cb", "http://localhost:9/cb", false},
	} {
		if got := sameLoopback(c.registered, c.requested); got != c.same {
			t.Errorf("%s and %s: %v", c.registered, c.requested, got)
		}
	}
	// It counts for the request too.
	client := oauthClient{RedirectURIs: []string{claudeReturn, "http://localhost:5/callback"}}
	if got, ok := client.returnAddress("http://localhost:9/callback"); !ok || got != "http://localhost:9/callback" {
		t.Errorf("returnAddress: %q, %v", got, ok)
	}
}

// TestAnswerKeepsTheAddress: the parameters come after what the app registered, which stays byte for byte.
func TestAnswerKeepsTheAddress(t *testing.T) {
	for address, want := range map[string]string{
		"https://a.example/cb":               "https://a.example/cb?code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
		"https://a.example":                  "https://a.example?code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
		"https://a.example/cb?":              "https://a.example/cb?code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
		"https://a.example/%63b?b=2&a=1&f":   "https://a.example/%63b?b=2&a=1&f&code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
		"com.example.app:cb":                 "com.example.app:cb?code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
		"http://[::1]:5/cb?next=%2Fx%3Fy%3D": "http://[::1]:5/cb?next=%2Fx%3Fy%3D&code=c%2B1&state=a+b%26c%3D%C3%BC&iss=https%3A%2F%2Fb.example",
	} {
		req := authRequest{returnAddress: address, state: "a b&c=ü", issuer: "https://b.example"}
		if got := req.answer("code", "c+1"); got != want {
			t.Errorf("%s:\n got %s\nwant %s", address, got, want)
		}
	}
	if got := (authRequest{returnAddress: "https://a.example/", issuer: "x"}).answer("error", "e"); got != "https://a.example/?error=e&iss=x" {
		t.Errorf("without a state: %s", got)
	}
}

// TestParameterWithoutAValue: it counts as not sent (RFC 6749 §3.1).
func TestParameterWithoutAValue(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	id := clientIDOf(t, s, claudeReturn)
	query := authQuery(id, "", "state", "", "resource", "").Encode() + "&state=&resource="
	if got := answered(t, reqFrom(s, "GET", infoPath+"?"+query, consentPeer, "")); got["clientName"] != "Claude" || got["redirectUri"] != claudeReturn {
		t.Errorf("info: %v", got)
	}
	if !strings.Contains(query, "redirect_uri=&") {
		t.Fatalf("the query names an address: %s", query)
	}
	want := claudeReturn + "?error=access_denied&iss=http%3A%2F%2Fexample.com"
	if got := answered(t, consent(t, s, query, "deny", "")); got["redirectTo"] != want {
		t.Errorf("%v, want %s", got, want)
	}
}

func TestConsentDeny(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{}) // it needs no instance.db
	id := clientIDOf(t, s, claudeReturn)
	got := answered(t, consent(t, s, authQuery(id, claudeReturn).Encode(), "deny", ""))
	want := claudeReturn + "?error=access_denied&state=a+b%26c%3Dd&iss=http%3A%2F%2Fexample.com"
	if len(got) != 1 || got["redirectTo"] != want {
		t.Errorf("%v, want %s", got, want)
	}
	if got := answered(t, consent(t, s, authQuery(id, claudeReturn).Encode(), "deny", "some text")); got["redirectTo"] != want {
		t.Errorf("the token of a deny is looked at: %v", got)
	}
	wantError(t, "allow", consent(t, s, authQuery(id, claudeReturn).Encode(), "allow", "kan_ai_"+testVerifier), 503, "storage_unavailable")
}

// codeOf returns the code of a good consent.
func codeOf(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	u, err := url.Parse(answered(t, rec)["redirectTo"])
	if err != nil {
		t.Fatal(err)
	}
	if b, err := crypto.DecodeB64U(u.Query().Get("code")); err != nil || len(b) != 32 {
		t.Fatalf("no code of 32 bytes in the answer")
	}
	return u.Query().Get("code")
}

// TestConsentAllow: the code goes to the app and to nobody else, and the consent is no use of the connection.
func TestConsentAllow(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	id := clientIDOf(t, s, claudeReturn)
	rec := consent(t, s, authQuery(id, claudeReturn).Encode(), "allow", app.token.String())
	code := codeOf(t, rec)
	if got, want := answered(t, rec)["redirectTo"], claudeReturn+"?code="+code+"&state=a+b%26c%3Dd&iss=http%3A%2F%2Fexample.com"; got != want {
		t.Errorf("redirectTo %s, want %s", got, want)
	}
	if strings.Contains(rec.Body.String(), "kan_") || strings.Contains(rec.Body.String(), app.id) {
		t.Errorf("the answer says more than it has to: %s", rec.Body)
	}
	if body := doReq(t, s, "GET", aiPath, nil, app.auth).Body.String(); !strings.Contains(body, `"lastUsedDay":null`) {
		t.Errorf("the consent counts as a use: %s", body)
	}
	for _, h := range s.codes.held {
		w, err := app.token.WrapKey()
		if err != nil || h.wrapKey != w || h.connectionID != app.id || h.returnAddress != claudeReturn || h.challenge != testChallenge {
			t.Errorf("the pending code is for another consent")
		}
	}
}

func TestConsentBadTokens(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "read")
	app, gone, replaced := connectApp(t, s, b), connectApp(t, s, b), connectApp(t, s, b)
	if rec := sendJSON(t, s, "DELETE", aiPath, gone.auth, nil); rec.Code != 204 {
		t.Fatal(rec.Code)
	}
	before := replaced.token
	replaced.newToken(t)
	other, err := crypto.NewAIToken()
	if err != nil {
		t.Fatal(err)
	}
	unopened := connectApp(t, s, b)
	rec := sendJSON(t, s, "POST", aiPath+"/token", unopened.auth, fields{"ifVersion": 1, "tokenHash": other.Hash(),
		"wrapped": sealed(t, 32), "mine": sealed(t, 32), "list": sealed(t, 4096)})
	wantVersion(t, "a wrapped key that T does not open", rec, 200, 2)

	query := authQuery(clientIDOf(t, s, claudeReturn), claudeReturn).Encode()
	for name, c := range map[string]struct{ token, message string }{
		"nothing":          {"", consentNoToken},
		"some text":        {"Dingo", consentNoToken},
		"cut":              {app.token.String()[:49], consentNoToken},
		"a local token":    {"kan_local_Dingo", consentLocal},
		"a retired token":  {"kan_web_Dingo", consentRetired},
		"an access token":  {"kan_oa_Dingo", consentNoToken},
		"disconnected":     {gone.token.String(), consentUnknown},
		"replaced":         {before.String(), consentUnknown},
		"it opens nothing": {other.String(), consentUnopened},
	} {
		rec := consent(t, s, query, "allow", c.token)
		if msg := wantError(t, name, rec, 400, "bad_request"); msg != c.message || strings.Contains(rec.Body.String(), "Dingo") {
			t.Errorf("%s: %q", name, msg)
		}
	}
	clock.add(90 * 24 * time.Hour)
	wantError(t, "after 90 days", consent(t, s, query, "allow", app.token.String()), 400, "bad_request")
	if len(s.codes.held) != 0 {
		t.Errorf("%d codes for refused consents", len(s.codes.held))
	}
	if err := s.instance.Close(); err != nil {
		t.Fatal(err)
	}
	wantError(t, "closed", consent(t, s, query, "allow", app.token.String()), 503, "storage_unavailable")
}

func TestConsentRequests(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := connectApp(t, s, newWebBoard(t, s, "read"))
	query := authQuery(clientIDOf(t, s, claudeReturn), claudeReturn).Encode()
	good, err := json.Marshal(map[string]string{"query": query, "decision": "allow", "token": app.token.String()})
	if err != nil {
		t.Fatal(err)
	}
	send := func(body string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", consentPath, strings.NewReader(body))
		req.RemoteAddr = consentPeer
		req.Header.Set("Content-Type", "application/json")
		for _, h := range headers {
			k, v, _ := strings.Cut(h, ": ")
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		return rec
	}
	for name, headers := range map[string][]string{
		"no browser":            nil,
		"the page":              {"Sec-Fetch-Site: same-origin", "Origin: " + testOrigin},
		"an older browser":      {"Origin: " + testOrigin},
		"with a character set":  {"Content-Type: application/json; charset=utf-8"},
		"typed into a bookmark": {"Sec-Fetch-Site: none"},
	} {
		if rec := send(string(good), headers...); rec.Code != 200 {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	s.cfg.PublicURL = "https://board.example.org" // a proxy that sends its own Host header
	other := strings.Replace(string(good), url.QueryEscape(testOrigin), url.QueryEscape(s.cfg.PublicURL), 1)
	if rec := send(other, "Origin: https://board.example.org"); rec.Code != 200 {
		t.Errorf("behind a proxy: %d %s", rec.Code, rec.Body)
	}
	s.cfg.PublicURL = ""
	for name, headers := range map[string][]string{
		"another site":                    {"Sec-Fetch-Site: cross-site", "Origin: https://evil.example"},
		"another site, no origin":         {"Sec-Fetch-Site: cross-site"},
		"another host of the same site":   {"Sec-Fetch-Site: same-site", "Origin: http://evil.example.com"},
		"another site, an older browser":  {"Origin: https://evil.example"},
		"a page without an origin":        {"Origin: null"},
		"another port, an older browser":  {"Origin: http://example.com:81"},
		"another site with a simple type": {"Sec-Fetch-Site: cross-site", "Content-Type: text/plain"},
	} {
		wantError(t, name, send(string(good), headers...), 403, "forbidden")
	}
	for _, ct := range []string{"text/plain", "application/x-www-form-urlencoded", "x"} {
		wantError(t, ct, send(string(good), "Content-Type: "+ct), 415, "unsupported_media_type")
	}
	for name, body := range map[string]string{
		"no JSON":           "x",
		"nothing":           "",
		"cut":               string(good[:len(good)-1]),
		"two values":        string(good) + "{}",
		"another decision":  strings.Replace(string(good), "allow", "maybe", 1),
		"no decision":       `{"query":"","token":""}`,
		"an unknown field":  strings.Replace(string(good), `{`, `{"Dingo":1,`, 1),
		"a number as token": `{"query":"","decision":"allow","token":5}`,
	} {
		if msg := wantError(t, name, send(body), 400, "bad_request"); strings.Contains(msg, "Dingo") {
			t.Errorf("%s: %q", name, msg)
		}
	}
	space := strings.Repeat(" ", consentBodyLimit-len(good))
	if rec := send(string(good) + space); rec.Code != 200 {
		t.Errorf("exactly 16 KiB: %d", rec.Code)
	}
	wantError(t, "over 16 KiB", send(string(good)+space+" "), 413, "payload_too_large")
	s.apiBodies = newUploads(1, 1)
	s.memoryWait = time.Millisecond
	wantError(t, "no memory", send(string(good)+space), 429, "rate_limited")
}

// TestOAuthAnswerHeaders: no answer with a secret on either side stays in a cache or on an open connection.
func TestOAuthAnswerHeaders(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimit = config.RateLimit{N: 4, Per: time.Minute} })
	app := newSignedInApp(t, s)
	id := app.clientID
	allowed := consent(t, s, authQuery(id, claudeReturn).Encode(), "allow", app.token.String())
	exchanged := app.exchange(codeOf(t, allowed))
	refreshed := app.refresh(wantPair(t, "exchange", exchanged))
	wantPair(t, "refresh", refreshed)
	for what, rec := range map[string]*httptest.ResponseRecorder{
		"allow":                allowed,
		"exchange":             exchanged,
		"refresh":              refreshed,
		"consent":              consent(t, s, authQuery(id, claudeReturn).Encode(), "deny", ""),
		"refused consent":      consent(t, s, "", "deny", ""),
		"consent, GET":         reqFrom(s, "GET", consentPath, consentPeer, ""),
		"consent, over budget": consent(t, s, "", "deny", ""),
		"refused token":        postForm(s, url.Values{}),
		"token, GET":           reqFrom(s, "GET", tokenPath, appAddress, ""),
	} {
		if rec.Header().Get("Connection") != "close" {
			t.Errorf("%s: the connection stays open: %d", what, rec.Code)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: Cache-Control %q", what, rec.Header().Get("Cache-Control"))
		}
		if got := rec.Header().Get("Pragma"); got != map[string]string{"exchange": "no-cache", "refresh": "no-cache", "refused token": "no-cache"}[what] {
			t.Errorf("%s: Pragma %q", what, got)
		}
	}
	want429(t, consent(t, s, "", "deny", ""))
	limited := reqFrom(s, "GET", infoPath, consentPeer, "")
	want429(t, limited)
	if got := limited.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("info over budget: Cache-Control %q", got)
	}

	// Only the page itself keeps the link to the window that opened it.
	for path, want := range map[string]string{authorizePath: "unsafe-none", "/": "same-origin", infoPath: "same-origin", "/oauth/authorize/": "same-origin"} {
		rec := reqFrom(s, "GET", path, "198.51.100.77:1", "")
		if h := rec.Header(); h.Get("Cross-Origin-Opener-Policy") != want || !strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Errorf("%s: %v", path, h)
		}
	}
}
