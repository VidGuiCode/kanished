package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

// signedInApp is an AI app that signs in at an AI connection.
type signedInApp struct {
	*aiApp
	clientID string
}

// postForm sends a request for tokens, as the AI app does.
func postForm(s *Server, form url.Values, headers ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", tokenPath, strings.NewReader(form.Encode()))
	req.RemoteAddr = appAddress
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	for _, h := range headers {
		k, v, _ := strings.Cut(h, ": ")
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

// wantPair reads the tokens from a good answer.
func wantPair(t *testing.T, what string, rec *httptest.ResponseRecorder) (p tokenPair) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(rec.Body.Bytes()))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil || rec.Code != 200 || p.TokenType != "Bearer" || p.ExpiresIn != 3600 ||
		len(p.AccessToken) != 132 || len(p.RefreshToken) != 164 {
		t.Fatalf("%s: no tokens: %d, %v %s", what, rec.Code, err, map[bool]string{true: rec.Body.String()}[rec.Code != 200])
	}
	return p
}

func newSignedInApp(t *testing.T, s *Server, boards ...*webBoard) *signedInApp {
	t.Helper()
	return &signedInApp{connectApp(t, s, boards...), clientIDOf(t, s, claudeReturn)}
}

// code gets a code for the app from its person.
func (a *signedInApp) code(t *testing.T) string {
	t.Helper()
	return codeOf(t, consent(t, a.s, authQuery(a.clientID, claudeReturn).Encode(), "allow", a.token.String()))
}

// exchange is a good request with a code; changes are as in authQuery.
func (a *signedInApp) exchange(code string, changes ...string) *httptest.ResponseRecorder {
	form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {a.clientID}, "redirect_uri": {claudeReturn},
		"code_verifier": {testVerifier}, "resource": {testOrigin + "/mcp"}}
	for i := 0; i < len(changes); i += 2 {
		if form.Set(changes[i], changes[i+1]); changes[i+1] == "" {
			form.Del(changes[i])
		}
	}
	return postForm(a.s, form)
}

func (a *signedInApp) signIn(t *testing.T) tokenPair {
	t.Helper()
	return wantPair(t, "exchange", a.exchange(a.code(t)))
}

func (a *signedInApp) refresh(p tokenPair) *httptest.ResponseRecorder {
	return postForm(a.s, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {p.RefreshToken}, "client_id": {a.clientID}})
}

// call sends one message to /mcp with an access token.
func (a *signedInApp) call(p tokenPair, body string) *httptest.ResponseRecorder {
	return callWith(a.s, p.AccessToken, body)
}

func callWith(s *Server, token, body string) *httptest.ResponseRecorder {
	return reqFrom(s, "POST", mcpPath, appAddress, body, acceptBoth, "Authorization: Bearer "+token)
}

const signInAgain = signIn + `, error="invalid_token"`

// wantWorks and wantEnded check all tokens of a pair.
func (a *signedInApp) wantWorks(t *testing.T, what string, p tokenPair) {
	t.Helper()
	if rec := a.call(p, toolsList); rec.Code != 200 {
		t.Errorf("%s: the access token: %d %s", what, rec.Code, rec.Body)
	}
}

func (a *signedInApp) wantEnded(t *testing.T, what string, pairs ...tokenPair) {
	t.Helper()
	for _, p := range pairs {
		rec := a.call(p, toolsList)
		if msg := wantError(t, what+", the access token", rec, 401, "unauthorized"); msg != mcpEndedSignIn || rec.Header().Get("WWW-Authenticate") != signInAgain {
			t.Errorf("%s: %q %q", what, msg, rec.Header().Get("WWW-Authenticate"))
		}
		wantOAuthError(t, a.refresh(p), 400, "invalid_grant")
	}
}

// restart gives the server a new instance.db on the same file, and it forgets what it had in memory.
func restart(t *testing.T, s *Server) {
	t.Helper()
	_ = s.instance.Close() // a test can have closed it
	in, err := store.OpenInstance(t.Context(), s.cfg.DataDir, s.cfg.MaxRecords, s.nowMillis(), s.log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	s.SetInstance(in)
}

// lastUsed returns the day of the last use of the connection, as its person sees it.
func (a *aiApp) lastUsed(t *testing.T) string {
	t.Helper()
	var got struct{ LastUsedDay string }
	if err := json.Unmarshal(doReq(t, a.s, "GET", aiPath, nil, a.auth).Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got.LastUsedDay
}

// TestOAuthFlow walks the whole way of an AI app over HTTP: it finds the addresses, registers, gets the
// consent of a person, works, renews its tokens and works on until the connection ends.
func TestOAuthFlow(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	b := newWebBoard(t, s, "edit")
	app := connectApp(t, s, b)

	// Without a token it learns where to look, there the addresses, and it registers.
	rec := reqFrom(s, "POST", mcpPath, appAddress, initialize, acceptBoth)
	where, found := strings.CutPrefix(rec.Header().Get("WWW-Authenticate"), `Bearer resource_metadata="`+testOrigin)
	if rec.Code != 401 || !found {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
	var resource resourceMetadata
	if err := json.Unmarshal(reqFrom(s, "GET", strings.TrimSuffix(where, `"`), appAddress, "").Body.Bytes(), &resource); err != nil {
		t.Fatal(err)
	}
	var server authServerMetadata
	if err := json.Unmarshal(reqFrom(s, "GET", authServerPath, appAddress, "").Body.Bytes(), &server); err != nil {
		t.Fatal(err)
	}
	path := func(address string) string { return strings.TrimPrefix(address, resource.AuthorizationServers[0]) }
	id := registeredID(t, reqFrom(s, "POST", path(server.RegistrationEndpoint), appAddress, registerBody(t, "Claude", claudeReturn)))

	// The browser opens the page, which asks what the request says and sends the consent.
	query := authQuery(id, claudeReturn, "resource", resource.Resource).Encode()
	if page := reqFrom(s, "GET", path(server.AuthorizationEndpoint)+"?"+query, consentPeer, ""); page.Code != 200 {
		t.Fatalf("the page: %d", page.Code)
	}
	if got := answered(t, reqFrom(s, "GET", infoPath+"?"+query, consentPeer, "")); got["clientName"] != "Claude" {
		t.Errorf("info: %v", got)
	}
	code := codeOf(t, consent(t, s, query, "allow", app.token.String()))

	form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {id}, "code_verifier": {testVerifier}}
	rec = postForm(s, form)
	first := wantPair(t, "exchange", rec)
	if h := rec.Header(); h.Get("Cache-Control") != "no-store" || h.Get("Content-Type") != "application/json" {
		t.Errorf("headers %v", h)
	}
	a := &signedInApp{app, id}
	a.wantWorks(t, "tools/list", first)
	if text, failed := toolText(t, a.call(first, boardCall)); failed || !strings.Contains(text, webName) {
		t.Errorf("get_board: %q", text)
	}
	if day := app.lastUsed(t); day != "2026-12-23" {
		t.Errorf("last used %q", day)
	}

	clock.add(time.Hour)
	rec = a.call(first, toolsList)
	if msg := wantError(t, "after an hour", rec, 401, "unauthorized"); msg != mcpExpiredToken || rec.Header().Get("WWW-Authenticate") != signInAgain {
		t.Errorf("%q %v", msg, rec.Header())
	}
	second := wantPair(t, "refresh", a.refresh(first))
	a.wantWorks(t, "after the refresh", second)
	if rec := app.send(toolsList); rec.Code != 200 {
		t.Errorf("the token of the connection itself: %d", rec.Code)
	}

	if rec := sendJSON(t, s, "DELETE", aiPath, app.auth, nil); rec.Code != 204 {
		t.Fatalf("disconnect: %d", rec.Code)
	}
	a.wantEnded(t, "after disconnecting", first, second)
	free(t, s)
}

func TestTokenExchange(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s, newWebBoard(t, s, "read"))
	other := clientIDOf(t, s, "https://a.example/cb")
	for name, c := range map[string]struct {
		changes []string
		code    string // of the error, "" when the exchange is good
	}{
		"complete":              {nil, ""},
		"without redirect_uri":  {[]string{"redirect_uri", ""}, ""},
		"without resource":      {[]string{"resource", ""}, ""},
		"resource with slash":   {[]string{"resource", testOrigin + "/mcp/"}, ""},
		"unknown parameter":     {[]string{"scope", "x"}, ""},
		"another redirect_uri":  {[]string{"redirect_uri", claudeReturn + "/"}, "invalid_grant"},
		"another client":        {[]string{"client_id", other}, "invalid_grant"},
		"wrong verifier":        {[]string{"code_verifier", strings.Repeat("a", 43)}, "invalid_grant"},
		"the challenge instead": {[]string{"code_verifier", testChallenge}, "invalid_grant"},
		"no verifier":           {[]string{"code_verifier", ""}, "invalid_request"},
		"short verifier":        {[]string{"code_verifier", testVerifier[:42]}, "invalid_request"},
		"long verifier":         {[]string{"code_verifier", strings.Repeat("a", 129)}, "invalid_request"},
		"verifier with a space": {[]string{"code_verifier", testVerifier + " "}, "invalid_request"},
		"no client":             {[]string{"client_id", ""}, "invalid_request"},
		"another server":        {[]string{"resource", "https://other.example/mcp"}, "invalid_target"},
		"another grant type":    {[]string{"grant_type", "password"}, "unsupported_grant_type"},
		"no grant type":         {[]string{"grant_type", ""}, "unsupported_grant_type"},
		"no code":               {[]string{"code", ""}, "invalid_request"},
		"another code":          {[]string{"code", testVerifier}, "invalid_grant"},
		"the other grant type":  {[]string{"grant_type", "refresh_token"}, "invalid_request"},
	} {
		t.Run(name, func(t *testing.T) {
			rec := app.exchange(app.code(t), c.changes...)
			if c.code == "" {
				app.wantWorks(t, "after the exchange", wantPair(t, name, rec))
				return
			}
			if text := wantOAuthError(t, rec, 400, c.code); strings.Contains(text, "example") || strings.Contains(text, testVerifier) {
				t.Errorf("the error repeats a value: %s", text)
			}
		})
	}

	code := app.code(t)
	wantOAuthError(t, app.exchange(code, "code_verifier", strings.Repeat("a", 43)), 400, "invalid_grant")
	wantOAuthError(t, app.exchange(code), 400, "invalid_grant") // a code is used up also by a wrong request
	code = app.code(t)
	pair := wantPair(t, "first use", app.exchange(code))
	wantOAuthError(t, app.exchange(code), 400, "invalid_grant")
	app.wantWorks(t, "after the second use of the code", pair)

	code = app.code(t)
	clock.add(59 * time.Second)
	wantPair(t, "after 59 seconds", app.exchange(code))
	code = app.code(t)
	clock.add(61 * time.Second)
	wantOAuthError(t, app.exchange(code), 400, "invalid_grant")

	one, two := app.code(t), app.code(t)
	wantOAuthError(t, app.exchange(one), 400, "invalid_grant")
	wantPair(t, "the later consent", app.exchange(two))

	// A program on the person's device takes another port than it registered.
	local := &signedInApp{app.aiApp, clientIDOf(t, s, "http://localhost:5/callback")}
	const now = "http://localhost:9/callback"
	code = codeOf(t, consent(t, s, authQuery(local.clientID, now).Encode(), "allow", app.token.String()))
	wantPair(t, "loopback", local.exchange(code, "redirect_uri", now))
	code = codeOf(t, consent(t, s, authQuery(local.clientID, now).Encode(), "allow", app.token.String()))
	wantOAuthError(t, local.exchange(code, "redirect_uri", "http://localhost:5/callback"), 400, "invalid_grant")
}

// TestTokenRequestForm: only the form in the body counts, and only a readable one.
func TestTokenRequestForm(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	send := func(target, contentType, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", target, strings.NewReader(body))
		req.Header.Set("Content-Type", contentType)
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		return rec
	}
	const form = "application/x-www-form-urlencoded"
	resource := []string{testOrigin + "/mcp", testOrigin + "/mcp/"}
	refresh := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {app.signIn(t).RefreshToken}, "client_id": {app.clientID}, "resource": resource}
	exchange := url.Values{"grant_type": {"authorization_code"}, "code": {app.code(t)}, "client_id": {app.clientID}, "code_verifier": {testVerifier},
		"redirect_uri": {claudeReturn}, "resource": resource}
	good := exchange.Encode()
	for _, q := range []url.Values{refresh, exchange} {
		for name := range q {
			want := "invalid_request"
			if name == "resource" { // it may be there several times, but only for this server
				want = "invalid_target"
			}
			t.Run(q.Get("grant_type")+" with another "+name, func(t *testing.T) {
				wantOAuthError(t, send(tokenPath, form, q.Encode()+"&"+name+"=x"), 400, want)
			})
		}
	}
	wantPair(t, "refresh", send(tokenPath, form, refresh.Encode()))
	refresh.Del("refresh_token")
	wantOAuthError(t, send(tokenPath, form, refresh.Encode()), 400, "invalid_request")
	for name, c := range map[string]struct{ target, contentType, body, code string }{
		"JSON":           {tokenPath, "application/json", `{"grant_type":"refresh_token"}`, "invalid_request"},
		"no type":        {tokenPath, "", good, "invalid_request"},
		"in the address": {tokenPath + "?" + good, form, "", "unsupported_grant_type"},
		"broken escape":  {tokenPath, form, good + "&x=%zz", "invalid_request"},
		"over 16 KiB":    {tokenPath, form, good + "&x=" + strings.Repeat("x", tokenFormLimit), "invalid_request"},
	} {
		if text := wantOAuthError(t, send(c.target, c.contentType, c.body), 400, c.code); strings.Contains(text, "zz") {
			t.Errorf("%s: %s", name, text)
		}
	}
	bare := strings.Replace(good, "resource="+url.QueryEscape(resource[0]), "resource=", 1)
	bare = strings.Replace(bare, "redirect_uri="+url.QueryEscape(claudeReturn), "redirect_uri=", 1)
	if strings.Count(bare, "=&") != 2 {
		t.Fatalf("not two parameters without a value")
	}
	s.apiBodies = newUploads(1, 1)
	s.memoryWait = time.Millisecond
	rec := send(tokenPath, form, good+"&x="+strings.Repeat("x", 12<<10))
	wantOAuthError(t, rec, 429, "temporarily_unavailable")
	if rec.Header().Get("Retry-After") != "5" {
		t.Errorf("Retry-After %q", rec.Header().Get("Retry-After"))
	}
	wantPair(t, "with a character set", send(tokenPath, form+"; charset=UTF-8", good)) // none of these used the code up
	bare = strings.Replace(bare, exchange.Get("code"), app.code(t), 1)
	wantPair(t, "a parameter without a value counts as not sent", send(tokenPath, form, bare))
}

// TestConnectionChangedBeforeExchange: the code of a consent is worth nothing when the person changed
// their mind.
func TestConnectionChangedBeforeExchange(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	code := app.code(t)
	app.newToken(t)
	wantOAuthError(t, app.exchange(code), 400, "invalid_grant")
	code = app.code(t)
	if rec := sendJSON(t, s, "DELETE", aiPath, app.auth, nil); rec.Code != 204 {
		t.Fatal(rec.Code)
	}
	wantOAuthError(t, app.exchange(code), 400, "invalid_grant")

	app = newSignedInApp(t, s)
	clock.add(89*24*time.Hour + 12*time.Hour - 30*time.Second) // half a minute before its 90 days are over
	code = app.code(t)
	clock.add(45 * time.Second)
	wantOAuthError(t, app.exchange(code), 503, "temporarily_unavailable") // the clock could be wrong

	app = newSignedInApp(t, s)
	code = app.code(t)
	if err := s.instance.Close(); err != nil {
		t.Fatal(err)
	}
	wantOAuthError(t, app.exchange(code), 503, "temporarily_unavailable")
}

// newToken gives the connection another call token, as its person does on the AI access page.
func (a *aiApp) newToken(t *testing.T) {
	t.Helper()
	var err error
	if a.token, err = crypto.NewAIToken(); err != nil {
		t.Fatal(err)
	}
	rec := sendJSON(t, a.s, "POST", aiPath+"/token", a.auth, fields{"ifVersion": a.version, "tokenHash": a.token.Hash(),
		"wrapped": a.wrapped(t), "mine": sealed(t, 32), "list": a.sealList(t)})
	a.version++
	wantVersion(t, "new token", rec, 200, a.version)
}

// TestRefreshTogether: answers that get lost and parts of an app that refresh at the same time change
// nothing: every pair works.
func TestRefreshTogether(t *testing.T) {
	for name, parallel := range map[string]bool{"one after the other": false, "at once": true} {
		t.Run(name, func(t *testing.T) {
			s, _ := newRecordServer(t, io.Discard, nil)
			app := newSignedInApp(t, s)
			first := app.signIn(t)
			answers := make([]*httptest.ResponseRecorder, 20)
			var wg sync.WaitGroup
			for i := range answers {
				if !parallel {
					answers[i] = app.refresh(first)
					continue
				}
				wg.Go(func() { answers[i] = app.refresh(first) })
			}
			wg.Wait()
			var pairs []tokenPair
			for i, rec := range answers {
				pairs = append(pairs, wantPair(t, fmt.Sprintf("refresh %d", i+1), rec))
			}
			for i, p := range pairs {
				app.wantWorks(t, fmt.Sprintf("pair %d", i+1), p)
			}
			for i, p := range pairs {
				app.wantWorks(t, fmt.Sprintf("the pair after pair %d", i+1), wantPair(t, "next refresh", app.refresh(p)))
			}
			app.wantWorks(t, "the first access token until its hour is over", first)
		})
	}
}

// TestRefreshOldToken: a refresh token that was left behind works for ten minutes. After that it is a copy
// that somebody else may have, and all tokens end.
func TestRefreshOldToken(t *testing.T) {
	setup := func(t *testing.T) (*Server, *fakeClock, *signedInApp, tokenPair, tokenPair) {
		t.Helper()
		s, clock := newRecordServer(t, io.Discard, nil)
		app := newSignedInApp(t, s)
		clock.add(time.Hour) // the start of the server is no excuse any more
		old := app.signIn(t)
		return s, clock, app, old, wantPair(t, "refresh", app.refresh(old))
	}
	t.Run("after 9 minutes", func(t *testing.T) {
		_, clock, app, old, next := setup(t)
		clock.add(5 * time.Hour) // the time runs from the first use, not from the refresh
		again := wantPair(t, "the pair was never used", app.refresh(old))
		app.wantWorks(t, "first use", again)
		clock.add(9 * time.Minute)
		app.wantWorks(t, "after 9 minutes", wantPair(t, "old token", app.refresh(old)))
		app.wantWorks(t, "the newest pair", wantPair(t, "refresh", app.refresh(again)))
		wantPair(t, "refresh of the pair that expired", app.refresh(next))
	})
	t.Run("after 11 minutes", func(t *testing.T) {
		_, clock, app, old, next := setup(t)
		app.wantWorks(t, "first use", next)
		clock.add(11 * time.Minute)
		if text := wantOAuthError(t, app.refresh(old), 400, "invalid_grant"); text != errOldRefresh.text {
			t.Errorf("%q", text)
		}
		app.wantEnded(t, "after the old token came back", old, next)
		if rec := app.send(toolsList); rec.Code != 200 {
			t.Errorf("the connection itself: %d", rec.Code)
		}
		app.wantWorks(t, "signed in again", app.signIn(t))
		app.wantEnded(t, "after the next sign-in", old, next)
	})
	t.Run("first use was a refresh", func(t *testing.T) {
		_, clock, app, old, next := setup(t)
		third := wantPair(t, "second refresh", app.refresh(next))
		clock.add(9 * time.Minute)
		wantPair(t, "the old token after 9 minutes", app.refresh(old))
		clock.add(2 * time.Minute)
		wantOAuthError(t, app.refresh(old), 400, "invalid_grant")
		app.wantEnded(t, "after the old token came back", next, third)
	})
	t.Run("after a restart", func(t *testing.T) {
		s, clock, app, old, next := setup(t)
		app.wantWorks(t, "first use", next)
		clock.add(11 * time.Minute)
		restart(t, s)
		clock.add(9 * time.Minute) // the server cannot know since when the new one is used
		wantPair(t, "the old token", app.refresh(old))
		clock.add(2 * time.Minute)
		wantOAuthError(t, app.refresh(old), 400, "invalid_grant")
		app.wantEnded(t, "after the old token came back", next)
	})
	t.Run("ten steps old", func(t *testing.T) {
		_, clock, app, old, p := setup(t)
		for i := range 9 {
			app.wantWorks(t, fmt.Sprintf("step %d", i+2), p)
			clock.add(11 * time.Minute) // sooner it would get the same step again
			p = wantPair(t, "refresh", app.refresh(p))
		}
		app.wantWorks(t, "the newest", p)
		wantOAuthError(t, app.refresh(old), 400, "invalid_grant") // no ten minutes for this one
		app.wantEnded(t, "after the old token came back", old, p)
	})
}

// TestThreeServersOneSecond: servers of one app share the stored pair, and each is slower than the one
// before. The last still comes with the token that the first one replaced, when the second already uses the
// pair after that.
func TestThreeServersOneSecond(t *testing.T) {
	for name, wait := range map[string]time.Duration{"every hour": time.Hour, "the first answer was lost an hour ago": 2 * time.Hour} {
		t.Run(name, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			app := newSignedInApp(t, s)
			p := app.signIn(t)
			for hour := range 4 {
				clock.add(time.Hour)
				if wait > time.Hour {
					wantPair(t, "the lost answer", app.refresh(p))
					clock.add(wait - time.Hour)
				}
				a := wantPair(t, "the first server", app.refresh(p))
				b := wantPair(t, "the second server", app.refresh(a))
				app.wantWorks(t, "the second server", b)
				clock.add(300 * time.Millisecond)
				c := wantPair(t, "the third server", app.refresh(p))
				for i, q := range []tokenPair{a, b, c} {
					app.wantWorks(t, fmt.Sprintf("hour %d, server %d", hour+1, i+1), q)
				}
				p = []tokenPair{c, a, b}[hour%3] // whichever was stored last
			}
		})
	}
}

// TestLatePartOfAnUnusedPair: the pair lay unused for an hour, so its time as the step given out last is over
// when a server uses it. A server that still has the token before it gets a pair of the same step, and not of
// the next one, which would leave a third server two steps behind.
func TestLatePartOfAnUnusedPair(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	clock.add(time.Hour)
	old := app.signIn(t)
	unused := wantPair(t, "refresh", app.refresh(old))
	clock.add(time.Hour - time.Second)
	app.wantWorks(t, "the first server", unused)
	late := wantPair(t, "the second server", app.refresh(old))
	app.wantWorks(t, "the second server", late)
	app.wantWorks(t, "the third server", wantPair(t, "the third server", app.refresh(old)))
}

// TestQuickRefreshes: however many refreshes come in the ten minutes after a pair was given out, and with
// whichever of the pairs, they all stay on one step, and every pair works.
func TestQuickRefreshes(t *testing.T) {
	for seed := range uint64(5) {
		s, clock := newRecordServer(t, io.Discard, nil)
		app := newSignedInApp(t, s)
		pairs := []tokenPair{app.signIn(t)}
		step := func() int64 {
			t.Helper()
			_, at, err := s.instance.SignedInConnection(t.Context(), app.id, s.nowMillis())
			if err != nil {
				t.Fatal(err)
			}
			return at.Step
		}
		first := step()
		clock.add(time.Hour)
		r := rand.New(rand.NewPCG(seed, 1))
		for i := range 100 {
			p := pairs[r.IntN(len(pairs))]
			if i > 0 && r.IntN(3) == 0 {
				app.call(p, toolsList) // the first pair is over its hour
			}
			pairs = append(pairs, wantPair(t, fmt.Sprintf("seed %d, refresh %d", seed, i+1), app.refresh(p)))
			clock.add(5 * time.Second)
		}
		for i, p := range pairs[1:] {
			app.wantWorks(t, fmt.Sprintf("seed %d, pair %d", seed, i+1), p)
		}
		if got := step(); got != first+1 {
			t.Errorf("seed %d: %d steps, want 1", seed, got-first)
		}
	}
}

// TestSpentTokenAfterAWhile: when the app uses a newer pair, the token that it spent for it is an old one ten
// minutes later, also when the spent pair was not used until then or the server had just started.
func TestSpentTokenAfterAWhile(t *testing.T) {
	for name, before := range map[string]func(t *testing.T, s *Server, clock *fakeClock, app *signedInApp, p tokenPair){
		"the pair was used": func(t *testing.T, _ *Server, clock *fakeClock, app *signedInApp, p tokenPair) {
			app.wantWorks(t, "first use", p)
			clock.add(time.Hour)
		},
		"the pair was never used": func(_ *testing.T, _ *Server, clock *fakeClock, _ *signedInApp, _ tokenPair) {
			clock.add(time.Hour)
		},
		"after a restart": func(t *testing.T, s *Server, clock *fakeClock, app *signedInApp, p tokenPair) {
			app.wantWorks(t, "first use", p)
			clock.add(time.Hour)
			restart(t, s)
			clock.add(5 * time.Minute)
		},
	} {
		t.Run(name, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			app := newSignedInApp(t, s)
			clock.add(time.Hour)
			spent := wantPair(t, "refresh", app.refresh(app.signIn(t)))
			before(t, s, clock, app, spent)
			next := wantPair(t, "refresh", app.refresh(spent))
			app.wantWorks(t, "the newer pair", next)
			clock.add(30 * time.Minute)
			if text := wantOAuthError(t, app.refresh(spent), 400, "invalid_grant"); text != errOldRefresh.text {
				t.Errorf("%q", text)
			}
			app.wantEnded(t, "after the spent token came back", spent, next)
		})
	}
}

// TestRefreshAroundTheTenthMinute: ten minutes after a restart the server stops being patient. Two
// refreshes at the same time, one on each side of that moment, still give pairs of one step.
func TestRefreshAroundTheTenthMinute(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	p := app.signIn(t)
	clock.add(time.Hour)
	p = wantPair(t, "refresh", app.refresh(p))
	app.wantWorks(t, "first use", p)
	clock.add(time.Hour)
	restart(t, s)
	clock.add(stepGrace - 100*time.Millisecond)
	a := wantPair(t, "just before", app.refresh(p))
	clock.add(200 * time.Millisecond)
	b := wantPair(t, "just after", app.refresh(p))
	app.wantWorks(t, "just after", b)
	clock.add(time.Hour)
	app.wantWorks(t, "an hour later, with the pair that was stored last", wantPair(t, "refresh", app.refresh(a)))
}

// TestNewSignInStartsFresh: a new sign-in does not inherit the times of the one before.
func TestNewSignInStartsFresh(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	clock.add(time.Hour)
	app.wantWorks(t, "the first sign-in", wantPair(t, "refresh", app.refresh(app.signIn(t))))
	_, at, err := s.instance.SignedInConnection(t.Context(), app.id, s.nowMillis())
	if err != nil || !s.steps.isRecent(app.id, at.Step, s.now()) {
		t.Fatalf("the first use was not noted, %v", err)
	}
	clock.add(time.Minute)
	spent := app.signIn(t)
	if len(s.steps.at) != 0 {
		t.Error("the times of the earlier sign-in are still there")
	}
	next := wantPair(t, "refresh", app.refresh(spent))
	app.wantWorks(t, "the next pair", next)
	clock.add(11 * time.Minute)
	wantOAuthError(t, app.refresh(spent), 400, "invalid_grant")
	app.wantEnded(t, "after the spent token came back", next)
}

// TestOwnerSeesSignIn: whoever manages a connection reads whether an app is signed in: not after a consent
// whose code nobody exchanged, and not after the end of the sign-in (P3-FIX-10).
func TestOwnerSeesSignIn(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	want := func(when string, signedIn bool) {
		t.Helper()
		var got aiConnectionResponse
		rec := doReq(t, s, "GET", aiPath, nil, app.auth)
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != 200 || got.SignedIn != signedIn {
			t.Errorf("%s: %d, signed in %v, %v", when, rec.Code, got.SignedIn, err)
		}
	}
	want("before", false)
	codeOf(t, consent(t, s, authQuery(app.clientID, claudeReturn).Encode(), "allow", app.token.String()))
	want("a code that nobody exchanged", false)
	p := app.signIn(t)
	want("signed in", true)
	second := wantPair(t, "refresh", app.refresh(p))
	want("after a refresh", true)
	app.newToken(t)
	want("after a new token", false)
	app.wantEnded(t, "after a new token", second)
}

// TestSignInEnds: whatever ends the token of a connection ends the sign-in too, and at once.
func TestSignInEnds(t *testing.T) {
	setup := func(t *testing.T) (*Server, *fakeClock, *signedInApp, tokenPair) {
		t.Helper()
		s, clock := newRecordServer(t, io.Discard, nil)
		app := newSignedInApp(t, s)
		p := app.signIn(t)
		app.wantWorks(t, "before", p)
		return s, clock, app, p
	}
	t.Run("a new token", func(t *testing.T) {
		_, _, app, p := setup(t)
		app.newToken(t)
		app.wantEnded(t, "after a new token", p)
		next := app.signIn(t)
		app.wantWorks(t, "signed in again", next)
		app.wantEnded(t, "after the next sign-in", p)
		app.wantWorks(t, "the old tokens changed nothing", next)
	})
	t.Run("another sign-in", func(t *testing.T) {
		_, _, app, p := setup(t)
		next := app.signIn(t)
		app.wantEnded(t, "after another sign-in", p)
		app.wantWorks(t, "the later one", next)
	})
	t.Run("disconnected", func(t *testing.T) {
		s, _, app, p := setup(t)
		if rec := sendJSON(t, s, "DELETE", aiPath, app.auth, nil); rec.Code != 204 {
			t.Fatal(rec.Code)
		}
		app.wantEnded(t, "after disconnecting", p)
	})
	t.Run("a new manage secret ends nothing", func(t *testing.T) {
		s, _, app, p := setup(t)
		_, hash := newAuth(t)
		wantVersion(t, "secret", sendJSON(t, s, "POST", aiPath+"/secret", app.auth, fields{"ifVersion": 1, "newAuthHash": hash, "mine": sealed(t, 32)}), 200, 2)
		app.wantWorks(t, "after a new manage secret", p)
	})
	t.Run("a restart ends nothing", func(t *testing.T) {
		s, _, app, p := setup(t)
		restart(t, s)
		app.wantWorks(t, "after a restart", wantPair(t, "refresh", app.refresh(p)))
	})
	t.Run("not used", func(t *testing.T) {
		s, clock, app, p := setup(t)
		for range 89 { // refreshing alone is no use of the connection
			clock.add(24 * time.Hour)
			p = wantPair(t, "refresh", app.refresh(p))
		}
		clock.add(24 * time.Hour)
		wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable") // the clock could be wrong
		wantError(t, "a call after 90 days", app.call(p, toolsList), 401, "unauthorized")
		if _, err := s.instance.DeleteExpired(t.Context(), s.nowMillis()); err != nil {
			t.Fatal(err)
		}
		app.wantEnded(t, "after it was deleted", p)
	})
}

// TestWrongClock: a clock that is wrong for a while ends no sign-in.
func TestWrongClock(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	p := app.signIn(t)
	const ahead = 200 * 24 * time.Hour
	clock.add(ahead)
	wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable")
	wantError(t, "a call", app.call(p, toolsList), 401, "unauthorized")
	clock.add(-ahead)
	app.wantWorks(t, "with the right clock", p)
	p = wantPair(t, "refresh", app.refresh(p))

	// The clock goes back a little: the token that the app just got is still good.
	clock.add(clockBack)
	later := wantPair(t, "refresh", app.refresh(p))
	clock.add(-5 * time.Millisecond)
	app.wantWorks(t, "5 milliseconds earlier", later)
	clock.add(-clockBack + 5*time.Millisecond)
	app.wantWorks(t, "5 minutes earlier", later)
	// A token from a time that is still to come would work for much longer than an hour.
	clock.add(-time.Millisecond)
	if msg := wantError(t, "a token of the future", app.call(later, toolsList), 401, "unauthorized"); msg != mcpExpiredToken {
		t.Errorf("%q", msg)
	}
	next := wantPair(t, "refresh", app.refresh(later))
	app.wantWorks(t, "after a refresh", next)
	// The other side has no such patience.
	clock.add(accessLife - time.Millisecond)
	app.wantWorks(t, "the last millisecond of its hour", next)
	clock.add(time.Millisecond)
	if msg := wantError(t, "after its hour", app.call(next, toolsList), 401, "unauthorized"); msg != mcpExpiredToken {
		t.Errorf("%q", msg)
	}
}

// TestTokensWithAFullServer: the storage limit is for new records. A server that strangers filled keeps
// the sign-ins alive and takes new ones.
func TestTokensWithAFullServer(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	s.cfg.MaxTotalStorage = 1
	p := app.signIn(t)
	app.wantWorks(t, "refresh", wantPair(t, "refresh", app.refresh(p)))
}

// TestTokensWithoutStorage: only a definite answer is invalid_grant.
func TestTokensWithoutStorage(t *testing.T) {
	var log syncBuffer
	s, _ := newRecordServer(t, &log, func(c *config.Config) { c.RateLimit = config.RateLimit{N: 5, Per: time.Minute} })
	app := newSignedInApp(t, s)
	p := app.signIn(t)
	in := s.instance
	s.instance = nil
	for range 6 { // not the app's fault, so not charged
		wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable")
		wantError(t, "a call", app.call(p, toolsList), 503, "storage_unavailable")
	}
	s.instance = in
	app.wantWorks(t, "with instance.db again", p)
	code := app.code(t)
	s.instance = nil
	for range 6 {
		wantOAuthError(t, app.exchange(code), 503, "temporarily_unavailable")
	}
	s.instance = in
	p = wantPair(t, "the code is not used up", app.exchange(code))
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable")
	restart(t, s)
	app.wantWorks(t, "after the restart", wantPair(t, "refresh", app.refresh(p)))

	for _, err := range []error{store.ErrStorageFull, store.ErrInstanceDamaged, store.ErrInstanceOld, errors.New("disk on fire")} {
		rec := httptest.NewRecorder()
		s.writeTokenError(rec, httptest.NewRequest("POST", tokenPath, nil), fmt.Errorf("wrapped: %w", err))
		if text := wantOAuthError(t, rec, 503, "temporarily_unavailable"); strings.Contains(text, "fire") {
			t.Errorf("the answer holds the error: %s", text)
		}
	}
	if !strings.Contains(log.String(), "fire") {
		t.Error("the operator learns nothing")
	}
	rec := httptest.NewRecorder()
	s.writeRecordError(rec, aiConnectionRoute, store.ErrInstanceOld)
	wantError(t, "a call on a file that was not upgraded", rec, 503, "storage_unavailable")
}

// failWrites lets every write to the AI connections fail while every read works, as on a full disk, until the
// returned function is called.
func failWrites(t *testing.T, s *Server) (repair func()) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(s.cfg.DataDir, "instance.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	exec := func(statement string) {
		t.Helper()
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TRIGGER full BEFORE UPDATE ON ai_connections BEGIN SELECT RAISE(ABORT, 'no space'); END`)
	return func() { t.Helper(); exec(`DROP TRIGGER full`) }
}

// TestTokensWhenNothingCanBeWritten: when a change fails, nobody gets tokens whose step the server does not
// know, an old copy is still refused, and whatever writes nothing works.
func TestTokensWhenNothingCanBeWritten(t *testing.T) {
	var log syncBuffer
	s, clock := newRecordServer(t, &log, nil)
	app := newSignedInApp(t, s, newWebBoard(t, s, "read"))
	clock.add(time.Hour) // the start of the server is no excuse for an old token any more
	first := app.signIn(t)
	second := wantPair(t, "refresh", app.refresh(first))
	app.wantWorks(t, "first use", second)
	clock.add(11 * time.Minute) // sooner the third pair would have the step of the second
	third := wantPair(t, "refresh", app.refresh(second))

	repair := failWrites(t, s)
	wantOAuthError(t, app.refresh(third), 503, "temporarily_unavailable")
	wantOAuthError(t, app.exchange(app.code(t)), 503, "temporarily_unavailable")
	wantPair(t, "a step that was used already", app.refresh(second))
	app.wantWorks(t, "the pair that could not be renewed", third)
	const line = "an old refresh token was used, but the sign-in could not be ended"
	if strings.Contains(log.String(), line) {
		t.Error("the log knows of an old copy too early")
	}
	// The first use of the third pair, which the file does not have, gives the first one no more time.
	wantOAuthError(t, app.refresh(first), 400, "invalid_grant")
	if !strings.Contains(log.String(), line) {
		t.Error("the operator does not learn that the sign-in goes on")
	}
	app.wantWorks(t, "after the old copy", third)

	repair()
	app.wantWorks(t, "with space again", wantPair(t, "refresh", app.refresh(third)))
	wantOAuthError(t, app.refresh(first), 400, "invalid_grant")
	app.wantEnded(t, "after the next old copy", second, third)
}

// TestFirstUseThatIsNotStored: on a full disk the file stays a step behind, so every use of the newest pair
// looks like the first. The ten minutes of the token before still count from the real first use.
func TestFirstUseThatIsNotStored(t *testing.T) {
	setup := func(t *testing.T) (*Server, *fakeClock, *signedInApp, tokenPair, tokenPair) {
		t.Helper()
		s, clock := newRecordServer(t, io.Discard, nil)
		app := newSignedInApp(t, s)
		clock.add(time.Hour)
		first := app.signIn(t)
		return s, clock, app, first, wantPair(t, "refresh", app.refresh(first))
	}
	refused := func(t *testing.T, app *signedInApp, p tokenPair) {
		t.Helper()
		if text := wantOAuthError(t, app.refresh(p), 400, "invalid_grant"); text != errOldRefresh.text {
			t.Errorf("%q", text)
		}
	}
	for name, wait := range map[string]time.Duration{"used all the time": time.Minute, "used once in a while": 25 * time.Minute} {
		t.Run(name, func(t *testing.T) {
			s, clock, app, first, second := setup(t)
			repair := failWrites(t, s)
			for range 2 {
				app.wantWorks(t, "on the full disk", second)
				clock.add(wait)
			}
			wantPair(t, "for the file it is the newest one", app.refresh(first))
			clock.add(9 * time.Minute)
			repair()
			app.wantWorks(t, "with space again", second)
			refused(t, app, first)
			app.wantEnded(t, "after the old token came back", first, second)
		})
	}
	t.Run("a short failure", func(t *testing.T) {
		s, clock, app, first, second := setup(t)
		repair := failWrites(t, s)
		app.wantWorks(t, "on the full disk", second)
		repair()
		clock.add(5 * time.Minute)
		app.wantWorks(t, "with space again", second)
		clock.add(4 * time.Minute)
		app.wantWorks(t, "a part that is 9 minutes behind", wantPair(t, "refresh", app.refresh(first)))
		clock.add(time.Minute)
		refused(t, app, first)
	})
	t.Run("a refresh that could not be stored", func(t *testing.T) {
		s, clock, app, first, second := setup(t)
		repair := failWrites(t, s)
		wantOAuthError(t, app.refresh(second), 503, "temporarily_unavailable")
		clock.add(11 * time.Minute)
		repair()
		wantPair(t, "with space again", app.refresh(second))
		refused(t, app, first)
	})
	t.Run("a part that is a little behind", func(t *testing.T) {
		s, clock, app, first, second := setup(t)
		clock.add(30 * time.Minute)
		app.wantWorks(t, "first use", second)
		repair := failWrites(t, s)
		third := wantPair(t, "refresh", app.refresh(second))
		app.wantWorks(t, "the next pair, on the full disk", third)
		clock.add(9 * time.Minute)
		app.wantWorks(t, "the next pair again", third)
		wantPair(t, "a part that is 9 minutes behind", app.refresh(first))
		repair()
		app.wantWorks(t, "with space again", third)
		wantPair(t, "a part with the pair before", app.refresh(second))
		refused(t, app, first)
	})
	t.Run("after a restart", func(t *testing.T) {
		s, clock, app, first, second := setup(t)
		app.wantWorks(t, "first use", second)
		clock.add(30 * time.Minute)
		third := wantPair(t, "refresh", app.refresh(second))
		failWrites(t, s)
		restart(t, s)
		clock.add(5 * time.Minute)
		app.wantWorks(t, "the next pair, on the full disk", third)
		clock.add(4 * time.Minute)
		wantPair(t, "9 minutes after the start", app.refresh(first))
		clock.add(2 * time.Minute)
		refused(t, app, first)
	})
}

// TestTimesAreForgotten: the time of a step that the file has is kept for ten minutes only, whether a call or
// a refresh was its first use.
func TestTimesAreForgotten(t *testing.T) {
	for name, use := range map[string]func(t *testing.T, app *signedInApp, p tokenPair){
		"a call":    func(t *testing.T, app *signedInApp, p tokenPair) { app.wantWorks(t, "first use", p) },
		"a refresh": func(t *testing.T, app *signedInApp, p tokenPair) { wantPair(t, "first use", app.refresh(p)) },
	} {
		t.Run(name, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			app, other := newSignedInApp(t, s), newSignedInApp(t, s)
			p := other.signIn(t)
			use(t, app, wantPair(t, "refresh", app.refresh(app.signIn(t))))
			clock.add(stepGrace)
			wantPair(t, "refresh", other.refresh(p))
			if s.steps.at[app.id] != nil || len(s.steps.at) != 1 {
				t.Errorf("%d times are kept, want only the one that counts", len(s.steps.at))
			}
		})
	}
}

// TestTokenErrorsInTheLog: with made-up tokens nobody can fill the log.
func TestTokenErrorsInTheLog(t *testing.T) {
	var log syncBuffer
	s, _ := newRecordServer(t, &log, nil)
	form := url.Values{"grant_type": {"refresh_token"}, "client_id": {"x"},
		"refresh_token": {"kan_or_" + connection + strings.Repeat("A", 135)}}
	wantOAuthError(t, postForm(s, form), 400, "invalid_grant") // it has the form of a token
	gone, hangUp := context.WithCancel(t.Context())
	hangUp()
	req := httptest.NewRequestWithContext(gone, "POST", tokenPath, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	wantOAuthError(t, rec, 503, "temporarily_unavailable")
	in := s.instance
	s.instance = nil
	wantOAuthError(t, postForm(s, form), 503, "temporarily_unavailable")
	s.instance = in
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	wantOAuthError(t, postForm(s, form), 503, "temporarily_unavailable")
	s.writeTokenError(httptest.NewRecorder(), httptest.NewRequest("POST", tokenPath, nil), store.ErrInstanceOld)
	if strings.Contains(log.String(), "no tokens given") {
		t.Errorf("the log has lines about made-up tokens: %s", log.String())
	}
}

// TestTokenBudgets: a real code or token pays from the budget of its connection, everything else from the
// one of the address, which many people share.
func TestTokenBudgets(t *testing.T) {
	small := config.RateLimit{N: 5, Per: time.Minute}
	t.Run("a stranger at the same address", func(t *testing.T) {
		s, _ := newRecordServer(t, io.Discard, nil)
		app := newSignedInApp(t, s)
		p, code := app.signIn(t), ""
		s.rl.mcp = limits.NewLimiter(small, limits.DefaultMaxKeys, s.now)
		s.rl.ip = limits.NewLimiter(small, limits.DefaultMaxKeys, s.now)
		code = app.code(t)
		for range 5 {
			wantOAuthError(t, postForm(s, url.Values{"grant_type": {"refresh_token"}, "client_id": {"x"}, "refresh_token": {"x"}}), 400, "invalid_grant")
			reqFrom(s, "POST", "/api/v1/rooms", appAddress, "{}")
		}
		rec := postForm(s, url.Values{})
		wantOAuthError(t, rec, 429, "temporarily_unavailable")
		if rec.Header().Get("Retry-After") != "12" {
			t.Errorf("Retry-After %q", rec.Header().Get("Retry-After"))
		}
		want429(t, reqFrom(s, "POST", "/api/v1/rooms", appAddress, "{}"))
		want429(t, callWith(s, "kan_oa_x", toolsList))
		p = wantPair(t, "refresh", app.refresh(p))
		app.wantWorks(t, "a call", p)
		wantPair(t, "exchange", app.exchange(code))
	})
	t.Run("the connection", func(t *testing.T) {
		s, clock := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimitToken = small })
		app, second := newSignedInApp(t, s), newSignedInApp(t, s)
		s.rl.mcp = limits.NewLimiter(config.RateLimit{N: 1, Per: 24 * time.Hour}, limits.DefaultMaxKeys, s.now)
		p := app.signIn(t)
		for range 4 {
			wantPair(t, "refresh", app.refresh(p))
		}
		wantOAuthError(t, app.refresh(p), 429, "temporarily_unavailable")
		second.signIn(t)
		for range 5 { // calls have a budget of their own
			app.wantWorks(t, "a call", p)
		}
		want429(t, app.call(p, toolsList))
		clock.add(2 * time.Hour)
		for i := range 6 { // an expired token is a real one
			rec := app.call(p, toolsList)
			if i < 5 {
				wantError(t, "expired", rec, 401, "unauthorized")
			} else {
				want429(t, rec)
			}
		}
		wantError(t, "the address paid nothing", callWith(s, "x", toolsList), 401, "unauthorized")
		wantPair(t, "refresh with an empty budget for calls", app.refresh(p))

		old := second.signIn(t)
		next := wantPair(t, "refresh", second.refresh(old))
		clock.add(11 * time.Minute) // sooner the next pair would have the same step
		next = wantPair(t, "second refresh", second.refresh(next))
		wantPair(t, "third refresh", second.refresh(next))
		wantOAuthError(t, second.refresh(old), 400, "invalid_grant") // the address has nothing left to pay with
	})
	t.Run("a problem of the server", func(t *testing.T) { // the connection pays when the code or token is a real one
		s, clock := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimitToken = config.RateLimit{N: 3, Per: 24 * time.Hour} })
		app, second := newSignedInApp(t, s), newSignedInApp(t, s)
		s.rl.mcp = limits.NewLimiter(config.RateLimit{N: 1, Per: 24 * time.Hour}, limits.DefaultMaxKeys, s.now)
		p := wantPair(t, "refresh", app.refresh(app.signIn(t)))
		failWrites(t, s)
		wantOAuthError(t, app.refresh(p), 503, "temporarily_unavailable")
		wantOAuthError(t, app.refresh(p), 429, "temporarily_unavailable")
		for range 3 {
			wantOAuthError(t, second.exchange(second.code(t)), 503, "temporarily_unavailable")
		}
		wantOAuthError(t, second.exchange(second.code(t)), 429, "temporarily_unavailable")
		clock.add(time.Minute)
		wantOAuthError(t, postForm(s, url.Values{}), 400, "unsupported_grant_type") // the address had paid nothing
		wantOAuthError(t, postForm(s, url.Values{}), 429, "temporarily_unavailable")
	})
	t.Run("a stolen token from before a new one", func(t *testing.T) {
		s, clock := newRecordServer(t, io.Discard, func(c *config.Config) { c.RateLimitToken = small })
		app := newSignedInApp(t, s)
		stolen := app.signIn(t)
		app.newToken(t)
		clock.add(2 * time.Hour) // its hour is over too
		s.rl.mcp = limits.NewLimiter(small, limits.DefaultMaxKeys, s.now)
		for range 5 {
			if msg := wantError(t, "the stolen token", app.call(stolen, toolsList), 401, "unauthorized"); msg != mcpEndedSignIn {
				t.Errorf("%q", msg)
			}
		}
		want429(t, app.call(stolen, toolsList))
		if rec := app.send(toolsList); rec.Code != 200 {
			t.Errorf("the connection paid for the stolen token: %d", rec.Code)
		}
	})
	t.Run("the page", func(t *testing.T) {
		s, _ := newRecordServer(t, io.Discard, nil)
		s.rl.ip = limits.NewLimiter(small, limits.DefaultMaxKeys, s.now)
		for i := range 5 {
			if rec := reqFrom(s, "GET", infoPath, consentPeer, ""); rec.Code != 400 {
				t.Fatalf("request %d: %d", i+1, rec.Code)
			}
		}
		want429(t, consent(t, s, "", "allow", "x"))
		if rec := reqFrom(s, "GET", authorizePath, consentPeer, ""); rec.Code != 200 {
			t.Errorf("the page: %d", rec.Code)
		}
	})
}

// TestTokensMixedUp: a token works only for what it is, for its client and its connection.
func TestTokensMixedUp(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app, other := newSignedInApp(t, s), newSignedInApp(t, s)
	p, q := app.signIn(t), other.signIn(t)
	for name, token := range map[string]string{
		"an access token":           p.AccessToken,
		"the call token":            app.token.String(),
		"cut":                       p.RefreshToken[:163],
		"renamed access token":      "kan_or_" + p.AccessToken[7:],
		"for another connection":    p.RefreshToken[:7] + other.id + p.RefreshToken[29:],
		"for an unknown connection": p.RefreshToken[:7] + connection + p.RefreshToken[29:],
	} {
		if text := wantOAuthError(t, app.refresh(tokenPair{RefreshToken: token}), 400, "invalid_grant"); text != errBadRefresh.text {
			t.Errorf("%s: %s", name, text)
		}
	}
	stranger := &signedInApp{app.aiApp, clientIDOf(t, s, "https://a.example/cb")}
	wantOAuthError(t, stranger.refresh(p), 400, "invalid_grant")
	wantOAuthError(t, stranger.refresh(tokenPair{RefreshToken: p.AccessToken}), 400, "invalid_grant")

	for name, c := range map[string]struct{ token, message string }{
		"a refresh token":           {p.RefreshToken, mcpRefreshToken},
		"a cut refresh token":       {"kan_or_x", mcpRefreshToken},
		"renamed refresh token":     {"kan_oa_" + p.RefreshToken[7:], mcpEndedSignIn},
		"cut":                       {p.AccessToken[:131], mcpEndedSignIn},
		"for another connection":    {p.AccessToken[:7] + other.id + p.AccessToken[29:], mcpEndedSignIn},
		"for an unknown connection": {p.AccessToken[:7] + connection + p.AccessToken[29:], mcpEndedSignIn},
	} {
		rec := callWith(s, c.token, toolsList)
		if msg := wantError(t, name, rec, 401, "unauthorized"); msg != c.message || rec.Header().Get("WWW-Authenticate") != signInAgain {
			t.Errorf("%s: %q %q", name, msg, rec.Header().Get("WWW-Authenticate"))
		}
	}
	// None of that ended anything.
	app.wantWorks(t, "the app", wantPair(t, "refresh", app.refresh(p)))
	other.wantWorks(t, "the other one", wantPair(t, "refresh", other.refresh(q)))
}

// TestNobodySignedIn: a connection without a sign-in takes no token, also not one that is sealed with the
// zero key by somebody who knows the format.
func TestNobodySignedIn(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	w, err := app.token.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	p, err := newPair(k, app.id, w, 5, [32]byte{}, s.now())
	if err != nil {
		t.Fatal(err)
	}
	app.wantEnded(t, "nobody signed in", p)
}

// TestDamagedListWithAccessToken: a list that does not open is the server's problem, not the token's.
func TestDamagedListWithAccessToken(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	app := newSignedInApp(t, s)
	p := app.signIn(t)
	wantVersion(t, "a list that nobody can open", sendJSON(t, s, "PUT", aiPath, app.auth, fields{"ifVersion": 1, "list": sealed(t, 4096)}), 200, 2)
	wantError(t, "a call", app.call(p, toolsList), 500, "internal")
}

// TestTokensLeaveNoTrace: neither the log nor instance.db has a code, a verifier, a token, T or W, and the
// key of a sign-in is gone with it.
func TestTokensLeaveNoTrace(t *testing.T) {
	var log syncBuffer
	s, clock := newRecordServer(t, &log, nil)
	b := newWebBoard(t, s, "edit")
	app := newSignedInApp(t, s, b)
	w, err := app.token.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	key := func() crypto.Key {
		t.Helper()
		_, at, err := s.instance.SignedInConnection(t.Context(), app.id, s.nowMillis())
		if err != nil {
			t.Fatal(err)
		}
		return at.Key
	}
	files := func() (all []byte) {
		t.Helper()
		if err := filepath.WalkDir(s.cfg.DataDir, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			raw, err := os.ReadFile(p)
			all = append(all, raw...)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return all
	}
	log.mu.Lock()
	log.buf.Reset() // the room was named when it was made
	log.mu.Unlock()

	code := app.code(t)
	first := wantPair(t, "exchange", app.exchange(code))
	k := key()
	callTool := strings.Replace(boardCall, "get_board", "list_boards", 1)
	app.call(first, callTool)
	second := wantPair(t, "refresh", app.refresh(first))
	app.wantWorks(t, "the second pair", second)
	late := app.code(t)
	app.exchange(late, "code_verifier", strings.Repeat("a", 43))
	app.exchange("Dingo", "client_id", "Dingo", "redirect_uri", "Dingo", "code_verifier", "Dingo")
	app.exchange("Dingo", "resource", "Dingo")
	app.exchange("Dingo", "grant_type", "Dingo")
	consent(t, s, "client_id=Dingo", "allow", "kan_ai_Dingo")
	consent(t, s, authQuery(app.clientID, claudeReturn).Encode(), "allow", "kan_ai_Dingo")
	callWith(s, "kan_oa_Dingo", toolsList)
	callWith(s, "kan_or_Dingo", toolsList)
	if !bytes.Contains(files(), k[:]) {
		t.Error("the key of the sign-in is not in the file, so this test looks for the wrong thing")
	}
	clock.add(11 * time.Minute)
	wantOAuthError(t, app.refresh(first), 400, "invalid_grant")
	s.writeTokenError(httptest.NewRecorder(), httptest.NewRequest("POST", tokenPath, nil), errors.New("a problem"))

	raw := files()
	for what, secret := range map[string][]byte{"the key of the sign-in": k[:], "T": app.token[:], "W": w[:]} {
		if bytes.Contains(raw, secret) || bytes.Contains(raw, []byte(crypto.B64U(secret))) {
			t.Errorf("the files hold %s", what)
		}
	}
	texts := map[string]string{"a code": code, "a refused code": late, "the verifier": testVerifier, "the challenge": testChallenge, "the client id": app.clientID,
		"T": app.token.String()[7:], "W": crypto.B64U(w[:]), "the key": crypto.B64U(k[:])}
	for i, p := range []tokenPair{first, second} {
		texts[fmt.Sprintf("access token %d", i+1)] = p.AccessToken[40:]
		texts[fmt.Sprintf("refresh token %d", i+1)] = p.RefreshToken[40:]
	}
	for what, text := range texts {
		if bytes.Contains(raw, []byte(text)) {
			t.Errorf("the files hold %s", what)
		}
		if strings.Contains(log.String(), text) {
			t.Errorf("the log holds %s", what)
		}
	}
	for _, word := range []string{"kan_", "Dingo", app.id, "claude.ai"} {
		if strings.Contains(log.String(), word) {
			t.Errorf("the log holds %q", word)
		}
	}
	if !strings.Contains(log.String(), `"path":"/oauth/token"`) || !strings.Contains(log.String(), "no tokens given") {
		t.Error("the log has no line about the tokens, so the check proves less than it should")
	}
}

func TestStepTimes(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	st := newStepTimes(start)
	if !st.isRecent("a", 5, start.Add(stepGrace-1)) || st.isRecent("a", 5, start.Add(stepGrace)) {
		t.Error("a missing time counts as recent only in the first ten minutes")
	}
	st.note("a", 5, start.Add(time.Hour))
	if !st.isRecent("a", 5, start.Add(time.Hour+stepGrace-1)) || st.isRecent("a", 5, start.Add(time.Hour+stepGrace)) {
		t.Error("a first use is recent for ten minutes")
	}
	st.note("a", 6, start.Add(time.Hour+time.Minute))
	st.note("a", 5, start.Add(time.Hour+2*time.Minute))
	st.note("a", 6, start.Add(time.Hour+2*time.Minute))
	for step, first := range map[int64]time.Duration{5: 0, 6: time.Minute} {
		if at := start.Add(time.Hour + first + stepGrace); !st.isRecent("a", step, at.Add(-1)) || st.isRecent("a", step, at) {
			t.Errorf("step %d: another use than the first one counts", step)
		}
	}
	if st.isRecent("a", 4, start.Add(time.Hour)) {
		t.Error("the first use of another step counts")
	}
	st.stored("a", 5)
	st.note("b", 5, start.Add(3*time.Hour))
	if len(st.at) != 2 {
		t.Error("the first use of a step that the file does not have is forgotten")
	}
	st.stored("a", 6)
	st.stored("c", 6)
	st.note("b", 5, start.Add(3*time.Hour))
	if len(st.at) != 1 {
		t.Errorf("%d times are kept, want only the one that counts", len(st.at))
	}

	now := start.Add(4 * time.Hour)
	st.stored("b", 5)
	for _, c := range []struct {
		after time.Duration
		g     int64
		want  int64
		what  string
	}{
		{0, 5, 6, "the first refresh with step 5"},
		{time.Minute, 5, 6, "another one"},
		{stepGrace - 1, 6, 6, "step 6 is still new, counted from the first time it was given out"},
		{stepGrace, 6, 7, "step 6 is ten minutes old"},
		{stepGrace + time.Hour, 6, 7, "the answer with step 7 got lost, and an hour later the app tries again"},
		{stepGrace + time.Hour + time.Minute, 7, 7, "which counts as given out now"},
		{stepGrace + time.Hour + time.Minute, 90, 91, "another step"},
		{stepGrace + time.Hour + time.Minute, 91, 91, "the time belongs to the step that was given out last"},
	} {
		if got := st.after("a", c.g, now.Add(c.after)); got != c.want {
			t.Errorf("%s: %d, want %d", c.what, got, c.want)
		}
	}
	if st.isRecent("a", 91, now) {
		t.Error("a step that was given out counts as used")
	}
	st.after("b", 1, now.Add(3*time.Hour))
	if len(st.at) != 1 {
		t.Errorf("%d times are kept, want only the one that counts", len(st.at))
	}

	// The two times of a sign-in are independent of each other.
	now = now.Add(4 * time.Hour)
	later := now.Add(stepGrace)
	for _, id := range []string{"a", "c"} {
		st.after(id, 7, now)
		st.note(id, 8, now.Add(time.Minute))
		st.stored(id, 8)
	}
	st.note("b", 1, later)
	if !st.isRecent("a", 8, later) {
		t.Error("a first use is forgotten because the step was given out long ago")
	}
	if got := st.after("a", 8, later); got != 9 {
		t.Errorf("step 8 is ten minutes old, but it is followed by %d", got)
	}
	st.after("c", 7, later)
	if got := st.after("c", 8, later); got != 8 {
		t.Errorf("a step that is given out again after a long time is followed by %d at once", got)
	}
	st.forget("a")
	st.forget("c")
	st.forget("b")
	if len(st.at) != 0 {
		t.Error("the times of a sign-in that was replaced are kept")
	}
}
