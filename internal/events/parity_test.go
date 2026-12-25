package events

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// Parity of the Go event model with PROTOCOL.md §4.3 and the shared vectors (P3-03). The vector
// runner itself is TestVectors (vectors_test.go); these checks prove that nothing escapes it.

const protocolPath = "../../docs/PROTOCOL.md"

var (
	typeTokenRe = regexp.MustCompile("`([^`]*)`")
	eventTypeRe = regexp.MustCompile(`^[a-z]+\.[a-z]+$`)
)

// protocolTypes returns the event types of the PROTOCOL.md §4.3 table: every backticked token of
// the first cell of each row that starts with "| `", between the headings "### 4.3 Event types"
// and "### 4.4". An error names what is missing.
func protocolTypes(doc []byte) (map[string]bool, error) {
	types := map[string]bool{}
	in, seen43, seen44 := false, false, false
	sc := bufio.NewScanner(bytes.NewReader(doc))
	for sc.Scan() {
		line := sc.Text()
		switch {
		case strings.HasPrefix(line, "### 4.3 Event types"):
			in, seen43 = true, true
			continue
		case strings.HasPrefix(line, "### 4.4"):
			if in {
				seen44 = true
			}
			in = false
			continue
		}
		if !in || !strings.HasPrefix(line, "| `") {
			continue
		}
		cells := strings.Split(line, "|")
		if len(cells) < 2 {
			continue
		}
		for _, m := range typeTokenRe.FindAllStringSubmatch(cells[1], -1) {
			if eventTypeRe.MatchString(m[1]) {
				types[m[1]] = true
			}
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if !seen43 || !seen44 {
		return nil, fmt.Errorf("headings \"### 4.3 Event types\" and \"### 4.4\" not found")
	}
	return types, nil
}

// setDiff returns the sorted entries of a that are not in b.
func setDiff(a, b map[string]bool) []string {
	var out []string
	for k := range a {
		if !b[k] {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}

// sameTypeSet compares two type sets and describes the entries missing on each side.
func sameTypeSet(nameA string, a map[string]bool, nameB string, b map[string]bool) error {
	onlyA, onlyB := setDiff(a, b), setDiff(b, a)
	if len(onlyA) == 0 && len(onlyB) == 0 {
		return nil
	}
	return fmt.Errorf("only in %s: %v; only in %s: %v", nameA, onlyA, nameB, onlyB)
}

// toSet returns the entries of a list as a set.
func toSet(list []string) map[string]bool {
	m := make(map[string]bool, len(list))
	for _, s := range list {
		m[s] = true
	}
	return m
}

// parityFile is the shape every vector file must decode into (PROTOCOL.md §13).
type parityFile struct {
	Name  *string `json:"name"`
	Cases []struct {
		Name   *string `json:"name"`
		Events []struct {
			Payload json.RawMessage `json:"payload"`
		} `json:"events"`
		ExpectedState json.RawMessage `json:"expectedState"`
	} `json:"cases"`
}

// checkVectorFileShape decodes one vector file and checks its shape: a name, at least one case,
// every case with a name, at least one event and an expectedState object.
func checkVectorFileShape(data []byte) (parityFile, error) {
	var f parityFile
	if err := json.Unmarshal(data, &f); err != nil {
		return f, fmt.Errorf("does not decode: %w", err)
	}
	if f.Name == nil || *f.Name == "" {
		return f, fmt.Errorf("no name")
	}
	if len(f.Cases) == 0 {
		return f, fmt.Errorf("no case")
	}
	for i, c := range f.Cases {
		if c.Name == nil || *c.Name == "" {
			return f, fmt.Errorf("case %d has no name", i)
		}
		if len(c.Events) == 0 {
			return f, fmt.Errorf("case %q has no event", *c.Name)
		}
		var st map[string]json.RawMessage
		if json.Unmarshal(c.ExpectedState, &st) != nil || st == nil {
			return f, fmt.Errorf("case %q has no expectedState object", *c.Name)
		}
	}
	return f, nil
}

// payloadType reads the exact `type` key of a payload; "" when there is none.
func payloadType(raw json.RawMessage) string {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	var typ string
	if json.Unmarshal(m["type"], &typ) != nil {
		return ""
	}
	return typ
}

// vectorTypesByFile returns, per vector file name, the set of payload types its events use.
func vectorTypesByFile(t *testing.T) map[string]map[string]bool {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatalf("no vector files in %s", vectorsDir)
	}
	out := map[string]map[string]bool{}
	for _, p := range paths {
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		f, err := checkVectorFileShape(data)
		if err != nil {
			t.Fatalf("%s: %v", filepath.Base(p), err)
		}
		set := map[string]bool{}
		for _, c := range f.Cases {
			for _, e := range c.Events {
				set[payloadType(e.Payload)] = true
			}
		}
		out[filepath.Base(p)] = set
	}
	return out
}

// TestVectorParity proves that the Go event model covers every event type of PROTOCOL.md §4.3 and
// every vector file (P3-03).
func TestVectorParity(t *testing.T) {
	t.Run("ProtocolTypesKnown", func(t *testing.T) {
		doc, err := os.ReadFile(protocolPath)
		if err != nil {
			t.Fatal(err)
		}
		got, err := protocolTypes(doc)
		if err != nil {
			t.Fatalf("%s: %v", protocolPath, err)
		}
		if err := sameTypeSet("PROTOCOL.md §4.3", got, "AllTypes()", toSet(AllTypes())); err != nil {
			t.Error(err)
		}
	})

	t.Run("ValidateAcceptsAll", func(t *testing.T) {
		doc, err := os.ReadFile(protocolPath)
		if err != nil {
			t.Fatal(err)
		}
		types, err := protocolTypes(doc)
		if err != nil {
			t.Fatal(err)
		}
		for typ := range types {
			p := Payload{V: 1, Type: typ, By: "memberAna01", At: 1, Data: json.RawMessage(samplePayloads[typ])}
			if err := Validate(p); err != nil {
				t.Errorf("Validate refuses %q: %v", typ, err)
			}
			p.Type += "x"
			if err := Validate(p); !errors.Is(err, ErrUnknownType) {
				t.Errorf("Validate(%q) = %v, want ErrUnknownType", p.Type, err)
			}
		}
	})

	t.Run("EveryTypeHasVector", func(t *testing.T) {
		union := map[string]bool{}
		for base, set := range vectorTypesByFile(t) {
			if base == "invalid.json" {
				continue
			}
			for typ := range set {
				if !allTypes[typ] {
					t.Errorf("%s: event type %q is not in PROTOCOL.md §4.3", base, typ)
				}
				union[typ] = true
			}
		}
		for _, typ := range AllTypes() {
			if !union[typ] {
				t.Errorf("no vector case applies %q", typ)
			}
		}
	})

	t.Run("EveryVectorFileParses", func(t *testing.T) {
		files := vectorTypesByFile(t)
		if len(files) < len(buildVectorFiles()) {
			t.Errorf("%d vector files on disk, fewer than the %d hand-written ones", len(files), len(buildVectorFiles()))
		}
	})
}

// TestProtocolTypesParser proves the §4.3 table reader on small documents: rows outside the
// section, tokens outside the first cell and tokens that are not types are not read; a row
// with several types is read in full; a document without the headings is an error.
func TestProtocolTypesParser(t *testing.T) {
	doc := []byte("### 4.2 Payload\n| `room.created` | x |\n" +
		"### 4.3 Event types\n| Type | `data` |\n|---|---|\n" +
		"| `card.archived` / `card.restored` | `{cardId}` | see `link.added` |\n" +
		"| `room.created` | `{name}` | Must be `seq` 1. |\n" +
		"### 4.4 Applying\n| `column.created` | x |\n")
	got, err := protocolTypes(doc)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"card.archived", "card.restored", "room.created"}
	if keys := slices.Sorted(maps.Keys(got)); !slices.Equal(keys, want) {
		t.Errorf("protocolTypes = %v, want %v", keys, want)
	}
	if _, err := protocolTypes([]byte("| `room.created` | x |\n")); err == nil {
		t.Error("a document without §4.3 gave no error")
	}
	if _, err := protocolTypes([]byte("### 4.3 Event types\n| `room.created` | x |\n")); err == nil {
		t.Error("a document without §4.4 gave no error")
	}
}

// TestVectorParityDetectsGaps proves that each parity check fails on the gap it exists for,
// without editing a file on disk: a new §4.3 row, a type missing from the Go list, and a
// misspelt vector type.
func TestVectorParityDetectsGaps(t *testing.T) {
	doc, err := os.ReadFile(protocolPath)
	if err != nil {
		t.Fatal(err)
	}
	extraRow := bytes.Replace(doc, []byte("| `link.deleted` |"),
		[]byte("| `link.renamed` | `{cardId, linkId, title}` | |\n| `link.deleted` |"), 1)
	if bytes.Equal(extraRow, doc) {
		t.Fatal("the link.deleted row was not found in PROTOCOL.md")
	}
	got, err := protocolTypes(extraRow)
	if err != nil {
		t.Fatal(err)
	}
	if err := sameTypeSet("PROTOCOL.md §4.3", got, "AllTypes()", toSet(AllTypes())); err == nil ||
		!strings.Contains(err.Error(), "link.renamed") {
		t.Errorf("a new §4.3 row is not reported: %v", err)
	}

	if got, err = protocolTypes(doc); err != nil {
		t.Fatal(err)
	}
	fewer := maps.Clone(allTypes)
	delete(fewer, TypeLinkAdded)
	if err := sameTypeSet("PROTOCOL.md §4.3", got, "allTypes", fewer); err == nil ||
		!strings.Contains(err.Error(), TypeLinkAdded) {
		t.Errorf("a type removed from allTypes is not reported: %v", err)
	}

	misspelt := []byte(`{"name":"x","cases":[{"name":"c","events":[{"payload":{"type":"link.addd"}}],"expectedState":{}}]}`)
	f, err := checkVectorFileShape(misspelt)
	if err != nil {
		t.Fatal(err)
	}
	if typ := payloadType(f.Cases[0].Events[0].Payload); allTypes[typ] {
		t.Errorf("misspelt type %q is accepted", typ)
	}

	for name, bad := range map[string]string{
		"not JSON":           `{`,
		"no name":            `{"cases":[{"name":"c","events":[{"payload":{}}],"expectedState":{}}]}`,
		"no case":            `{"name":"x","cases":[]}`,
		"case without name":  `{"name":"x","cases":[{"events":[{"payload":{}}],"expectedState":{}}]}`,
		"case without event": `{"name":"x","cases":[{"name":"c","events":[],"expectedState":{}}]}`,
		"no expectedState":   `{"name":"x","cases":[{"name":"c","events":[{"payload":{}}]}]}`,
	} {
		if _, err := checkVectorFileShape([]byte(bad)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// TestAllTypesSorted checks AllTypes: 33 entries, sorted, unique, and a new slice on each call.
func TestAllTypesSorted(t *testing.T) {
	a := AllTypes()
	if len(a) != 33 {
		t.Fatalf("AllTypes has %d entries, want 33", len(a))
	}
	if !slices.IsSorted(a) {
		t.Errorf("AllTypes is not sorted: %v", a)
	}
	if len(slices.Compact(slices.Clone(a))) != len(a) {
		t.Errorf("AllTypes has duplicates: %v", a)
	}
	want := slices.Clone(a)
	a[0] = "changed.by.caller"
	if b := AllTypes(); !slices.Equal(b, want) {
		t.Errorf("changing the result changed the next call: %v", b)
	}
	if !slices.Equal(FormatTypes(), want) {
		t.Error("FormatTypes differs from AllTypes")
	}
}

// TestFuzzSeedsCoverAllTypes checks that the fuzz seed corpus (every vector payload) holds at
// least one event of each type, the Phase 2 types included.
func TestFuzzSeedsCoverAllTypes(t *testing.T) {
	seen := map[string]bool{}
	for _, seed := range loadEventVectorPayloads(t) {
		for _, line := range bytes.Split(seed, []byte{'\n'}) {
			seen[payloadType(line)] = true
		}
	}
	for _, typ := range AllTypes() {
		if !seen[typ] {
			t.Errorf("no fuzz seed of type %q", typ)
		}
	}
}

// TestLoadStateBrowserSnapshot checks that LoadState reads every vector state and a snapshot the
// browser wrote.
//
// testdata/browser-snapshot.json is the TypeScript serializeState (JSON.stringify(state)) of the
// richest vector case, ids.json "ids that are JavaScript prototype names" (8 event types, labels,
// assignees, dependencies, prototype-name ids, browser key order). It was made in web/ with a
// temporary test file src/model/zz-snapshot-fixture.test.ts that applies the case's events with
// apply() from initialState() and writes serializeState(state) to that path, run with
// `npx vitest run src/model/zz-snapshot-fixture.test.ts`; the file was then deleted.
func TestLoadStateBrowserSnapshot(t *testing.T) {
	t.Run("every vector state round-trips", func(t *testing.T) {
		paths, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
		if err != nil || len(paths) == 0 {
			t.Fatalf("no vector files: %v", err)
		}
		n := 0
		for _, p := range paths {
			data, err := os.ReadFile(p)
			if err != nil {
				t.Fatal(err)
			}
			var vf vectorFile
			if err := json.Unmarshal(data, &vf); err != nil {
				t.Fatal(err)
			}
			for _, c := range vf.Cases {
				st := replayCase(t, c)
				first, err := st.CanonicalJSON()
				if err != nil {
					t.Fatal(err)
				}
				loaded, err := LoadState(first, st.Limits())
				if err != nil {
					t.Fatalf("%s/%s: LoadState: %v", filepath.Base(p), c.Name, err)
				}
				again, err := loaded.CanonicalJSON()
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(first, again) {
					t.Errorf("%s/%s: CanonicalJSON → LoadState → CanonicalJSON differs", filepath.Base(p), c.Name)
				}
				n++
			}
		}
		if n == 0 {
			t.Fatal("no vector case was checked")
		}
	})

	t.Run("browser snapshot", func(t *testing.T) {
		raw, err := os.ReadFile(filepath.Join("testdata", "browser-snapshot.json"))
		if err != nil {
			t.Fatal(err)
		}
		st, err := LoadState(raw, Limits{})
		if err != nil {
			t.Fatalf("LoadState: %v", err)
		}
		got, err := st.CanonicalJSON()
		if err != nil {
			t.Fatal(err)
		}
		want, err := canonicalize(raw)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("browser snapshot changed by LoadState\n got: %s\nwant: %s", got, want)
		}
		// The snapshot is the state of the vector case it was made from.
		var vf vectorFile
		data, err := os.ReadFile(filepath.Join(vectorsDir, "ids.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, &vf); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, c := range vf.Cases {
			if c.Name != "ids that are JavaScript prototype names" {
				continue
			}
			found = true
			exp, err := canonicalize(c.ExpectedState)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, exp) {
				t.Error("browser snapshot differs from the expectedState of its vector case")
			}
		}
		if !found {
			t.Error("vector case of the browser snapshot not found")
		}
		if bytes.Equal(raw, got) {
			t.Error("the fixture is in canonical key order; it must be the browser's JSON.stringify output")
		}
	})

	t.Run("errors", func(t *testing.T) {
		for name, bad := range map[string]string{
			"invalid JSON":  `{"name":`,
			"not an object": `[]`,
			"null":          `null`,
			"null list":     `{"columns":null}`,
			"null map":      `{"cards":null}`,
			"null card":     `{"cards":{"card0000001":null}}`,
			"wrong type":    `{"lastSeq":"1"}`,
		} {
			if _, err := LoadState([]byte(bad), Limits{}); err == nil {
				t.Errorf("%s: LoadState accepted %s", name, bad)
			}
		}
	})
}

// TestIsDoneColumn checks IsDoneColumn on a done column, a column that is not done, an unknown id
// and an empty state.
func TestIsDoneColumn(t *testing.T) {
	s := newTestState(t)
	if !s.IsDoneColumn("colDone0001") {
		t.Error("colDone0001 is a done column")
	}
	if s.IsDoneColumn("colTodo0001") {
		t.Error("colTodo0001 is not a done column")
	}
	if s.IsDoneColumn("colMissing1") || s.IsDoneColumn("") {
		t.Error("an unknown column is not a done column")
	}
	if NewState(Limits{}).IsDoneColumn("colDone0001") {
		t.Error("an empty state has no done column")
	}
}

// TestColumnIndex checks ColumnIndex on every column, an unknown id and an empty state.
func TestColumnIndex(t *testing.T) {
	s := newTestState(t)
	for i, c := range s.Columns {
		if got := s.ColumnIndex(c.ColumnID); got != i {
			t.Errorf("ColumnIndex(%q) = %d, want %d", c.ColumnID, got, i)
		}
	}
	if got := s.ColumnIndex("colMissing1"); got != -1 {
		t.Errorf("unknown column: %d, want -1", got)
	}
	if got := NewState(Limits{}).ColumnIndex("colTodo0001"); got != -1 {
		t.Errorf("empty state: %d, want -1", got)
	}
}
