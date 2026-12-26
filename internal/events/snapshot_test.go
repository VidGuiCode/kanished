package events

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// snapshotVectors is testdata/vectors/snapshots/content.json: snapshot plaintexts with the hand
// written answer of PROTOCOL.md §5/§6.3. web/src/model/snapshot.test.ts runs the same file.
type snapshotVectors struct {
	Cases []struct {
		Name     string `json:"name"`
		Snapshot string `json:"snapshot"`
		Valid    bool   `json:"valid"`
	} `json:"cases"`
}

func TestLoadStateVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "vectors", "snapshots", "content.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vf snapshotVectors
	if err := json.Unmarshal(data, &vf); err != nil {
		t.Fatal(err)
	}
	if len(vf.Cases) < 40 {
		t.Fatalf("only %d cases", len(vf.Cases))
	}
	valid := 0
	for _, c := range vf.Cases {
		st, err := LoadState([]byte(c.Snapshot), Limits{})
		switch {
		case c.Valid && err != nil:
			t.Errorf("%s: refused: %v", c.Name, err)
		case !c.Valid && err == nil:
			t.Errorf("%s: accepted", c.Name)
		case c.Valid:
			valid++
			if _, err := st.CanonicalJSON(); err != nil {
				t.Errorf("%s: CanonicalJSON: %v", c.Name, err)
			}
		}
	}
	if valid == 0 || valid == len(vf.Cases) {
		t.Fatalf("the file needs valid and invalid cases (valid %d of %d)", valid, len(vf.Cases))
	}
}

// TestLoadStateExactKeys checks the decoding rules of P3-11 directly: a key that differs only in
// case is an unknown key, and of a duplicate key the last one replaces the first, also for an
// object (encoding/json v2 would merge the two objects).
func TestLoadStateExactKeys(t *testing.T) {
	base := `{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":5,"members":{"AAAAAAAAAAA":{"kind":"human","name":"Ana"}},"name":"Room"}`
	st, err := LoadState([]byte(base), Limits{})
	if err != nil {
		t.Fatalf("base: %v", err)
	}
	if st.Name != "Room" || st.LastSeq != 5 || st.Members["AAAAAAAAAAA"].Name != "Ana" {
		t.Fatalf("base decoded wrong: %+v", st)
	}
	for name, tc := range map[string]struct {
		text  string
		valid bool
	}{
		"wrong case":          {strings.Replace(base, `"name":"Room"`, `"NAME":"Room"`, 1), false},
		"wrong case added":    {strings.Replace(base, `"name":"Room"`, `"name":"Room","Name":"x"`, 1), false},
		"duplicate last wins": {strings.Replace(base, `"name":"Room"`, `"name":"  ","name":"Room"`, 1), true},
		"duplicate object replaced": {strings.Replace(base, `"members":{`,
			`"members":{"AAAAAAAAAAA":{"kind":"human","name":"Ana","x":1}},"members":{`, 1), true},
		"trailing data": {base + " 1", false},
		"empty":         {"", false},
	} {
		_, err := LoadState([]byte(tc.text), Limits{})
		if (err == nil) != tc.valid {
			t.Errorf("%s: err = %v, want valid %v", name, err, tc.valid)
		}
	}
	// The kept value is the last one.
	st, err = LoadState([]byte(strings.Replace(base, `"name":"Room"`, `"name":"First","name":"Room"`, 1)), Limits{})
	if err != nil || st.Name != "Room" {
		t.Fatalf("duplicate name: %v %q, want Room", err, st.Name)
	}
}

// TestLoadStateNumbers checks JavaScript number rules: 3.0 is the integer 3, 1.5 and a number
// beyond float64 are not integers, -0 is 0.
func TestLoadStateNumbers(t *testing.T) {
	tpl := `{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":LAST,"members":{},"name":""}`
	for last, valid := range map[string]bool{"3.0": true, "3e0": true, "1.5": false, "1e400": false, "-1e400": false, "-0": false, "9007199254740991": true} {
		_, err := LoadState([]byte(strings.Replace(tpl, "LAST", last, 1)), Limits{})
		if (err == nil) != valid {
			t.Errorf("lastSeq %s: err = %v, want valid %v", last, err, valid)
		}
	}
	if n, ok := asInt(math.Inf(1)); ok {
		t.Errorf("asInt(+Inf) = %d, true", n)
	}
}

// TestLoadStateLimits checks that the given limits are kept and zero limits become the defaults.
func TestLoadStateLimits(t *testing.T) {
	text := `{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":1,"members":{},"name":""}`
	st, err := LoadState([]byte(text), Limits{MaxCardsPerRoom: 7, MaxColumnsPerBoard: 3})
	if err != nil || st.Limits() != (Limits{MaxCardsPerRoom: 7, MaxColumnsPerBoard: 3}) {
		t.Fatalf("limits: %v %+v", err, st)
	}
	st, err = LoadState([]byte(text), Limits{})
	if err != nil || st.Limits() != (Limits{MaxCardsPerRoom: DefaultMaxCardsPerRoom, MaxColumnsPerBoard: DefaultMaxColumnsPerBoard}) {
		t.Fatalf("default limits: %v %+v", err, st)
	}
}

// TestLoadStateSizeGuard checks the 8 MiB guard in UTF-16 units: an astral character counts two.
func TestLoadStateSizeGuard(t *testing.T) {
	if utf16Len([]byte("a😀é")) != 4 {
		t.Fatalf("utf16Len = %d, want 4", utf16Len([]byte("a😀é")))
	}
	big := `{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":1,"members":{},"name":"` +
		strings.Repeat(" ", maxSnapshotText) + `"}`
	if _, err := LoadState([]byte(big), Limits{}); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatalf("a text over 8 MiB: err = %v", err)
	}
	// As many bytes, but a third of the units: the name is too long, not the text.
	wide := strings.Replace(big, strings.Repeat(" ", maxSnapshotText), strings.Repeat("€", maxSnapshotText/3+1), 1)
	if _, err := LoadState([]byte(wide), Limits{}); len(wide) <= maxSnapshotText || err == nil || strings.Contains(err.Error(), "too large") {
		t.Fatalf("a text of %d bytes: err = %v", len(wide), err)
	}
}

// TestLoadStateErrorsHaveNoContent checks that a refused snapshot's error holds none of its text.
func TestLoadStateErrorsHaveNoContent(t *testing.T) {
	for _, text := range []string{
		`{"name":"Secret plan"`,
		`{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":1,"members":{"Secret plan":{"kind":"human","name":"x"}},"name":""}`,
		`{"audit":[],"cards":{},"columns":[],"ignored":0,"labels":{},"lastSeq":1,"members":{},"name":"Secret plan "}`,
	} {
		_, err := LoadState([]byte(text), Limits{})
		if err == nil || strings.Contains(err.Error(), "Secret") {
			t.Errorf("err = %v", err)
		}
	}
}
