package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/store"
)

// POST /oauth/token (PROTOCOL.md §12) gives an AI app its tokens. There is one sign-in for every AI
// connection, and the file holds only its key K and its step g. A pair of tokens has the step n: the
// exchange gives n = g, a refresh gives the next step, but refreshes that follow each other quickly all give
// the same one. All pairs of one step are worth the same, so parallel refreshes and answers that got lost need
// no rule of their own. A token of a step that was left behind is a copy, and it ends the sign-in.

const (
	// tokenFormLimit is the body limit of POST /oauth/token.
	tokenFormLimit = 16 << 10
	// accessLife is how long an access token works.
	accessLife = time.Hour
	// clockBack is how far the clock of the server may go back after a token was made. The time service of a
	// machine sets it back a little now and then, and some apps ask the person to sign in again when a token
	// that they just got is refused.
	clockBack = 5 * time.Minute
	// stepGrace is how long the refresh token before the newest one still works after the newest step was
	// first used: several parts of an app can hold the pair, and not all learn of the new one at once. A step
	// that was given out less than this ago has no next one yet, so no part is ever two steps behind the others.
	stepGrace = 10 * time.Minute
)

// codeVerifier is the form that RFC 7636 §4.1 gives the secret behind a code challenge.
var codeVerifier = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)

// tokenPair is the answer to a good request.
type tokenPair struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"` // seconds
	RefreshToken string `json:"refresh_token"`
}

// tokenError is a definite no to a request for tokens. An app throws its sign-in away at invalid_grant, so
// that code never stands for a problem of the server.
type tokenError struct {
	code, text string
	charged    bool // to the budget of the connection, so not to that of the address
}

func (e *tokenError) Error() string { return e.text }

// budgetError is a request over the budget of its connection.
type budgetError struct{ retry time.Duration }

func (e *budgetError) Error() string { return "the budget of the connection is used up" }

var (
	errBadCode    = &tokenError{code: "invalid_grant", text: "The code is not known, was used already or is older than 60 seconds."}
	errBadRefresh = &tokenError{code: "invalid_grant", text: "The refresh token is not valid. The person has to connect the app again."}
	errOldRefresh = &tokenError{code: "invalid_grant", charged: true, text: "This refresh token was replaced by a newer one, so the sign-in was ended. The person has to connect the app again."}
	// errUnusedConnection: the connection is over its 90 days but still in the file. The clock can be wrong,
	// so this is no definite answer.
	errUnusedConnection = errors.New("the AI connection is over its time")
	errNoInstance       = errors.New("there is no instance.db")
)

// grantError is a refused code or token of a connection that is charged already.
func grantError(code, text string) error { return &tokenError{code: code, text: text, charged: true} }

// handleToken answers POST /oauth/token.
func (s *Server) handleToken(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Pragma", "no-cache") // RFC 6749 §5.1 wants it beside Cache-Control: no-store
	form, err := readForm(w, r)
	if errors.Is(err, errBusy) {
		writeOAuthLimited(w, 5*time.Second) // as in writeBusy
		return
	}
	var pair tokenPair
	if err == nil {
		pair, err = s.givePair(r, form)
	}
	if err != nil {
		s.writeTokenError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, pair)
}

// readForm reads the parameters of the request, each at most once. Those of the address do not count.
func readForm(w http.ResponseWriter, r *http.Request) (url.Values, error) {
	bad := func(text string) error { return &tokenError{code: "invalid_request", text: text} }
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
		return nil, bad("Content-Type must be application/x-www-form-urlencoded.")
	}
	if isCompressed(r) {
		return nil, bad(compressedBody)
	}
	body, err := readSecret(w, r, tokenFormLimit)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.Is(err, errBusy):
		return nil, err
	case errors.As(err, &tooLarge):
		return nil, bad("The request is too large.")
	case err != nil:
		return nil, bad("The request did not arrive completely.")
	}
	form, err := url.ParseQuery(string(body))
	clear(body)
	if err != nil {
		return nil, bad("The request cannot be read.")
	}
	if repeated(form, "grant_type", "code", "redirect_uri", "client_id", "code_verifier", "refresh_token") {
		return nil, bad("A parameter is there more than once.")
	}
	return form, nil
}

// givePair checks what an app brings and returns its new tokens.
func (s *Server) givePair(r *http.Request, form url.Values) (tokenPair, error) {
	grant := form.Get("grant_type")
	brought := map[string]string{"authorization_code": "code", "refresh_token": "refresh_token"}[grant]
	switch {
	case brought == "":
		return tokenPair{}, &tokenError{code: "unsupported_grant_type", text: "grant_type must be authorization_code or refresh_token."}
	case form.Get("client_id") == "":
		return tokenPair{}, &tokenError{code: "invalid_request", text: "client_id is missing."}
	case form.Get(brought) == "": // a mistake of the app, and no reason to throw its sign-in away
		return tokenPair{}, &tokenError{code: "invalid_request", text: brought + " is missing."}
	case !s.isResource(r, form["resource"]):
		return tokenPair{}, &tokenError{code: "invalid_target", text: "resource must be the address of this server's /mcp."}
	case grant == "refresh_token":
		return s.refreshPair(r, form)
	}
	return s.exchangeCode(r, form)
}

// writeTokenError answers a request that gets no tokens. A definite no is charged to the address, unless
// the connection paid for it. A problem of the server is never charged to the address.
func (s *Server) writeTokenError(w http.ResponseWriter, r *http.Request, err error) {
	var refused *tokenError
	var over *budgetError
	switch {
	case errors.As(err, &refused):
		if !refused.charged {
			if ok, retry := s.rl.mcp.Allow(s.clientKey(r)); !ok {
				writeOAuthLimited(w, retry)
				return
			}
		}
		writeOAuthError(w, http.StatusBadRequest, refused.code, refused.text)
	case errors.As(err, &over):
		writeOAuthLimited(w, over.retry)
	default:
		// The log has the state of instance.db since the start. Strangers cannot fill it with lines about that,
		// or about requests that they broke off.
		known := errors.Is(err, errNoInstance) || errors.Is(err, store.ErrInstanceOld) || errors.Is(err, store.ErrClosed)
		if !known && !errors.Is(err, errUnusedConnection) && r.Context().Err() == nil {
			s.log.Error("oauth: no tokens given", "error", err)
		}
		writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "The server cannot do this right now. Try again later.")
	}
}

// chargeSignIn charges a request with a real code or refresh token.
func (s *Server) chargeSignIn(connectionID string) error {
	if ok, retry := s.rl.token.Allow("oauth:" + connectionID); !ok {
		return &budgetError{retry}
	}
	return nil
}

// exchangeCode gives the app that brings the code of a consent the first pair of a new sign-in. An earlier
// sign-in of the connection ends. The code is used up whatever happens after take.
func (s *Server) exchangeCode(r *http.Request, form url.Values) (tokenPair, error) {
	if s.instance == nil {
		return tokenPair{}, errNoInstance
	}
	if err := s.instance.SignInReady(); err != nil {
		return tokenPair{}, err
	}
	p, ok := s.codes.take(form.Get("code"), s.now())
	defer clear(p.wrapKey[:])
	if !ok {
		return tokenPair{}, errBadCode
	}
	if err := s.chargeSignIn(p.connectionID); err != nil {
		return tokenPair{}, err
	}
	verifier := form.Get("code_verifier")
	sum := sha256.Sum256([]byte(verifier))
	switch address := form.Get("redirect_uri"); {
	case sha256.Sum256([]byte(form.Get("client_id"))) != p.clientHash:
		return tokenPair{}, grantError("invalid_grant", "The code belongs to another client_id.")
	case address != "" && address != p.returnAddress:
		return tokenPair{}, grantError("invalid_grant", "redirect_uri is not the one of the authorization request.")
	case !codeVerifier.MatchString(verifier):
		return tokenPair{}, grantError("invalid_request", "code_verifier must have 43 to 128 characters of A-Z, a-z, 0-9, -, ., _ and ~.")
	case subtle.ConstantTimeCompare([]byte(crypto.B64U(sum[:])), []byte(p.challenge)) != 1:
		return tokenPair{}, grantError("invalid_grant", "code_verifier does not match the code_challenge.")
	}
	var at store.SignIn
	defer clear(at.Key[:])
	var err error
	if at.Key, err = crypto.NewKey(); err != nil {
		return tokenPair{}, err
	}
	if at.Step, err = crypto.NewSignInStep(); err != nil {
		return tokenPair{}, err
	}
	pair, err := newPair(at.Key, p.connectionID, p.wrapKey, at.Step, p.clientHash, s.now())
	if err != nil {
		return tokenPair{}, err
	}
	err = s.instance.ChangeSignIn(r.Context(), p.connectionID, s.nowMillis(), func(c store.SignInState) (store.SignIn, error) {
		// The person can have ended the connection, or given it another token, since the consent.
		if !opensList(p.wrapKey, p.connectionID, c.Wrapped) {
			return store.SignIn{}, store.ErrRecordNotFound
		}
		if c.Expired {
			return store.SignIn{}, errUnusedConnection
		}
		return at, nil
	})
	if errors.Is(err, store.ErrRecordNotFound) {
		return tokenPair{}, grantError("invalid_grant", "The AI connection was ended or got a new token. The person has to connect the app again.")
	}
	if err != nil {
		return tokenPair{}, err
	}
	s.steps.forget(p.connectionID)
	return pair, nil
}

// refreshPair gives an app the newest pair for the one it brings. It is no use of the connection. When the step
// before was used already, which is the normal case, nothing is written.
func (s *Server) refreshPair(r *http.Request, form url.Values) (tokenPair, error) {
	token, err := crypto.ParseRefreshToken(form.Get("refresh_token"))
	if err != nil {
		return tokenPair{}, errBadRefresh
	}
	if s.instance == nil {
		return tokenPair{}, errNoInstance
	}
	var pair tokenPair
	var step int64 // that the file has after the change
	old := false
	err = s.instance.ChangeSignIn(r.Context(), token.ConnectionID, s.nowMillis(), func(c store.SignInState) (store.SignIn, error) {
		held, err := crypto.OpenRefreshToken(c.Key, token)
		defer clear(held.WrapKey[:])
		if err != nil || held.Client != sha256.Sum256([]byte(form.Get("client_id"))) || !opensList(held.WrapKey, token.ConnectionID, c.Wrapped) {
			return store.SignIn{}, errBadRefresh
		}
		if err := s.chargeSignIn(token.ConnectionID); err != nil {
			return store.SignIn{}, err
		}
		if c.Expired {
			return store.SignIn{}, errUnusedConnection
		}
		next, now := c.SignIn, s.now()
		switch {
		case held.Step > c.Step:
			// Before the commit: a request that sees the new step must also find its time.
			s.steps.note(token.ConnectionID, held.Step, now)
			next.Step = held.Step
		case held.Step == c.Step, held.Step == c.Step-1 && s.steps.isRecent(token.ConnectionID, c.Step, now):
		default:
			old = true
			return store.SignIn{}, nil
		}
		step = next.Step
		give := step // a part that is one step behind catches up with the others
		if held.Step == step {
			give = s.steps.after(token.ConnectionID, step, now)
		}
		pair, err = newPair(c.Key, token.ConnectionID, held.WrapKey, give, held.Client, now)
		return next, err
	})
	switch {
	case old:
		if err != nil { // the next old copy tries it again
			s.log.Error("oauth: an old refresh token was used, but the sign-in could not be ended", "error", err)
		}
		return tokenPair{}, errOldRefresh
	case errors.Is(err, store.ErrRecordNotFound):
		return tokenPair{}, errBadRefresh
	case err != nil:
		return tokenPair{}, err
	}
	s.steps.stored(token.ConnectionID, step)
	return pair, nil
}

// newPair makes the two tokens of a step.
func newPair(signInKey crypto.Key, connectionID string, wrapKey crypto.Key, step int64, clientHash [32]byte, now time.Time) (tokenPair, error) {
	defer clear(signInKey[:])
	defer clear(wrapKey[:])
	access, err := crypto.AccessToken{WrapKey: wrapKey, Step: step, Expires: now.Add(accessLife).UnixMilli()}.Seal(signInKey, connectionID)
	if err != nil {
		return tokenPair{}, err
	}
	refresh, err := crypto.RefreshToken{WrapKey: wrapKey, Step: step, Client: clientHash}.Seal(signInKey, connectionID)
	if err != nil {
		return tokenPair{}, err
	}
	return tokenPair{AccessToken: access, TokenType: "Bearer", ExpiresIn: int(accessLife / time.Second), RefreshToken: refresh}, nil
}

// stepTimes remembers the times of the newest steps, in memory only. A step can be used before the file has
// it: on a full disk the file stays a step behind for as long as nothing can be written. So a first use belongs
// to its step, and it is known for the step in the file and for the next one.
type stepTimes struct {
	since time.Time // when the server started
	mu    sync.Mutex
	at    map[string]*stepTime // by connection id
}

// stepTime is what is known of the sign-in at one connection.
type stepTime struct {
	used    [2]firstUse // of the step that came last and of the one before
	given   int64       // the step of the last pair that went a step ahead
	givenAt time.Time   // when that step was given out
}

// firstUse is when a step was first used. The zero value means that it is not known.
type firstUse struct {
	step   int64
	at     time.Time
	stored bool // the file has the step
}

func newStepTimes(now time.Time) *stepTimes {
	return &stepTimes{since: now, at: map[string]*stepTime{}}
}

// of returns what is known of a sign-in, to be changed, and forgets the times that do not count any more. The
// first use of a step that is not in the file yet still counts when the file gets it. The caller holds mu.
func (t *stepTimes) of(connectionID string, now time.Time) *stepTime {
	for id, s := range t.at {
		last := s.used[0]
		if now.Sub(last.at) >= stepGrace && now.Sub(s.givenAt) >= stepGrace && (last.stored || last == firstUse{}) {
			delete(t.at, id)
		}
	}
	s := t.at[connectionID]
	if s == nil {
		s = &stepTime{}
		t.at[connectionID] = s
	}
	return s
}

// forget drops the times of a sign-in that another one replaced.
func (t *stepTimes) forget(connectionID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.at, connectionID)
}

// note remembers the first use of a step. A later one changes nothing: when the file cannot store the step,
// every use looks like the first.
func (t *stepTimes) note(connectionID string, step int64, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.of(connectionID, now)
	if s.used[0].step != step && s.used[1].step != step {
		s.used = [2]firstUse{{step: step, at: now}, s.used[0]}
	}
}

// stored says that the file has a step, so its first use can be forgotten after stepGrace.
func (t *stepTimes) stored(connectionID string, step int64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if s := t.at[connectionID]; s != nil && s.used[0].step == step {
		s.used[0].stored = true
	}
}

// isRecent reports whether step, the one that the file has, was first used less than stepGrace ago. Shortly
// after the start nobody knows, so then it counts as recent.
func (t *stepTimes) isRecent(connectionID string, step int64, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	used := t.since
	if s := t.at[connectionID]; s != nil {
		for _, u := range s.used {
			if u.step == step {
				used = u.at
			}
		}
	}
	return now.Sub(used) < stepGrace
}

// after returns the step of the pair that follows the newest step g: g + 1, or g again when g was given out
// less than stepGrace ago. The time counts from there and not from the first use of g: a pair can lie unused
// for hours, and the token that is spent then must become an old one like any other.
func (t *stepTimes) after(connectionID string, g int64, now time.Time) int64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.of(connectionID, now)
	recent := now.Sub(s.givenAt) < stepGrace
	if recent && s.given == g {
		return g
	}
	if !recent || s.given != g+1 {
		s.given, s.givenAt = g+1, now
	}
	return g + 1
}
