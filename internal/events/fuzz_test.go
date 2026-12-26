package events

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// Seed loading (P1-14): FuzzDecodePayload and FuzzApply start from the payloads of every event
// vector file, so the fuzzer begins at valid inputs; plain `go test` runs the seeds as tests.

// loadEventVectorPayloads returns, per vector case, the JSON of every event payload (one per line).
// The vector files are indented, so each payload is compacted first: a payload with newlines of
// its own would be split into fragments, and the corpus would hold no whole event (P3-03).
func loadEventVectorPayloads(tb testing.TB) [][]byte {
	tb.Helper()
	dir := filepath.Join("..", "..", "testdata", "vectors", "events")
	entries, err := os.ReadDir(dir)
	if err != nil {
		tb.Fatal(err)
	}
	var seeds [][]byte
	for _, e := range entries {
		if filepath.Ext(e.Name()) != ".json" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			tb.Fatal(err)
		}
		var file struct {
			Cases []struct {
				Events []struct {
					Payload json.RawMessage `json:"payload"`
				} `json:"events"`
			} `json:"cases"`
		}
		if err := json.Unmarshal(raw, &file); err != nil {
			tb.Fatal(err)
		}
		for _, c := range file.Cases {
			var lines []byte
			for _, ev := range c.Events {
				var line bytes.Buffer
				if err := json.Compact(&line, ev.Payload); err != nil {
					tb.Fatalf("%s: payload does not compact: %v", e.Name(), err)
				}
				lines = append(lines, line.Bytes()...)
				lines = append(lines, '\n')
			}
			if len(lines) > 0 {
				seeds = append(seeds, lines)
			}
		}
	}
	if len(seeds) == 0 {
		tb.Fatal("no event vector payloads found")
	}
	return seeds
}

// FuzzDecodePayload fuzzes DecodePayload: never panics; an error is a known sentinel; a success
// validates and re-marshals to an equal payload.
func FuzzDecodePayload(f *testing.F) {
	for _, seed := range loadEventVectorPayloads(f) {
		for _, line := range bytes.Split(seed, []byte{'\n'}) {
			if len(line) > 0 {
				f.Add(line)
			}
		}
	}
	f.Add([]byte(`{}`))
	f.Add([]byte(`null`))
	f.Add([]byte(`[]`))
	f.Add([]byte(`{"v":1}`))
	f.Add([]byte(`{"v":1,"type":"room.created","by":"memberAna01","at":1,"data":{"name":"x","columns":[{"columnId":"colTodo0001","title":"T","done":false}]}}`))
	f.Fuzz(func(t *testing.T, b []byte) {
		p, err := DecodePayload(b)
		if err != nil {
			if !errors.Is(err, ErrInvalidPayload) && !errors.Is(err, ErrUnknownType) {
				t.Fatalf("DecodePayload(%q) returned unexpected error %v", b[:min(len(b), 60)], err)
			}
			return
		}
		if err := Validate(p); err != nil {
			t.Fatalf("DecodePayload succeeded but Validate fails: %v", err)
		}
		again, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		var p2 Payload
		if err := json.Unmarshal(again, &p2); err != nil {
			t.Fatalf("re-marshal does not decode: %v", err)
		}
		if p2.V != p.V || p2.Type != p.Type || p2.By != p.By || p2.At != p.At {
			t.Fatalf("re-marshal changed the payload fields: %+v vs %+v", p2, p)
		}
		// The data must survive the round trip: compare canonical forms (json.Marshal HTML-escapes
		// &, <, > — canonicalize does not). Unknown extra fields of the input are dropped by
		// Unmarshal, so compare p against p2, not against the raw input.
		ca, err1 := canonicalize(p.Data)
		cc, err2 := canonicalize(p2.Data)
		if err1 != nil || err2 != nil || !bytes.Equal(ca, cc) {
			t.Fatalf("round trip changed the payload data: %q vs %q", ca, cc)
		}
	})
}

// FuzzApply fuzzes State.Apply with newline-separated JSON payloads: never panics, LastSeq/Ignored
// behave, and after every apply the board invariants hold; at the end the state round-trips
// through CanonicalJSON and LoadState.
func FuzzApply(f *testing.F) {
	for _, seed := range loadEventVectorPayloads(f) {
		f.Add(seed)
	}
	f.Add([]byte("{\"v\":1,\"type\":\"room.created\",\"by\":\"memberAna01\",\"at\":1,\"data\":{\"name\":\"x\",\"columns\":[{\"columnId\":\"colTodo0001\",\"title\":\"T\",\"done\":false}]}}\n" +
		"{\"v\":1,\"type\":\"card.created\",\"by\":\"memberAna01\",\"at\":2,\"data\":{\"cardId\":\"card0000001\",\"columnId\":\"colTodo0001\",\"title\":\"c\",\"after\":null}}\n"))
	f.Add([]byte("0"))                                                                           // no event at all
	f.Add([]byte(`{"v":1,"type":"room.renamed","by":"memberAna01","at":1,"data":{"name":"x"}}`)) // a name, but no board
	f.Fuzz(func(t *testing.T, b []byte) {
		const maxColumns, maxCards = 8, 50
		s := NewState(Limits{MaxCardsPerRoom: maxCards, MaxColumnsPerBoard: maxColumns})
		actors := []string{"link:owner", "link:edit", "token:tok_AAAAAAAAAAA"}
		lines := bytes.Split(b, []byte{'\n'})
		if len(lines) > 200 {
			lines = lines[:200]
		}
		prevIgnored, hadColumns := 0, false
		for i, line := range lines {
			var p Payload
			if err := json.Unmarshal(line, &p); err != nil {
				continue // not JSON: skipped, like a client would
			}
			env := Envelope{
				Seq:   int64(i + 1),
				ID:    fmt.Sprintf("evt%020d", i+1),
				Actor: actors[i%len(actors)],
				TS:    1795770000000 + int64(i),
			}
			s.Apply(env, p)
			if s.LastSeq != int64(i+1) {
				t.Fatalf("line %d: LastSeq = %d, want %d", i, s.LastSeq, i+1)
			}
			if s.Ignored < prevIgnored {
				t.Fatalf("line %d: Ignored decreased: %d < %d", i, s.Ignored, prevIgnored)
			}
			prevIgnored = s.Ignored
			if hadColumns && len(s.Columns) == 0 {
				t.Fatalf("line %d: the board lost its last column", i)
			}
			hadColumns = len(s.Columns) > 0
			if problems := checkInvariants(s); len(problems) > 0 {
				t.Fatalf("line %d (payload %s): invariants violated: %v", i, line[:min(len(line), 80)], problems)
			}
		}
		canonical, err := s.CanonicalJSON()
		if err != nil {
			t.Fatalf("CanonicalJSON: %v", err)
		}
		loaded, err := LoadState(canonical, Limits{MaxCardsPerRoom: maxCards, MaxColumnsPerBoard: maxColumns})
		if s.LastSeq == 0 { // nobody stores a snapshot of a board without an event
			if err == nil {
				t.Fatal("LoadState took a state without an event")
			}
			return
		}
		if err != nil {
			t.Fatalf("LoadState(CanonicalJSON()): %v", err)
		}
		canonical2, err := loaded.CanonicalJSON()
		if err != nil {
			t.Fatal(err)
		}
		if string(canonical) != string(canonical2) {
			t.Fatal("CanonicalJSON → LoadState → CanonicalJSON is not stable")
		}
	})
}
