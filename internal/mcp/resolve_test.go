package mcp

import (
	"encoding/json"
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
		{"Done", "", `Column "Done" not found. Columns: To do (colTodo0001), Doing (colDoing001), doing (colDoing002).`},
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
