package e2e

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"testing"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/ailist"
	"github.com/VidGuiCode/kanished/internal/crypto"
)

const aiPath = "/api/v1/ai-connection"

// connection is an AI connection as the browser of its person has it (PROTOCOL.md §9.2).
type connection struct {
	in     *instance
	id     string
	manage crypto.ManageSecret
	token  crypto.AIToken
}

// connect makes an AI connection with these boards. home proves that the person owns a board here.
func connect(t *testing.T, in *instance, home *board, boards ...ailist.Board) *connection {
	t.Helper()
	c := &connection{in: in, id: newID(t, 16)}
	copy(c.manage[:], newSecret(t))
	in.hide("the manage secret", c.manage[:])
	body := c.newToken(t, boards)
	body["room"], body["roomSecret"], body["connectionId"] = home.id, home.as("owner"), c.id
	in.send(t, "POST", aiPath, c.auth(t), body).into(t, 201, nil)
	return c
}

// newToken makes a token and a list key, and returns what the server gets of them.
func (c *connection) newToken(t *testing.T, boards []ailist.Board) fields {
	t.Helper()
	var err error
	if c.token, err = crypto.NewAIToken(); err != nil {
		t.Fatal(err)
	}
	wrap, err := c.token.WrapKey()
	if err != nil {
		t.Fatal(err)
	}
	listKey, owner := newKey(t), c.ownerKey(t)
	c.in.hide("the owner key of the list", owner[:])
	c.in.hide("the token of an AI app", c.token[:])
	c.in.hide("the wrap key", wrap[:])
	c.in.hide("the list key", listKey[:])
	seal := func(k crypto.Key, purpose string) string {
		blob, err := crypto.SealListKey(k, c.id, purpose, listKey)
		if err != nil {
			t.Fatal(err)
		}
		return blob
	}
	return fields{"tokenHash": c.token.Hash(), "wrapped": seal(wrap, crypto.PurposeAIKey), "mine": seal(owner, crypto.PurposeAIOwnerKey),
		"list": c.sealList(t, listKey, boards)}
}

// replaceToken gives a connection that was never changed a new token.
func (c *connection) replaceToken(t *testing.T, boards ...ailist.Board) {
	t.Helper()
	body := c.newToken(t, boards)
	body["ifVersion"] = 1
	c.in.send(t, "POST", aiPath+"/token", c.auth(t), body).into(t, 200, nil)
}

func (c *connection) auth(t *testing.T) string {
	t.Helper()
	auth, err := c.manage.Auth()
	if err != nil {
		t.Fatal(err)
	}
	c.in.hide("the bearer of the list", auth)
	return crypto.B64U(auth)
}

func (c *connection) ownerKey(t *testing.T) crypto.Key {
	t.Helper()
	k, err := c.manage.OwnerKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func (c *connection) sealList(t *testing.T, listKey crypto.Key, boards []ailist.Board) string {
	t.Helper()
	blob, err := ailist.Seal(listKey, c.id, ailist.List{Boards: boards})
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

// setBoards replaces the list, as the person's browser does: it reads the record and opens it first.
func (c *connection) setBoards(t *testing.T, boards ...ailist.Board) {
	t.Helper()
	var record struct {
		ConnectionID, Mine string
		Version            int
	}
	c.in.send(t, "GET", aiPath, c.auth(t), nil).into(t, 200, &record)
	listKey, err := crypto.OpenListKey(c.ownerKey(t), c.id, crypto.PurposeAIOwnerKey, record.Mine)
	if err != nil || record.ConnectionID != c.id {
		t.Fatalf("the record of connection %s does not open: %v", record.ConnectionID, err)
	}
	c.in.send(t, "PUT", aiPath, c.auth(t), fields{"ifVersion": record.Version, "list": c.sealList(t, listKey, boards)}).into(t, 200, nil)
}

func (c *connection) disconnect(t *testing.T) {
	t.Helper()
	c.in.send(t, "DELETE", aiPath, c.auth(t), nil).into(t, 204, nil)
}

// signIn is an AI app that signed in at a connection, and what it keeps.
type signIn struct {
	in       *instance
	clientID string
	issuer   string
	tokenURL string
	query    string // of the page where the person decides
	state    string
	code     string
	verifier string
	pair     tokenPair
}

type tokenPair struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"`
}

const (
	appName   = "Claude Example"
	appReturn = "https://claude.example/api/mcp/auth_callback" // nobody goes there: the test reads the address
)

var resourceMetadata = regexp.MustCompile(`^Bearer resource_metadata="([^"]+)"$`)

// signInApp takes an AI app through the whole sign-in: it finds the addresses, registers, sends the
// person to Kanished, where the person allows the connection, and exchanges the code.
func signInApp(t *testing.T, c *connection) *signIn {
	t.Helper()
	s := authorize(t, c)
	s.pair = s.wantPair(t, s.exchange(t))
	if strings.Contains(s.pair.AccessToken+s.pair.RefreshToken, c.token.String()[len("kan_ai_"):]) {
		t.Fatal("the AI app got the token of the connection")
	}
	return s
}

// authorize is the sign-in up to the code.
func authorize(t *testing.T, c *connection) *signIn {
	t.Helper()
	s := ask(t, c.in)
	back := s.back(t, s.consent(t, c, "allow"))
	s.code = back.Get("code")
	if raw, err := crypto.DecodeB64U(s.code); err != nil || len(raw) != 32 || back.Has("error") {
		t.Fatalf("a code of %d characters", len(s.code))
	}
	c.in.hide("a code", []byte(s.code))
	return s
}

// ask is the sign-in up to the page where the person decides.
func ask(t *testing.T, in *instance) *signIn {
	t.Helper()
	s := &signIn{in: in, verifier: crypto.B64U(newSecret(t)), state: newID(t, 16)}
	var server struct {
		Issuer   string
		Register string `json:"registration_endpoint"`
		Page     string `json:"authorization_endpoint"`
		Token    string `json:"token_endpoint"`
	}
	resource := s.discover(t, &server)
	s.issuer, s.tokenURL, s.clientID = server.Issuer, server.Token, in.register(t, server.Register, appName)
	in.hide("a code verifier", []byte(s.verifier))
	challenge := sha256.Sum256([]byte(s.verifier))
	s.query = url.Values{"response_type": {"code"}, "client_id": {s.clientID}, "redirect_uri": {appReturn}, "state": {s.state},
		"code_challenge": {crypto.B64U(challenge[:])}, "code_challenge_method": {"S256"}, "resource": {resource}}.Encode()

	// The page at server.Page is a part of the web app and reads the same query. These are its requests.
	var info struct{ ClientName, RedirectURI, RedirectTo string }
	in.send(t, "GET", server.Page+"/info?"+s.query, "", nil).into(t, 200, &info)
	if info.ClientName != appName || info.RedirectURI != appReturn || info.RedirectTo != "" {
		t.Fatalf("the page shows %+v", info)
	}
	return s
}

// register registers an AI app and returns its client id.
func (in *instance) register(t *testing.T, endpoint, name string) string {
	t.Helper()
	var client struct {
		ID string `json:"client_id"`
	}
	in.send(t, "POST", endpoint, "", fields{"client_name": name, "redirect_uris": []string{appReturn}}).into(t, 201, &client)
	in.hide("a client id", []byte(client.ID))
	in.hideText(name, appReturn)
	return client.ID
}

// consent sends what the person decided, as the page of Kanished does. headers are set after its own.
func (s *signIn) consent(t *testing.T, c *connection, decision string, headers ...string) answer {
	t.Helper()
	return s.in.send(t, "POST", "/oauth/consent", "", fields{"query": s.query, "decision": decision, "token": c.token.String()},
		append([]string{"Origin: " + s.in.url, "Sec-Fetch-Site: same-origin"}, headers...)...)
}

// back returns what the AI app gets when the person is sent back to it.
func (s *signIn) back(t *testing.T, a answer) url.Values {
	t.Helper()
	var to struct{ RedirectTo string }
	a.into(t, 200, &to)
	address, err := url.Parse(to.RedirectTo)
	if err != nil {
		t.Fatal("the return address cannot be read")
	}
	q := address.Query()
	if !strings.HasPrefix(to.RedirectTo, appReturn+"?") || q.Get("state") != s.state || q.Get("iss") != s.issuer {
		t.Fatalf("the person is sent back to %s with %d parameters", address.Host+address.Path, len(q))
	}
	return q
}

// discover finds the addresses, beginning with the refusal of /mcp, and returns the name of the resource.
func (s *signIn) discover(t *testing.T, server any) (resource string) {
	t.Helper()
	refused := s.in.send(t, "POST", "/mcp", "", fields{})
	m := resourceMetadata.FindStringSubmatch(refused.header.Get("WWW-Authenticate"))
	if wantError(t, refused, 401, "unauthorized"); m == nil {
		t.Fatalf("WWW-Authenticate = %q", refused.header.Get("WWW-Authenticate"))
	}
	var meta struct {
		Resource string
		Servers  []string `json:"authorization_servers"`
	}
	s.in.send(t, "GET", m[1], "", nil).into(t, 200, &meta)
	if meta.Resource != s.in.url+"/mcp" || len(meta.Servers) != 1 || meta.Servers[0] != s.in.url {
		t.Fatalf("metadata: %+v", meta)
	}
	s.in.send(t, "GET", meta.Servers[0]+"/.well-known/oauth-authorization-server", "", nil).into(t, 200, server)
	return meta.Resource
}

func (s *signIn) askTokens(t *testing.T, form url.Values) answer {
	t.Helper()
	return s.in.send(t, "POST", s.tokenURL, "", strings.NewReader(form.Encode()), "Content-Type: application/x-www-form-urlencoded")
}

// exchange asks for the tokens of the code.
func (s *signIn) exchange(t *testing.T) answer {
	t.Helper()
	return s.askTokens(t, s.codeForm())
}

func (s *signIn) codeForm() url.Values {
	return url.Values{"grant_type": {"authorization_code"}, "client_id": {s.clientID}, "code": {s.code}, "code_verifier": {s.verifier}, "redirect_uri": {appReturn}}
}

func (s *signIn) refresh(t *testing.T, p tokenPair) answer {
	t.Helper()
	return s.askTokens(t, url.Values{"grant_type": {"refresh_token"}, "client_id": {s.clientID}, "refresh_token": {p.RefreshToken}})
}

var (
	accessForm  = regexp.MustCompile(`^kan_oa_[A-Za-z0-9_-]{125}$`)
	refreshForm = regexp.MustCompile(`^kan_or_[A-Za-z0-9_-]{157}$`)
)

// sealedAt is where the secret part of the tokens begins: after the prefix and the connection id.
const sealedAt = 7 + 22

// wantPair reads a pair of tokens in the form of PROTOCOL.md §12.
func (s *signIn) wantPair(t *testing.T, a answer) tokenPair {
	t.Helper()
	var p tokenPair
	if a.into(t, 200, &p); !accessForm.MatchString(p.AccessToken) || !refreshForm.MatchString(p.RefreshToken) || p.TokenType != "Bearer" || p.ExpiresIn != 3600 {
		t.Fatalf("tokens with %d and %d characters, %q, %d s", len(p.AccessToken), len(p.RefreshToken), p.TokenType, p.ExpiresIn)
	}
	if a.header.Get("Cache-Control") != "no-store" || a.header.Get("Pragma") != "no-cache" {
		t.Errorf("the tokens may be cached: %v", a.header)
	}
	s.in.hide("an access token", []byte(p.AccessToken[sealedAt:]))
	s.in.hide("a refresh token", []byte(p.RefreshToken[sealedAt:]))
	return p
}

// wantOAuthError checks an error in the form of RFC 6749.
func wantOAuthError(t *testing.T, a answer, status int, code string) {
	t.Helper()
	var e struct {
		Error string
		Text  string `json:"error_description"`
	}
	if a.into(t, status, &e); e.Error != code || e.Text == "" {
		t.Errorf("error %q with the text %q, want %q", e.Error, e.Text, code)
	}
}

// agent is an AI agent that is connected to Kanished.
type agent struct {
	session *mcpsdk.ClientSession
	web     bool            // over /mcp, for several boards
	called  map[string]bool // tools
}

func (in *instance) connectAgent(t *testing.T, web bool, transport mcpsdk.Transport) *agent {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	session, err := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "e2e", Version: "test"}, nil).Connect(ctx, transport, nil)
	if err != nil {
		t.Fatalf("connect: %v; the bridge says: %s", err, in.bridges.String())
	}
	return &agent{session, web, map[string]bool{}}
}

// bridge starts `kanished mcp` as an agent on the person's own computer does. The token is given in the
// environment, or with more as arguments.
func (in *instance) bridge(t *testing.T, tok crypto.Token, more ...string) *agent {
	t.Helper()
	cmd := exec.Command(program, append([]string{"mcp"}, more...)...)
	cmd.Env = in.environ("KANISHED_TOKEN=" + tok.String())
	cmd.Dir = in.root
	cmd.Stderr = &in.bridges
	a := in.connectAgent(t, false, &mcpsdk.CommandTransport{Command: cmd, TerminateDuration: patience})
	t.Cleanup(func() {
		// Close closes stdin and waits. Its error is that of the process.
		if err := a.session.Close(); err != nil || !cmd.ProcessState.Success() {
			t.Errorf("the bridge ended with %v: %v", err, cmd.ProcessState)
		}
	})
	return a
}

// bearer is a web AI app with a token: the one of a connection or an access token.
func (in *instance) bearer(t *testing.T, token string) *agent {
	t.Helper()
	a := in.connectAgent(t, true, &mcpsdk.StreamableClientTransport{Endpoint: in.url + "/mcp", HTTPClient: &http.Client{Transport: withToken{token, in.client}}})
	t.Cleanup(func() { _ = a.session.Close() }) // the token may have ended since
	return a
}

// withToken adds a token to every request.
type withToken struct {
	token  string
	client *http.Client
}

func (w withToken) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+w.token)
	return w.client.Transport.RoundTrip(r)
}

func (a *agent) try(tool string, args fields) (*mcpsdk.CallToolResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	a.called[tool] = true
	return a.session.CallTool(ctx, &mcpsdk.CallToolParams{Name: tool, Arguments: args})
}

// call calls a tool and returns its text.
func (a *agent) call(t *testing.T, tool string, args fields) (text string, isErr bool) {
	t.Helper()
	res, err := a.try(tool, args)
	if err != nil {
		t.Fatalf("%s: %v", tool, err)
	}
	if len(res.Content) != 1 {
		t.Fatalf("%s: %d parts", tool, len(res.Content))
	}
	part, ok := res.Content[0].(*mcpsdk.TextContent)
	if !ok {
		t.Fatalf("%s: a part of type %T", tool, res.Content[0])
	}
	return part.Text, res.IsError
}

// on calls a tool that opens the board b and returns its text. For a web AI app every such answer,
// also an error, starts with a line that names the board (PROTOCOL.md §11.1); it is checked and cut off.
func (a *agent) on(t *testing.T, b *board, wantErr bool, tool string, args fields) string {
	t.Helper()
	text, isErr := a.call(t, tool, args)
	if isErr != wantErr {
		t.Fatalf("%s: error %v, want %v: %s", tool, isErr, wantErr, text)
	}
	if a.web {
		rest, ok := strings.CutPrefix(text, "Board: **"+b.name+"** (`"+b.id+"`)\n\n")
		if !ok {
			t.Fatalf("%s does not begin with the board: %s", tool, text)
		}
		return rest
	}
	return text
}

func (a *agent) ok(t *testing.T, b *board, tool string, args fields) string {
	t.Helper()
	return a.on(t, b, false, tool, args)
}

func (a *agent) refused(t *testing.T, b *board, tool string, args fields) string {
	t.Helper()
	return a.on(t, b, true, tool, args)
}

// transports are the three ways an agent reaches a board. Each opens it with a token of these rights;
// the member of the board that the agent then is comes back too.
var transports = map[string]func(t *testing.T, b *board, rights string) (*agent, crypto.Token){
	"bridge": func(t *testing.T, b *board, rights string) (*agent, crypto.Token) {
		tok := b.token(t, "local", rights, agentName)
		return b.in.bridge(t, tok), tok
	},
	"bearer": func(t *testing.T, b *board, rights string) (*agent, crypto.Token) {
		tok := b.token(t, "web", rights, agentName)
		return b.in.bearer(t, connect(t, b.in, b, b.entry(tok)).token.String()), tok
	},
	"oauth": func(t *testing.T, b *board, rights string) (*agent, crypto.Token) {
		tok := b.token(t, "web", rights, agentName)
		return b.in.bearer(t, signInApp(t, connect(t, b.in, b, b.entry(tok))).pair.AccessToken), tok
	},
}

const agentName = "Agent Example"

// everyTransport runs a test for all of them, each on its own server.
func everyTransport(t *testing.T, test func(t *testing.T, b *board, open func(rights string) (*agent, crypto.Token))) {
	for name, open := range transports {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBoard(t, newInstance(t, highLimits...), boardName)
			test(t, b, func(rights string) (*agent, crypto.Token) { return open(t, b, rights) })
		})
	}
}

const boardName = "E2E board Lynx"
