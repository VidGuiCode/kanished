package server

import (
	"bytes"
	"crypto/sha256"
	jsonv2 "encoding/json/v2"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/store"
)

// The two endpoints of the consent page (PROTOCOL.md §12). An AI app sends the person's browser to the
// page with a request in the query. The page asks info what the request says, and sends consent what the
// person decided.

const (
	// consentBodyLimit is the body limit of POST /oauth/consent.
	consentBodyLimit = 16 << 10
	maxStateLen      = 2000
)

// What the person reads when a request must not lead anywhere, and when a token cannot be used.
const (
	badLinkApp      = "This sign-in link is not valid: the app is not registered. Start the connection again from your AI app."
	badLinkAddress  = "This sign-in link is not valid: the return address does not match. Start the connection again from your AI app."
	badLinkQuery    = "This sign-in link is not valid. Start the connection again from your AI app."
	consentNoToken  = "This is not the token of an AI connection."
	consentLocal    = "This is a token for the kanished program on a computer. An AI app that signs in needs an AI connection."
	consentRetired  = "Tokens that begin with kan_web_ are not used any more. Make a new AI connection."
	consentUnknown  = "This AI connection is not on this server any more. Start the connection again from your AI app."
	consentUnopened = "This AI connection cannot be opened. Start the connection again from your AI app."
)

var codeChallenge = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// authRequest is an authorization request whose app and return address are good. When something else is
// wrong with it, errorCode and errorText say what, and the app is told so at its return address.
type authRequest struct {
	clientName           string
	clientHash           [32]byte // SHA-256 of the client id
	returnAddress        string
	challenge            string
	state                string
	issuer               string
	errorCode, errorText string
}

// readAuthRequest checks the query of an authorization request. fatal is what to tell the person when the
// app or the return address is not a registered one: then nobody is sent there.
func (s *Server) readAuthRequest(r *http.Request, query string) (req authRequest, fatal string) {
	q, err := url.ParseQuery(query)
	if err != nil || len(q["client_id"]) > 1 || len(q["redirect_uri"]) > 1 {
		return authRequest{}, badLinkQuery
	}
	client, ok := parseClientID(q.Get("client_id"))
	if !ok {
		return authRequest{}, badLinkApp
	}
	address, ok := client.returnAddress(q.Get("redirect_uri"))
	if !ok {
		return authRequest{}, badLinkAddress
	}
	req = authRequest{
		clientName:    client.Name,
		clientHash:    sha256.Sum256([]byte(q.Get("client_id"))),
		returnAddress: address,
		challenge:     q.Get("code_challenge"),
		state:         q.Get("state"),
		issuer:        s.publicOrigin(r),
	}
	switch {
	case repeated(q, "response_type", "code_challenge", "code_challenge_method", "state"):
		req.errorCode, req.errorText = "invalid_request", "a parameter is there more than once"
	case q.Get("response_type") != "code":
		req.errorCode, req.errorText = "unsupported_response_type", "response_type must be code"
	case !codeChallenge.MatchString(req.challenge):
		req.errorCode, req.errorText = "invalid_request", "code_challenge is required (PKCE S256)"
	case q.Get("code_challenge_method") != "S256":
		req.errorCode, req.errorText = "invalid_request", "code_challenge_method must be S256"
	case !s.isResource(r, q["resource"]):
		req.errorCode, req.errorText = "invalid_target", "resource must be the address of this server's /mcp"
	case len(req.state) > maxStateLen:
		req.errorCode, req.errorText = "invalid_request", "state is too long"
	}
	return req, ""
}

// repeated reports whether one of the parameters is there more than once.
func repeated(q url.Values, names ...string) bool {
	return slices.ContainsFunc(names, func(name string) bool { return len(q[name]) > 1 })
}

// isResource reports whether every resource parameter (RFC 8707) names /mcp of this server. Without one
// the request is for it anyway.
func (s *Server) isResource(r *http.Request, values []string) bool {
	return !slices.ContainsFunc(values, func(v string) bool {
		return v != "" && strings.TrimSuffix(v, "/") != s.publicOrigin(r)+mcpPath
	})
}

// returnAddress returns where the answer to a request goes: the address of the request when it is a
// registered one, or the only registered one when the request names none.
func (c oauthClient) returnAddress(requested string) (address string, ok bool) {
	if requested == "" {
		return c.RedirectURIs[0], len(c.RedirectURIs) == 1
	}
	return requested, slices.ContainsFunc(c.RedirectURIs, func(registered string) bool {
		return requested == registered || sameLoopback(registered, requested)
	})
}

// sameLoopback reports whether two addresses on the person's own device differ only in the port: a program
// there takes another free port every time (RFC 8252 §7.3).
func sameLoopback(registered, requested string) bool {
	if checkReturnAddress(requested) != "" { // the port, above all
		return false
	}
	a, errA := url.Parse(registered)
	b, errB := url.Parse(requested)
	if errA != nil || errB != nil || a.Scheme != "http" || b.Scheme != "http" || !isLoopbackHost(a.Hostname()) {
		return false
	}
	host := strings.TrimSuffix(a.Host, ":"+a.Port())
	if b.Port() != "" {
		host += ":" + b.Port()
	}
	return strings.Replace(registered, "//"+a.Host, "//"+host, 1) == requested
}

// answer returns the return address with the parameters name, value, … and with state and iss (RFC 9207).
// The query that the app registered stays as it is, byte for byte.
func (a authRequest) answer(params ...string) string {
	if a.state != "" {
		params = append(params, "state", a.state)
	}
	params = append(params, "iss", a.issuer)
	var b strings.Builder
	b.WriteString(a.returnAddress)
	_, query, found := strings.Cut(a.returnAddress, "?")
	switch {
	case !found:
		b.WriteByte('?')
	case query != "":
		b.WriteByte('&')
	}
	for i := 0; i < len(params); i += 2 {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(params[i] + "=" + url.QueryEscape(params[i+1]))
	}
	return b.String()
}

// writeRefused answers the page when it cannot go on with the request. ok is true when it can.
func (a authRequest) writeRefused(w http.ResponseWriter, fatal string) (ok bool) {
	switch {
	case fatal != "":
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", fatal)
	case a.errorCode != "":
		httpx.WriteJSON(w, http.StatusOK, map[string]string{
			"redirectUri": a.returnAddress,
			"redirectTo":  a.answer("error", a.errorCode, "error_description", a.errorText),
		})
	default:
		return true
	}
	return false
}

// handleAuthorizeInfo answers GET /oauth/authorize/info with the query of the page: who asks, and where
// the answer goes.
func (s *Server) handleAuthorizeInfo(w http.ResponseWriter, r *http.Request) {
	req, fatal := s.readAuthRequest(r, r.URL.RawQuery)
	if req.writeRefused(w, fatal) {
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"clientName": req.clientName, "redirectUri": req.returnAddress})
	}
}

// handleConsent answers POST /oauth/consent: the person's decision, with the call token T of the AI
// connection that the app gets. T is in memory only while this runs.
func (s *Server) handleConsent(w http.ResponseWriter, r *http.Request) {
	if s.fromAnotherSite(r) {
		httpx.WriteError(w, http.StatusForbidden, "forbidden", "This request came from another website.")
		return
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		httpx.WriteError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
		return
	}
	decision, ok := readDecision(w, r)
	if !ok {
		return
	}
	req, fatal := s.readAuthRequest(r, decision.Query)
	if !req.writeRefused(w, fatal) {
		return
	}
	params := []string{"error", "access_denied"}
	if decision.Decision == "allow" {
		code, ok := s.allow(w, r, req, decision.Token)
		if !ok {
			return
		}
		params = []string{"code", code}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"redirectTo": req.answer(params...)})
}

// decision is the body of POST /oauth/consent.
type decision struct {
	Query    string `json:"query"`    // of the page, without "?"
	Decision string `json:"decision"` // allow or deny
	Token    string `json:"token"`    // T, for allow
}

// readDecision reads the body. It writes the error response itself.
func readDecision(w http.ResponseWriter, r *http.Request) (d decision, ok bool) {
	if isCompressed(r) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", compressedBody)
		return d, false
	}
	body, err := readSecret(w, r, consentBodyLimit)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.Is(err, errBusy):
		writeBusy(w)
		return d, false
	case errors.As(err, &tooLarge):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body is too large")
		return d, false
	case err != nil:
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "The request did not arrive completely.")
		return d, false
	}
	err = jsonv2.Unmarshal(body, &d, jsonv2.RejectUnknownMembers(true))
	clear(body)
	if err != nil || d.Decision != "allow" && d.Decision != "deny" {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "The request must be a JSON object with query, decision (allow or deny) and token.")
		return d, false
	}
	return d, true
}

// allow checks the call token of an AI connection and keeps a code for the app. It writes the error
// response itself. The check is no use of the connection.
func (s *Server) allow(w http.ResponseWriter, r *http.Request, req authRequest, text string) (code string, ok bool) {
	refuse := func(message string) (string, bool) {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", message)
		return "", false
	}
	switch {
	case strings.HasPrefix(text, "kan_local_"):
		return refuse(consentLocal)
	case strings.HasPrefix(text, "kan_web_"):
		return refuse(consentRetired)
	}
	token, err := crypto.ParseAIToken(text)
	defer clear(token[:])
	if err != nil {
		return refuse(consentNoToken)
	}
	if s.instance == nil {
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", recordsUnavailableMessage)
		return "", false
	}
	if err := s.instance.SignInReady(); err != nil { // the app could not exchange its code
		s.writeRecordError(w, aiConnectionRoute, err)
		return "", false
	}
	rec, err := s.instance.AIConnection(r.Context(), token.Hash(), s.nowMillis())
	if errors.Is(err, store.ErrRecordNotFound) {
		return refuse(consentUnknown)
	}
	if err != nil {
		s.writeRecordError(w, aiConnectionRoute, err)
		return "", false
	}
	wrapKey, err := token.WrapKey()
	defer clear(wrapKey[:])
	if err != nil || !opensList(wrapKey, rec.ConnectionID, rec.Wrapped) {
		return refuse(consentUnopened)
	}
	code, err = s.codes.put(pendingCode{
		connectionID: rec.ConnectionID, wrapKey: wrapKey, clientHash: req.clientHash,
		returnAddress: req.returnAddress, challenge: req.challenge, made: s.now(),
	})
	if err != nil {
		s.log.Error("oauth: make a code", "error", err)
		httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
		return "", false
	}
	return code, true
}

// opensList reports whether a wrap key W opens the wrapped list key of a connection. A new call token has
// another W, so this also ends everything that was made with an earlier one.
func opensList(wrapKey crypto.Key, connectionID, wrapped string) bool {
	listKey, err := crypto.OpenListKey(wrapKey, connectionID, crypto.PurposeAIKey, wrapped)
	clear(listKey[:])
	return err == nil
}

// fromAnotherSite reports whether a browser sends a request from a page of another website. A proxy can
// change the Host header, so the public origin counts as this site too.
func (s *Server) fromAnotherSite(r *http.Request) bool {
	return http.NewCrossOriginProtection().Check(r) != nil && r.Header.Get("Origin") != s.publicOrigin(r)
}

// readSecret reads a small body that holds secrets into one piece of memory, which the caller wipes.
// Without memory for it → errBusy.
func readSecret(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, error) {
	upload := limitBody(w, r, limit)
	buf := bytes.NewBuffer(make([]byte, 0, limit+bytes.MinRead)) // never grows, which would leave a copy
	_, err := buf.ReadFrom(upload)
	if upload.arrived() {
		err = errBusy
	}
	if err != nil {
		clear(buf.Bytes())
		return nil, err
	}
	return buf.Bytes(), nil
}
