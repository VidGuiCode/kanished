package server

import (
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/VidGuiCode/kanished/internal/httpx"
)

// OAuth for /mcp (PROTOCOL.md §12): the addresses, how an AI app finds out where to sign in, and how it
// registers. Registration stores nothing: the client id contains it (oauth_client.go). The consent of the
// person is in oauth_authorize.go, the tokens are in oauth_token.go.

const (
	oauthPrefix     = "/oauth/"
	wellKnownPrefix = "/.well-known/"
	authorizePath   = oauthPrefix + "authorize"
	infoPath        = authorizePath + "/info"
	consentPath     = oauthPrefix + "consent"
	tokenPath       = oauthPrefix + "token"
	registerPath    = oauthPrefix + "register"
	resourcePath    = wellKnownPrefix + "oauth-protected-resource"
	authServerPath  = wellKnownPrefix + "oauth-authorization-server"
	// registerBodyLimit is the body limit of POST /oauth/register.
	registerBodyLimit = 16 << 10
)

// The grant and response types of every client. Metadata and registration must name the same ones.
var (
	oauthGrantTypes    = []string{"authorization_code", "refresh_token"}
	oauthResponseTypes = []string{"code"}
)

// isOAuthPath reports whether handleOAuth answers a path.
func isOAuthPath(p string) bool {
	return strings.HasPrefix(p, oauthPrefix) || strings.HasPrefix(p, wellKnownPrefix)
}

// handleOAuth answers every request under /oauth/ and /.well-known/. What does not exist there is a JSON
// 404 and never the web app: an AI app tries several addresses to find out how to sign in, and a page
// with status 200 looks like an answer to it.
func (s *Server) handleOAuth(w http.ResponseWriter, r *http.Request) {
	methods := []string{http.MethodGet, http.MethodHead}
	var handle http.HandlerFunc
	switch r.URL.Path {
	case resourcePath, resourcePath + mcpPath:
		handle = s.handleResourceMetadata
	case authServerPath:
		handle = s.handleAuthServerMetadata
	case authorizePath:
		handle = s.serveAuthorizePage
	case infoPath:
		handle = s.handleAuthorizeInfo
	case registerPath:
		methods, handle = []string{http.MethodPost}, s.handleRegister
	case consentPath:
		methods, handle = []string{http.MethodPost}, s.handleConsent
	case tokenPath:
		methods, handle = []string{http.MethodPost}, s.handleToken
	default:
		httpx.WriteError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if !slices.Contains(methods, r.Method) {
		w.Header().Set("Allow", strings.Join(methods, ", "))
		httpx.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "This address does not take this kind of request.")
		return
	}
	handle(w, r)
}

// serveAuthorizePage serves the web app for the consent page. An AI app can open that page in a pop-up and
// wait for it. With "same-origin" the pop-up would lose the page that opened it for good, and the app might
// never hear that the sign-in is done.
func (s *Server) serveAuthorizePage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cross-Origin-Opener-Policy", "unsafe-none")
	s.serveWeb(w, r)
}

// closeAfterSecret ends the connection after every answer to a request with a token or a code in its body,
// also after an error: net/http keeps the buffers of an open connection, and with them what was sent.
func closeAfterSecret(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == consentPath || r.URL.Path == tokenPath {
			w.Header().Set("Connection", "close")
		}
		next.ServeHTTP(w, r)
	})
}

// resourceMetadata says which server gives access to /mcp (RFC 9728).
type resourceMetadata struct {
	Resource             string   `json:"resource"`
	AuthorizationServers []string `json:"authorization_servers"`
	BearerMethods        []string `json:"bearer_methods_supported"`
	ResourceName         string   `json:"resource_name"`
}

// authServerMetadata names the addresses of the sign-in (RFC 8414).
type authServerMetadata struct {
	Issuer                string   `json:"issuer"`
	AuthorizationEndpoint string   `json:"authorization_endpoint"`
	TokenEndpoint         string   `json:"token_endpoint"`
	RegistrationEndpoint  string   `json:"registration_endpoint"`
	ResponseTypes         []string `json:"response_types_supported"`
	GrantTypes            []string `json:"grant_types_supported"`
	ChallengeMethods      []string `json:"code_challenge_methods_supported"`
	TokenAuthMethods      []string `json:"token_endpoint_auth_methods_supported"`
	IssParameter          bool     `json:"authorization_response_iss_parameter_supported"`
}

func (s *Server) handleResourceMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.publicOrigin(r)
	writeMetadata(w, resourceMetadata{
		Resource:             origin + mcpPath,
		AuthorizationServers: []string{origin},
		BearerMethods:        []string{"header"},
		ResourceName:         "Kanished",
	})
}

func (s *Server) handleAuthServerMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.publicOrigin(r)
	writeMetadata(w, authServerMetadata{
		Issuer:                origin,
		AuthorizationEndpoint: origin + authorizePath,
		TokenEndpoint:         origin + tokenPath,
		RegistrationEndpoint:  origin + registerPath,
		ResponseTypes:         oauthResponseTypes,
		GrantTypes:            oauthGrantTypes,
		ChallengeMethods:      []string{"S256"},
		TokenAuthMethods:      []string{"none"},
		IssParameter:          true,
	})
}

func writeMetadata(w http.ResponseWriter, v any) {
	w.Header().Set("Cache-Control", "max-age=300")
	httpx.WriteJSON(w, http.StatusOK, v)
}

// registration is the answer to POST /oauth/register (RFC 7591).
type registration struct {
	ClientID        string   `json:"client_id"`
	IssuedAt        int64    `json:"client_id_issued_at"` // seconds
	ClientName      string   `json:"client_name"`
	RedirectURIs    []string `json:"redirect_uris"`
	TokenAuthMethod string   `json:"token_endpoint_auth_method"`
	GrantTypes      []string `json:"grant_types"`
	ResponseTypes   []string `json:"response_types"`
}

// handleRegister registers an AI app: it checks the request and answers with a client id that contains
// it. Errors name the place of an address, never the address.
func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	const badMetadata = "invalid_client_metadata"
	upload := limitBody(w, r, registerBodyLimit)
	body, err := io.ReadAll(upload)
	if upload.arrived() {
		writeOAuthLimited(w, 5*time.Second) // no memory for the body, as in writeBusy
		return
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeOAuthError(w, http.StatusBadRequest, badMetadata, "The request is too large.")
		return
	}
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, badMetadata, "The request did not arrive completely.")
		return
	}
	// Unknown fields are ignored, as RFC 7591 asks for.
	var req struct {
		RedirectURIs []string `json:"redirect_uris"`
		ClientName   string   `json:"client_name"`
	}
	if err := jsonv2.Unmarshal(body, &req); err != nil {
		writeOAuthError(w, http.StatusBadRequest, badMetadata, "The request must be a JSON object with redirect_uris, a list of texts, and client_name, a text.")
		return
	}
	if req.RedirectURIs == nil {
		writeOAuthError(w, http.StatusBadRequest, badMetadata, "redirect_uris is missing.")
		return
	}
	if problem := checkReturnAddresses(req.RedirectURIs); problem != "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", problem)
		return
	}
	client := oauthClient{RedirectURIs: req.RedirectURIs, Name: cleanClientName(req.ClientName)}
	id, err := client.id()
	if err != nil {
		s.log.Error("oauth: make a client id", "error", err)
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "The server could not register the app.")
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, registration{
		ClientID:        id,
		IssuedAt:        s.now().Unix(),
		ClientName:      client.Name,
		RedirectURIs:    client.RedirectURIs,
		TokenAuthMethod: "none",
		GrantTypes:      oauthGrantTypes,
		ResponseTypes:   oauthResponseTypes,
	})
}

// writeOAuthError writes an error in the format that OAuth clients read (RFC 6749 §5.2). The rule at
// httpx.WriteError counts for description too.
func writeOAuthError(w http.ResponseWriter, status int, code, description string) {
	httpx.WriteJSON(w, status, map[string]string{"error": code, "error_description": description})
}

// writeOAuthLimited writes 429 with Retry-After for an address that OAuth clients call by themselves.
func writeOAuthLimited(w http.ResponseWriter, retry time.Duration) {
	secs := waitSeconds(retry)
	w.Header().Set("Retry-After", fmt.Sprint(secs))
	writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", fmt.Sprintf("Too many requests. Try again in %d seconds.", secs))
}
