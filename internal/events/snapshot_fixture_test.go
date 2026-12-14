package events

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

// goCanonicalPath is the cross-language fixture of P3-11: the Go canonical JSON of the final state
// of the first case of every event vector file. web/src/model/snapshot-go.test.ts loads each one
// with parseSnapshotState and checks that serializeState gives the same bytes.
const goCanonicalPath = "../../testdata/vectors/snapshots/go-canonical.json"

// goCanonicalEntry is one fixture entry.
type goCanonicalEntry struct {
	Name      string `json:"name"`
	Canonical string `json:"canonical"`
}

// buildGoCanonical replays the first case of every vector file except invalid.json.
func buildGoCanonical(t *testing.T) []goCanonicalEntry {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(vectorsDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(paths)
	var out []goCanonicalEntry
	for _, p := range paths {
		base := filepath.Base(p)
		if base == "invalid.json" {
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		var vf vectorFile
		if err := json.Unmarshal(data, &vf); err != nil {
			t.Fatal(err)
		}
		if len(vf.Cases) == 0 {
			t.Fatalf("%s has no case", base)
		}
		c := vf.Cases[0]
		canonical, err := replayCase(t, c).CanonicalJSON()
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, goCanonicalEntry{Name: base + "/" + c.Name, Canonical: string(canonical)})
	}
	return out
}

// TestGoCanonicalFixture compares the Go canonical states with the committed fixture. With
// -update it writes the fixture instead (go test ./internal/events -run TestGoCanonicalFixture -update).
func TestGoCanonicalFixture(t *testing.T) {
	got := buildGoCanonical(t)
	if len(got) < 10 {
		t.Fatalf("only %d vector files", len(got))
	}
	raw, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	if *update {
		if err := os.WriteFile(goCanonicalPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(goCanonicalPath)
	if os.IsNotExist(err) {
		t.Fatalf("%s is missing; create it with: go test ./internal/events -run TestGoCanonicalFixture -update", goCanonicalPath)
	}
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(bytes.ReplaceAll(want, []byte("\r\n"), []byte("\n")), raw) {
		t.Fatalf("%s is out of date; rewrite it with: go test ./internal/events -run TestGoCanonicalFixture -update", goCanonicalPath)
	}
	// Every Go canonical state is a snapshot Go itself accepts, and it loads back to the same bytes.
	for _, e := range got {
		st, err := LoadState([]byte(e.Canonical), Limits{})
		if err != nil {
			t.Errorf("%s: LoadState: %v", e.Name, err)
			continue
		}
		again, err := st.CanonicalJSON()
		if err != nil || string(again) != e.Canonical {
			t.Errorf("%s: LoadState → CanonicalJSON changed the bytes", e.Name)
		}
	}
}
