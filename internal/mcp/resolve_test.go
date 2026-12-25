package mcp

import (
	"encoding/json"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/events"
)

func TestCleanID(t *testing.T) {
	for in, want := range map[string]string{
		"`abc`":     "abc",
		" #abc ":    "abc",
		"":          "",
		"  ":        "",
		"` #abc `":  " #abc ",
		"#`abc`":    "`abc", // backticks first, then the "#"
		"card00001": "card00001",
	} {
		if got := cleanID(in); got != want {
			t.Errorf("cleanID(%q) = %q, want %q", in, got, want)
		}
	}
}

// stateOf applies payloads (all by Ana under link:owner).
func stateOf(t *testing.T, datas ...[2]string) *events.State {
	t.Helper()
	st := events.NewState(events.Limits{})
	for i, d := range datas {
		p := events.Payload{V: 1, Type: d[0], By: "memberAna01", At: 1, Data: json.RawMessage(d[1])}
		env := events.Envelope{Seq: int64(i + 1), ID: "e", Actor: events.ActorLinkOwner, TS: 1795770000000}
		if !st.Apply(env, p) {
			t.Fatalf("payload %d ignored", i)
		}
	}
	return st
}

func TestFindColumn(t *testing.T) {
	st := stateOf(t,
		[2]string{events.TypeRoomCreated, `{"name":"R","columns":[` +
			`{"columnId":"colTodo0001","title":"To do","done":false},` +
			`{"columnId":"colDoing001","title":"Doing","done":false},` +
			`{"columnId":"colDoing002","title":"doing","done":false}]}`},
	)
	cases := []struct{ ref, want, err string }{
		{"colTodo0001", "colTodo0001", ""},
		{" `colTodo0001` ", "colTodo0001", ""},
		{"TO DO", "colTodo0001", ""},
		{"  to do ", "colTodo0001", ""},
		{"Doing", "", `More than one column is named "Doing"; use a column id: colDoing001, colDoing002.`},
		{"Done", "", "Column \"Done\" not found. Columns: To do (`colTodo0001`), Doing (`colDoing001`), doing (`colDoing002`)."},
	}
	for _, c := range cases {
		got, err := findColumn(st, c.ref)
		if c.err != "" {
			if err == nil || err.Error() != c.err {
				t.Errorf("findColumn(%q) err = %v, want %q", c.ref, err, c.err)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("findColumn(%q) = %q, %v; want %q", c.ref, got, err, c.want)
		}
	}
}

func TestFindCard(t *testing.T) {
	st := stateOf(t,
		[2]string{events.TypeRoomCreated, `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`},
		[2]string{events.TypeCardCreated, `{"cardId":"card0000001","columnId":"colTodo0001","title":"A","after":null}`},
	)
	id, _, err := findCard(st, " `#card0000001` ")
	if err != nil || id != "card0000001" {
		t.Fatalf("findCard with backticks and #: %q %v", id, err)
	}
	id, card, err := findCard(st, "#card0000001")
	if err != nil || id != "card0000001" || card.Title != "A" {
		t.Fatalf("findCard: %q %v %v", id, card, err)
	}
	if _, _, err := findCard(st, "zzz"); err == nil || err.Error() != "Card zzz not found. Use get_board to see card ids." {
		t.Fatalf("unknown card: %v", err)
	}
}

func TestMemberName(t *testing.T) {
	st := stateOf(t,
		[2]string{events.TypeRoomCreated, `{"name":"R","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`},
		[2]string{events.TypeMemberJoined, `{"memberId":"memberAna01","name":"Ana\nB","kind":"human"}`},
	)
	for id, want := range map[string]string{
		"ai":          "any agent",
		"memberAna01": "Ana B",
		"memberZzz01": "memberZzz01",
	} {
		if got := memberName(st, id); got != want {
			t.Errorf("memberName(%q) = %q, want %q", id, got, want)
		}
	}
}

// TestInline: only a text with a mark of the output's own lines is escaped.
func TestInline(t *testing.T) {
	for in, want := range map[string]string{
		"[API] Fix *login*, `code` and C:\\tmp": "[API] Fix *login*, `code` and C:\\tmp",
		"Escape \\[a-z\\] and \\*":              "Escape \\[a-z\\] and \\*",
		"col·legi":                              "col·legi",
		"x** · due":                             `x\*\* \· due`,
		"a · b [c] *d*":                         `a \· b [c] \*d\*`,
		"· due":                                 `\· due`,
		"x (`it3m0000001`)":                     "x (\\`it3m0000001\\`)",
		"x (`tok_x1Yz9AbCdEf`)":                 "x (\\`tok_x1Yz9AbCdEf\\`)",
		"ends with \\":                          `ends with \\`,
		`\*\*`:                                  `\\\*\\\*`, // else it would read as an escaped "**"
		"two\r\nlines":                          "two  lines",
		"a\tb\vc\fd\x00e\x1bf\x1cg\x1dh\x1ei\x7fj\u0085k\u009bl\u2028m\u2029n": "a b c d e f g h i j k l m n",
		"no\u00a0break, \u200bnothing":                                         "no\u00a0break, \u200bnothing",
	} {
		if got := inline(in); got != want {
			t.Errorf("inline(%q) = %q, want %q", in, got, want)
		}
	}
	if got := listed("ops, bug · x"); got != `ops\, bug \· x` {
		t.Errorf("listed: %q", got)
	}
}

// TestBoardLikeTextAsWritten: a text with the open form of a board line was not copied from the output,
// so its backslashes belong to it.
func TestBoardLikeTextAsWritten(t *testing.T) {
	const s = "Board `Tm90ZXMxMjM0NTY3ODkwMQ` uses C:\\*"
	if got := fromInline(s); got != s {
		t.Errorf("%q reads as %q", s, got)
	}
	if got := fromInline(withoutBoardLines(inline(s))); got != s {
		t.Errorf("%q comes back as %q", s, got)
	}
}

// TestInlineRoundTrip: what the output shows for any text gives that text back, and holds none of the
// marks.
func TestInlineRoundTrip(t *testing.T) {
	parts := []string{`\`, `\`, "*", "*", "`", "·", " ", "[", "]", ",", "a", "`ai`", "`it3m0000001`", "é", "Board ", "`Tm90ZXMxMjM0NTY3ODkwMQ`"}
	r := rand.New(rand.NewPCG(1, 2))
	for range 200_000 {
		var b strings.Builder
		for range r.IntN(9) {
			b.WriteString(parts[r.IntN(len(parts))])
		}
		s := b.String()
		shown := inline(s)
		if got := fromInline(shown); got != s {
			t.Fatalf("%q is shown as %q, which reads as %q", s, shown, got)
		}
		if got := fromInline(withoutBoardLines(shown)); got != s { // on a server for several boards
			t.Fatalf("%q below a board line is shown as %q, which reads as %q", s, withoutBoardLines(shown), got)
		}
		if forges(shown) {
			t.Fatalf("%q is shown as %q", s, shown)
		}
		if got := fromListed(listed(s)); got != s {
			t.Fatalf("%q is listed as %q, which reads as %q", s, listed(s), got)
		}
		if got := unescapeInline(listed(s)); s != "" && forges(s) && got != s {
			t.Fatalf("listed %q reads as %q", s, got)
		}
	}
}
