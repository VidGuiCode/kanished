package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

// pieceLen is how much of a secret counts as the secret: 16 bytes are never there by chance.
const pieceLen = 16

// hidden is what no file and no log may show. A finding is told by name, never with the secret itself,
// because it goes into the output of a failed test.
type hidden struct {
	mu     sync.Mutex
	forms  map[string][][]byte       // by name: every form a secret or a text could be written in
	pieces map[[pieceLen]byte]string // every piece of every form that is long enough
}

func (h *hidden) add(name string, forms ...[]byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.forms == nil {
		h.forms, h.pieces = map[string][][]byte{}, map[[pieceLen]byte]string{}
	}
	h.forms[name] = append(h.forms[name], forms...)
	for _, form := range forms {
		for ; len(form) >= pieceLen; form = form[1:] {
			h.pieces[[pieceLen]byte(form)] = name
		}
	}
}

var (
	encoded = regexp.MustCompile(`[A-Za-z0-9+/_-]{8,}`)
	toB64U  = strings.NewReplacer("+", "-", "/", "_")
	inURL   = regexp.MustCompile(`\+|%[0-9A-Fa-f]{2}`)
)

// unescaped returns a text as it was before somebody put it into a URL.
func unescaped(text []byte) []byte {
	return inURL.ReplaceAllFunc(text, func(c []byte) []byte {
		plain, err := url.QueryUnescape(string(c))
		if err != nil { // never, with these characters
			return c
		}
		return []byte(plain)
	})
}

// decoded returns what stands in a text as base64, of both kinds. Nobody knows where the encoded part
// begins, because a word or a path can stand right before it, so all four ways to read it come back.
func decoded(text []byte) [][]byte {
	var parts [][]byte
	for _, run := range encoded.FindAllString(string(text), -1) {
		run = toB64U.Replace(run)
		for range 4 {
			part := run
			if len(part)%4 == 1 { // the last character on its own is less than a byte
				part = part[:len(part)-1]
			}
			if raw, err := base64.RawURLEncoding.DecodeString(part); err == nil { // always, with these characters
				parts = append(parts, raw)
			}
			run = run[1:]
		}
	}
	return parts
}

// found returns the names of the hidden things that a text shows, as they are, as base64 or as a part of
// a URL, also of those it shows a part of.
func (h *hidden) found(text []byte) map[string]bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	names := map[string]bool{}
	h.search(text, names)
	h.search(unescaped(text), names)
	for _, part := range decoded(text) {
		h.search(part, names)
	}
	return names
}

func (h *hidden) search(text []byte, names map[string]bool) {
	for name, forms := range h.forms {
		for _, form := range forms {
			if len(form) < pieceLen && bytes.Contains(text, form) {
				names[name] = true
			}
		}
	}
	for ; len(text) >= pieceLen; text = text[1:] {
		if name, ok := h.pieces[[pieceLen]byte(text)]; ok {
			names[name] = true
		}
	}
}

// hide notes a secret, given as bytes or as the text that people and programs pass on.
func (in *instance) hide(name string, secret []byte) {
	in.hidden.add(name, secret, []byte(crypto.B64U(secret)), []byte(base64.StdEncoding.EncodeToString(secret)), []byte(hex.EncodeToString(secret)))
}

// hideText notes readable texts: what people and agents write, and names.
func (in *instance) hideText(texts ...string) {
	for _, text := range texts {
		in.hidden.add("the text "+text, []byte(text))
	}
}

// files reads everything the programs wrote, by its path below the folder of the test.
func (in *instance) files(t *testing.T) map[string][]byte {
	t.Helper()
	all := map[string][]byte{}
	err := filepath.WalkDir(in.root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		name, err := filepath.Rel(in.root, path)
		if err != nil {
			return err
		}
		content, err := os.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil // the server removed it a moment ago
		}
		all[filepath.ToSlash(name)] = content
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return all
}

// wantNoTrace searches all files and logs, and what the bridges sent to the server.
func (in *instance) wantNoTrace(t *testing.T, when string) {
	t.Helper()
	places := in.files(t)
	places["the log of the server"] = []byte(in.log.String())
	places["the log of the bridges"] = []byte(in.bridges.String())
	places["a request of a bridge"] = []byte(in.sent.String())
	for name, text := range places {
		for what := range in.hidden.found(text) {
			t.Errorf("%s: %s shows %s", when, name, what)
		}
	}
}

// TestNoPlaintextAndNoSecrets: agents work on boards over all three transports, an AI app signs in and
// renews its tokens, and some requests fail. Then no file and no log shows anything of it, while the
// server still runs and after it stopped.
func TestNoPlaintextAndNoSecrets(t *testing.T) {
	t.Parallel()
	in := newInstance(t, highLimits...)
	var last *board
	for name, open := range transports {
		b := newBoard(t, in, boardName)
		a, tok := open(t, b, "edit")
		runScenario(t, b, a, tok)
		t.Logf("%s: %d events", name, len(b.log(t)))
		last = b
	}
	tok := last.token(t, "web", "edit", agentName)
	c := connect(t, in, last, last.entry(tok))
	s := signInApp(t, c)
	second := s.wantPair(t, s.refresh(t, s.pair))
	in.bearer(t, second.AccessToken).ok(t, last, "get_board", nil)
	wantOAuthError(t, s.exchange(t), 400, "invalid_grant") // a used code
	wrong := authorize(t, c)
	wrong.verifier = crypto.B64U(newSecret(t))
	in.hide("a wrong verifier", []byte(wrong.verifier))
	wantOAuthError(t, wrong.exchange(t), 400, "invalid_grant")
	wantError(t, in.send(t, "POST", "/mcp", second.RefreshToken, fields{}), 401, "unauthorized")
	wantError(t, in.send(t, "POST", "/mcp?token="+url.QueryEscape(second.AccessToken), "", fields{}), 401, "unauthorized")

	check := func(when string) {
		in.wantNoTrace(t, when)
		in.wantSearchWorks(t, when, last, c)
	}
	check("while the server runs")
	in.stop(t)
	check("after it stopped")
}

// wantSearchWorks shows that the search would find something: it finds what has to be there, and every
// hidden thing once somebody writes it into a file of the data folder.
func (in *instance) wantSearchWorks(t *testing.T, when string, b *board, c *connection) {
	t.Helper()
	files := in.files(t)
	has := func(prefix, text string) bool {
		for name, content := range files {
			if strings.HasPrefix(name, prefix) && bytes.Contains(content, []byte(text)) {
				return true
			}
		}
		return false
	}
	if !has("data/rooms/"+b.id, crypto.HashSecret(b.links["edit"])) {
		t.Errorf("%s: no file of the board has the hash of its link", when)
	}
	if !has("data/instance.db", c.id) {
		t.Errorf("%s: instance.db does not have the connection", when)
	}
	log := in.log.String()
	for _, line := range []string{`"path":"/mcp"`, `"path":"/oauth/consent"`, `"path":"/oauth/token"`, b.path("/events")} {
		if !strings.Contains(log, line) {
			t.Errorf("%s: the log has no line with %s", when, line)
		}
	}
	if in.bridges.String() == "" {
		t.Errorf("%s: the bridge logged nothing", when)
	}
	for _, text := range []string{"GET /api/v1/rooms/", "/events HTTP/1.1\r\n", `"blob":"`} {
		if !strings.Contains(in.sent.String(), text) {
			t.Errorf("%s: the requests of the bridges have no %q", when, text)
		}
	}

	// The comment is in the file, sealed: the same search finds its blob, and the room key opens it.
	if when == "while the server runs" {
		sealed := 0
		for _, e := range b.log(t) {
			if e.Type == events.TypeCommentAdded && has("data/rooms/"+b.id, e.Blob) && strings.Contains(string(e.Data), commentText) {
				sealed++
			}
		}
		if sealed != 1 {
			t.Errorf("the search finds %d sealed comments, want 1", sealed)
		}
	}

	planted := filepath.Join(in.data(), "planted")
	for name, forms := range in.hidden.forms {
		for _, form := range forms {
			// With a part missing at both ends, as after a cut or at the end of a page.
			if len(form) > pieceLen+2 {
				form = form[1 : len(form)-1]
			}
			for _, written := range []string{string(form), base64.StdEncoding.EncodeToString(form), crypto.B64U(form), url.QueryEscape(string(form))} {
				if err := os.WriteFile(planted, []byte("before"+written), 0o600); err != nil {
					t.Fatal(err)
				}
				text, err := os.ReadFile(planted)
				if err != nil {
					t.Fatal(err)
				}
				if !in.hidden.found(text)[name] {
					t.Errorf("%s: the search does not find %s in a file", when, name)
				}
			}
		}
	}
	if err := os.Remove(planted); err != nil {
		t.Fatal(err)
	}
}
