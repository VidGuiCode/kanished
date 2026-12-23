package events

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// canonicalize re-encodes raw JSON with sorted keys, no HTML escaping and no trailing newline: the
// form of CanonicalJSON, made without the types of the state.
func canonicalize(raw []byte) ([]byte, error) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// TestCanonicalJSONKeyOrder: CanonicalJSON writes the fields as the types declare them.
func TestCanonicalJSONKeyOrder(t *testing.T) {
	for _, typ := range []reflect.Type{reflect.TypeFor[State](), reflect.TypeFor[Member](), reflect.TypeFor[Column](), reflect.TypeFor[Card](),
		reflect.TypeFor[Label](), reflect.TypeFor[ChecklistItem](), reflect.TypeFor[Comment](), reflect.TypeFor[CardLink](),
		reflect.TypeFor[HistoryEntry](), reflect.TypeFor[AuditEntry]()} {
		var names []string
		for f := range typ.Fields() {
			if name, _, _ := strings.Cut(f.Tag.Get("json"), ","); name != "" {
				names = append(names, name)
			}
		}
		if len(names) < 2 || !slices.IsSorted(names) {
			t.Errorf("%s: the fields are not in the order of their JSON names: %v", typ, names)
		}
	}
}

// bigState is a board with n comments of size characters that JSON escapes.
func bigState(n, size int) *State {
	s := NewState(Limits{})
	c := &Card{Title: `<"é\` + "\u2028", Assignees: []string{}, Labels: []string{}, Checklist: []ChecklistItem{},
		Links: []CardLink{}, BlockedBy: []string{}, History: []HistoryEntry{{Seq: 1, Type: "x", By: "ai", At: maxTime}}}
	for range n {
		c.Comments = append(c.Comments, Comment{CommentID: "comment0001", Text: strings.Repeat("\x01", size)})
	}
	s.Cards["card0000001"], s.LastSeq = c, 1<<53-1
	return s
}

func TestJSONSize(t *testing.T) {
	s := bigState(50, 1000)
	text, err := s.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if want, err := canonicalize(text); err != nil || !bytes.Equal(text, want) {
		t.Errorf("CanonicalJSON is not canonical: %v", err)
	}
	if len(text) < 6*50*1000 {
		t.Fatalf("%d bytes: the text is not escaped", len(text))
	}
	for _, c := range []struct {
		limit int
		fits  bool
	}{{math.MaxInt, true}, {len(text), true}, {len(text) - 1, false}, {0, false}} {
		size, fits, err := s.JSONSize(c.limit)
		if err != nil || fits != c.fits || fits && size != len(text) {
			t.Errorf("JSONSize(%d) = %d, %v, %v; the text has %d bytes", c.limit, size, fits, err, len(text))
		}
	}
}

// allocated returns the bytes that fn allocates.
func allocated(fn func()) uint64 {
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	fn()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// TestJSONSizeNeedsNoMemory: the size of a large board is known without its text.
func TestJSONSizeNeedsNoMemory(t *testing.T) {
	s := bigState(1000, 5000) // 30 MB of JSON
	if n := allocated(func() {
		if _, fits, err := s.JSONSize(math.MaxInt); err != nil || !fits {
			t.Errorf("JSONSize: %v, %v", fits, err)
		}
	}); n > 2<<20 {
		t.Errorf("JSONSize allocated %d KB", n>>10)
	}
}

// TestLoadStateJunk: small values of a wrong shape take no memory, wherever they stand. All these texts
// have about the size of the largest snapshot.
func TestLoadStateJunk(t *testing.T) {
	const size = 6 << 20
	fill := func(head, junk, tail string) string {
		return head + strings.Repeat(junk, (size-len(head)-len(tail))/len(junk)) + tail
	}
	card := func(key string) string {
		return `{"audit":[],"columns":[],"ignored":0,"labels":{},"lastSeq":1,"members":{},"name":"","cards":{"AAAAAAAAAAA":{"` + key + `":[`
	}
	for name, text := range map[string]string{
		"a list of objects":    fill(`[`, `{},`, `{}]`),
		"a list of lists":      fill(`[`, `[],`, `[]]`),
		"an unknown key":       fill(`{"x":[`, `{},`, `{}]}`),
		"many unknown keys":    fill(`{`, `"a":1,`, `"a":1}`),
		"columns":              fill(`{"columns":[`, `{},`, `{}]}`),
		"members with one key": fill(`{"members":{`, `"AAAAAAAAAAA":{},`, `"b":0}}`),
		"history":              fill(card("history"), `{"seq":1,"type":"","by":"ai","at":1},`, `0]}}}`),
		"assignees":            fill(card("assignees"), `"ai",`, `"ai"]}}}`),
		"labels":               fill(card("labels"), `"",`, `""]}}}`),
		"audit":                fill(`{"audit":[`, `{"seq":1,"type":"","by":"ai","at":1,"actor":""},`, `0]}`),
	} {
		b := []byte(text)
		n := allocated(func() {
			if _, err := LoadState(b, Limits{}); err == nil || err.Error() != "state: not a board state" {
				t.Errorf("%s: %v", name, err)
			}
		})
		// A key takes some bytes for a moment.
		if n > 48<<20 {
			t.Errorf("%s: LoadState allocated %d MB", name, n>>20)
		}
	}
}
