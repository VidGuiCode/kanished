package events

import (
	"fmt"
	"strings"
	"testing"
)

func TestIDForms(t *testing.T) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	for c := range 256 {
		for at := range 11 {
			id := []byte("AAAAAAAAAAA")
			id[at] = byte(c)
			want := strings.IndexByte(alphabet, byte(c)) >= 0
			if s := string(id); validShortID(s) != want || validMemberID(s) != want || validTokenMember("tok_"+s) != want || validMemberID("tok_"+s) != want {
				t.Fatalf("byte %#x at %d: want %v", c, at, want)
			}
		}
	}
	for s, want := range map[string]struct{ short, member bool }{
		"":                 {},
		"AAAAAAAAAA":       {},
		"AAAAAAAAAAAA":     {},
		"AAAAAAAAAAA\n":    {},
		"AAAAAAAAAé":       {}, // 11 bytes
		"tok_":             {},
		"tok_AAAAAAA":      {true, true}, // 11 characters: an id like any other
		"tok_AAAAAAAAAA":   {},
		"tok_AAAAAAAAAAA":  {false, true},
		"tok_AAAAAAAAAAAA": {},
		"TOK_AAAAAAAAAAA":  {},
		"ai":               {},
	} {
		if validShortID(s) != want.short || validMemberID(s) != want.member {
			t.Errorf("%q: %v and %v, want %+v", s, validShortID(s), validMemberID(s), want)
		}
	}
}

// BenchmarkLoadState loads a board of 300 cards, as /mcp does for every call.
func BenchmarkLoadState(b *testing.B) {
	st := NewState(Limits{})
	seq := int64(0)
	apply := func(typ, data string) {
		seq++
		st.Apply(Envelope{Seq: seq, ID: "e", Actor: "link:edit", TS: 1}, Payload{V: 1, Type: typ, By: "memberAna01", At: 1, Data: []byte(data)})
	}
	apply(TypeRoomCreated, `{"name":"Room","columns":[{"columnId":"columnTodo1","title":"To do","done":false}]}`)
	apply(TypeMemberJoined, `{"memberId":"memberAna01","name":"Ana","kind":"human"}`)
	for i := range 300 {
		apply(TypeCardCreated, fmt.Sprintf(`{"cardId":"card%07d","columnId":"columnTodo1","title":"Card %d","after":null}`, i, i))
		apply(TypeCardUpdated, fmt.Sprintf(`{"cardId":"card%07d","description":%q}`, i, strings.Repeat("x", 200)))
	}
	text, err := st.CanonicalJSON()
	if err != nil {
		b.Fatal(err)
	}
	if len(st.Cards) != 300 || st.Ignored > 0 {
		b.Fatalf("%d cards, %d events ignored", len(st.Cards), st.Ignored)
	}
	b.SetBytes(int64(len(text)))
	for b.Loop() {
		if _, err := LoadState(text, Limits{}); err != nil {
			b.Fatal(err)
		}
	}
}
