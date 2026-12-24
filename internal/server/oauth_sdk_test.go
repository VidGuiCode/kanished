package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/modelcontextprotocol/go-sdk/auth"
	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"

	"github.com/VidGuiCode/kanished/internal/config"
)

// toServer is a transport that hands every request of an HTTP client to the server, without a network,
// and counts the requests for tokens by their status.
type toServer struct {
	s      *Server
	tokens map[int]int
}

func (c *toServer) RoundTrip(req *http.Request) (*http.Response, error) {
	if origin := req.URL.Scheme + "://" + req.URL.Host; origin != c.s.cfg.PublicURL {
		return nil, errors.New("a request to another server: " + origin)
	}
	in := req.Clone(req.Context())
	in.RemoteAddr, in.RequestURI = appAddress, req.URL.RequestURI()
	if in.Body == nil {
		in.Body = http.NoBody
	}
	rec := httptest.NewRecorder()
	c.s.Handler().ServeHTTP(rec, in)
	if req.URL.Path == tokenPath {
		c.tokens[rec.Code]++
	}
	res := rec.Result()
	res.Request = req
	return res, nil
}

// TestSDKClientSignsIn: a client that Kanished did not write, the one of the MCP Go SDK, finds the
// addresses, registers, signs in, renews its tokens by itself after an hour and signs in again when the
// person gave the connection a new token. Only the person at the page is played by the test.
func TestSDKClientSignsIn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// The client wants https, and it has no other clock than time.Now.
		s, _ := newRecordServer(t, io.Discard, func(c *config.Config) { c.PublicURL = "https://kanished.example" })
		s.now = time.Now
		s.steps = newStepTimes(s.now())
		app := connectApp(t, s, newWebBoard(t, s, "read"))

		web := &http.Client{Transport: &toServer{s, map[int]int{}}}
		tokens := web.Transport.(*toServer).tokens
		signIns := 0
		handler, err := auth.NewAuthorizationCodeHandler(&auth.AuthorizationCodeHandlerConfig{
			DynamicClientRegistrationConfig: &auth.DynamicClientRegistrationConfig{Metadata: &oauthex.ClientRegistrationMetadata{
				ClientName: "SDK", RedirectURIs: []string{"http://127.0.0.1:7777/callback"}, GrantTypes: []string{"authorization_code", "refresh_token"},
			}},
			RequestRefreshToken: true,
			Client:              web,
			AuthorizationCodeFetcher: func(_ context.Context, args *auth.AuthorizationArgs) (*auth.AuthorizationResult, error) {
				signIns++
				_, query, _ := strings.Cut(args.URL, "?")
				to, err := url.Parse(answered(t, consent(t, s, query, "allow", app.token.String()))["redirectTo"])
				if err != nil {
					return nil, err
				}
				q := to.Query()
				return &auth.AuthorizationResult{Code: q.Get("code"), State: q.Get("state"), Iss: q.Get("iss")}, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		client := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "sdk", Version: "1"}, nil)
		session, err := client.Connect(t.Context(), &mcpsdk.StreamableClientTransport{Endpoint: s.cfg.PublicURL + mcpPath, HTTPClient: web, OAuthHandler: handler}, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = session.Close() }()
		call := func(what string, wantSignIns, wantTokens int) {
			t.Helper()
			res, err := session.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: "list_boards"})
			if err != nil || res.IsError {
				t.Fatalf("%s: %v", what, err)
			}
			if signIns != wantSignIns || tokens[200] != wantTokens {
				t.Errorf("%s: %d sign-ins and %d pairs of tokens, want %d and %d", what, signIns, tokens[200], wantSignIns, wantTokens)
			}
		}
		call("signed in", 1, 1)
		time.Sleep(2 * time.Hour)
		call("after two hours", 1, 2)
		time.Sleep(2 * time.Hour)
		call("after four hours", 1, 3)
		app.newToken(t)
		call("after a new token", 2, 4)
	})
}
