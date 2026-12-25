package e2e

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// twoBoards is one AI connection with two boards, and the AI apps that use it: one with the token, one
// that signed in.
type twoBoards struct {
	in            *instance
	lynx, heron   *board
	onLynx        crypto.Token // edit
	onHeron       crypto.Token // read
	c             *connection
	s             *signIn
	bearer, oauth *agent
}

func newTwoBoards(t *testing.T) *twoBoards {
	t.Helper()
	in := newInstance(t, highLimits...)
	w := &twoBoards{in: in, lynx: newBoard(t, in, boardName), heron: newBoard(t, in, "E2E board Heron")}
	w.onLynx, w.onHeron = w.lynx.token(t, "web", "edit", agentName), w.heron.token(t, "web", "read", agentName)
	w.c = connect(t, in, w.lynx, w.lynx.entry(w.onLynx), w.heron.entry(w.onHeron))
	w.s = signInApp(t, w.c)
	w.bearer, w.oauth = in.bearer(t, w.c.token.String()), in.bearer(t, w.s.pair.AccessToken)
	return w
}

// both runs a check for each of the two apps.
func (w *twoBoards) both(t *testing.T, check func(t *testing.T, a *agent)) {
	t.Helper()
	for name, a := range map[string]*agent{"bearer": w.bearer, "oauth": w.oauth} {
		t.Run(name, func(t *testing.T) { check(t, a) })
	}
}

func (w *twoBoards) wantCards(t *testing.T, lynx, heron []string) {
	t.Helper()
	if l, h := w.lynx.sortedCards(t), w.heron.sortedCards(t); !slices.Equal(l, lynx) || !slices.Equal(h, heron) {
		t.Errorf("cards %q and %q, want %q and %q", l, h, lynx, heron)
	}
}

func newCard(title, board string) fields {
	args := fields{"title": title, "column": "To do"}
	if board != "" {
		args["board"] = board
	}
	return args
}

// TestTwoBoards: an agent with several boards says which one it means (PROTOCOL.md §11.1), and the
// rights are those that each board gives at that moment.
func TestTwoBoards(t *testing.T) {
	t.Parallel()
	w := newTwoBoards(t)
	boards := []string{"**" + w.lynx.name + "** (`" + w.lynx.id + "`)", "**" + w.heron.name + "** (`" + w.heron.id + "`)"}
	w.both(t, func(t *testing.T, a *agent) {
		text, isErr := a.call(t, "list_boards", nil)
		if isErr {
			t.Fatal(text)
		}
		for i, rights := range []string{"read and edit", "read only"} {
			if !slices.ContainsFunc(strings.Split(text, "\n"), func(line string) bool {
				return strings.Contains(line, boards[i]) && strings.Contains(line, rights)
			}) {
				t.Errorf("no line with %s and %s:\n%s", boards[i], rights, text)
			}
		}
		for board, begin := range map[string]string{"": "Which board?", "E2E board Otter": `No board "E2E board Otter" is open to this AI app.`} {
			text, isErr := a.call(t, "create_card", newCard("Nowhere", board))
			if !isErr || !strings.HasPrefix(text, begin) {
				t.Errorf("board %q: error %v: %s", board, isErr, text)
			}
			wantIn(t, "the question", text, append(boards, "ask the person")...)
		}
		if text := a.refused(t, w.heron, "create_card", newCard("Nowhere", w.heron.name)); text != readOnly[true] {
			t.Errorf("a board to read: %s", text)
		}
		wantIn(t, "get_board by id", a.ok(t, w.heron, "get_board", fields{"board": w.heron.id}), "# "+w.heron.name)
	})
	w.wantCards(t, []string{}, []string{})

	w.bearer.create(t, w.lynx, newCard("By name", " e2e BOARD lynx "))
	w.oauth.create(t, w.lynx, newCard("By id", w.lynx.id))
	w.wantCards(t, []string{"By id", "By name"}, []string{})

	// The owner turns the rights around, and the next call goes by them.
	for b, change := range map[*board]struct {
		tok    crypto.Token
		rights string
	}{w.lynx: {w.onLynx, "read"}, w.heron: {w.onHeron, "edit"}} {
		w.in.send(t, "PATCH", b.path("/tokens/"+change.tok.TokenID), b.as("owner"), fields{"rights": change.rights}).into(t, 204, nil)
		if list := b.tokens(t); len(list) != 1 || list[0].Rights != change.rights {
			t.Errorf("the token list: %+v", list)
		}
	}
	w.both(t, func(t *testing.T, a *agent) {
		if text := a.refused(t, w.lynx, "create_card", newCard("Nowhere", w.lynx.id)); text != readOnly[true] {
			t.Errorf("the board that was to edit: %s", text)
		}
		a.create(t, w.heron, newCard("Now to edit", w.heron.id))
	})
	w.wantCards(t, []string{"By id", "By name"}, []string{"Now to edit", "Now to edit"})
	for _, e := range w.heron.log(t)[3:] {
		if e.Payload.Type != events.TypeCardCreated || e.By != "tok_"+w.onHeron.TokenID || e.Actor != "token:"+w.onHeron.TokenID {
			t.Errorf("event %d: %s by %s, sent by %s", e.Seq, e.Payload.Type, e.By, e.Actor)
		}
	}
}

// TestBoardClosedForTheApp: a board that is closed, or taken off the list, is gone in the next call of
// an app that is connected, and the other board stays.
func TestBoardClosedForTheApp(t *testing.T) {
	t.Parallel()
	w := newTwoBoards(t)
	w.both(t, func(t *testing.T, a *agent) { a.ok(t, w.lynx, "get_board", fields{"board": w.lynx.id}) })
	w.lynx.revoke(t, w.onLynx)
	w.both(t, func(t *testing.T, a *agent) {
		for tool, args := range map[string]fields{"get_board": {"board": w.lynx.name}, "create_card": newCard("Too late", w.lynx.id)} {
			text, isErr := a.call(t, tool, args)
			if !isErr {
				t.Errorf("%s: no error", tool)
			}
			wantClosed(t, tool, text, w.lynx)
		}
		a.ok(t, w.heron, "get_board", fields{"board": w.heron.name})
	})

	w.c.setBoards(t, w.lynx.entry(w.onLynx))
	w.both(t, func(t *testing.T, a *agent) {
		text, isErr := a.call(t, "get_board", fields{"board": w.heron.id})
		if !isErr || !strings.HasPrefix(text, "No board ") || strings.Contains(text, w.heron.name) {
			t.Errorf("a board that left the list: error %v: %s", isErr, text)
		}
	})
	w.c.setBoards(t)
	w.both(t, func(t *testing.T, a *agent) {
		text, isErr := a.call(t, "get_board", nil)
		if !isErr || !strings.HasPrefix(text, "No board is open to this AI app.") {
			t.Errorf("an empty list: error %v: %s", isErr, text)
		}
		if text, isErr = a.call(t, "list_boards", nil); isErr {
			t.Errorf("an empty list is an answer: %s", text)
		}
	})
	w.wantCards(t, []string{}, []string{})
}

// TestDisconnect: when the person disconnects the app, or gives the connection a new token, the old
// token and the sign-in end at once.
func TestDisconnect(t *testing.T) {
	t.Parallel()
	t.Run("disconnect", func(t *testing.T) {
		t.Parallel()
		w := newTwoBoards(t)
		w.wantEnds(t, func() { w.c.disconnect(t) })
	})
	t.Run("a new token", func(t *testing.T) {
		t.Parallel()
		w := newTwoBoards(t)
		w.wantEnds(t, func() { w.c.replaceToken(t, w.lynx.entry(w.onLynx)) })
		w.in.bearer(t, w.c.token.String()).ok(t, w.lynx, "get_board", nil)
	})
}

// wantEnds: the token and the sign-in work before end, and open nothing after it, also for the apps that
// are connected.
func (w *twoBoards) wantEnds(t *testing.T, end func()) {
	t.Helper()
	w.both(t, func(t *testing.T, a *agent) { a.ok(t, w.lynx, "get_board", fields{"board": w.lynx.id}) })
	old := w.c.token
	end()
	w.both(t, func(t *testing.T, a *agent) {
		if res, err := a.try("create_card", newCard("Too late", w.lynx.id)); err == nil {
			t.Errorf("a call works: %v", res.Content)
		}
	})
	meta := `Bearer resource_metadata="` + w.in.url + `/.well-known/oauth-protected-resource"`
	for token, want := range map[string]string{old.String(): meta, w.s.pair.AccessToken: meta + `, error="invalid_token"`} {
		a := w.in.send(t, http.MethodPost, "/mcp", token, fields{})
		wantError(t, a, 401, "unauthorized")
		if got := a.header.Get("WWW-Authenticate"); got != want {
			t.Errorf("WWW-Authenticate = %q, want %q", got, want)
		}
	}
	wantOAuthError(t, w.s.refresh(t, w.s.pair), 400, "invalid_grant")
	w.wantCards(t, []string{}, []string{})
}

// TestSignInRules: what a stranger or another website cannot do with a sign-in, and that a new one ends
// the one before (PROTOCOL.md §12).
func TestSignInRules(t *testing.T) {
	t.Parallel()
	in := newInstance(t, highLimits...)
	b := newBoard(t, in, boardName)
	c := connect(t, in, b, b.entry(b.token(t, "web", "read", agentName)))
	s := signInApp(t, c)
	other := in.register(t, in.url+"/oauth/register", "Other Example")

	stolen := *s
	stolen.clientID = other
	wantOAuthError(t, stolen.refresh(t, s.pair), 400, "invalid_grant")
	s.pair = s.wantPair(t, s.refresh(t, s.pair)) // the refusal changed nothing
	for name, value := range map[string]string{"client_id": other, "redirect_uri": appReturn + "/other"} {
		form := authorize(t, c).codeForm()
		form.Set(name, value)
		wantOAuthError(t, s.askTokens(t, form), 400, "invalid_grant")
	}

	asked := ask(t, in)
	if back := asked.back(t, asked.consent(t, c, "deny")); back.Get("error") != "access_denied" || back.Has("code") {
		t.Errorf("after a no the app gets %d parameters and the error %q", len(back), back.Get("error"))
	}
	wantError(t, asked.consent(t, c, "allow", "Origin: https://other.example", "Sec-Fetch-Site: cross-site"), 403, "forbidden")
	asked.query = strings.Replace(asked.query, url.QueryEscape(appReturn), url.QueryEscape("https://other.example/"), 1)
	wantError(t, asked.consent(t, c, "allow"), 400, "bad_request")

	in.bearer(t, s.pair.AccessToken).ok(t, b, "get_board", nil)
	next := signInApp(t, c)
	wantError(t, in.send(t, "POST", "/mcp", s.pair.AccessToken, fields{}), 401, "unauthorized")
	wantOAuthError(t, s.refresh(t, s.pair), 400, "invalid_grant")
	in.bearer(t, next.pair.AccessToken).ok(t, b, "get_board", nil)
}

// TestLocalTokenInTheList: a board opens to a web AI app only with a token that its owner made for one.
func TestLocalTokenInTheList(t *testing.T) {
	t.Parallel()
	in := newInstance(t, highLimits...)
	b := newBoard(t, in, boardName)
	c := connect(t, in, b, b.entry(b.token(t, "local", "edit", agentName)))
	text, isErr := in.bearer(t, c.token.String()).call(t, "get_board", nil)
	if !isErr {
		t.Error("the board opens")
	}
	wantClosed(t, "get_board", text, b)
}

// TestSignIn: a refresh gives tokens that work, and a sign-in outlives a restart of the server.
func TestSignIn(t *testing.T) {
	t.Parallel()
	in := newInstance(t, highLimits...)
	b := newBoard(t, in, boardName)
	c := connect(t, in, b, b.entry(b.token(t, "web", "edit", agentName)))
	s := signInApp(t, c)
	first := in.bearer(t, s.pair.AccessToken)
	first.create(t, b, newCard("First pair", ""))

	second := s.wantPair(t, s.refresh(t, s.pair))
	if second.AccessToken == s.pair.AccessToken || second.RefreshToken == s.pair.RefreshToken {
		t.Error("the refresh gave an old token again")
	}
	in.bearer(t, second.AccessToken).create(t, b, newCard("Second pair", ""))
	first.create(t, b, newCard("First pair, still in its hour", ""))

	before := asText(t, b.view(t))
	in.restart(t)
	s.tokenURL = in.url + "/oauth/token"
	if after := asText(t, b.view(t)); after != before {
		t.Errorf("after the restart the board is\n%s\nwant\n%s", after, before)
	}
	in.bearer(t, second.AccessToken).create(t, b, newCard("After the restart", ""))
	third := s.wantPair(t, s.refresh(t, second))
	in.bearer(t, third.AccessToken).create(t, b, newCard("Third pair", ""))
	in.bearer(t, c.token.String()).create(t, b, newCard("With the token", ""))

	// A code is only in memory. The app asks the person again.
	late := authorize(t, c)
	in.restart(t)
	late.tokenURL = in.url + "/oauth/token"
	wantOAuthError(t, late.exchange(t), 400, "invalid_grant")
	in.bearer(t, third.AccessToken).ok(t, b, "get_board", nil)

	want := []string{"After the restart", "First pair", "First pair, still in its hour", "Second pair", "Third pair", "With the token"}
	if got := b.sortedCards(t); !slices.Equal(got, want) {
		t.Errorf("cards %q, want %q", got, want)
	}
}
