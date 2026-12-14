package events

import (
	"encoding/json"
	"maps"
	"os"
	"slices"
	"testing"
)

// formatVectorPath is the shared format vector of PROTOCOL.md §13 (Go and TS read it).
const formatVectorPath = "../../testdata/vectors/format.json"

// formatVector is testdata/vectors/format.json: the format version and every event type of it.
type formatVector struct {
	FormatVersion int      `json:"formatVersion"`
	Types         []string `json:"types"`
}

// readFormatVector reads the format vector from disk.
func readFormatVector(t *testing.T) formatVector {
	t.Helper()
	b, err := os.ReadFile(formatVectorPath)
	if err != nil {
		t.Fatalf("read %s: %v", formatVectorPath, err)
	}
	var v formatVector
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatalf("parse %s: %v", formatVectorPath, err)
	}
	return v
}

// TestFormatVector checks the shared format vector against this package: the listed version is
// FormatVersion and the listed types are exactly FormatTypes() (PROTOCOL.md §4.6, §13). The list
// is written by hand from PROTOCOL.md §4.3, so a type added to one side only fails here.
func TestFormatVector(t *testing.T) {
	v := readFormatVector(t)
	if v.FormatVersion != FormatVersion {
		t.Errorf("format.json formatVersion = %d, want %d (events.FormatVersion)", v.FormatVersion, FormatVersion)
	}
	got := FormatTypes()
	if !slices.Equal(v.Types, got) {
		for i := 0; i < len(v.Types) || i < len(got); i++ {
			var want, have string
			if i < len(v.Types) {
				want = v.Types[i]
			}
			if i < len(got) {
				have = got[i]
			}
			if want != have {
				t.Fatalf("format.json types differ at %d: file %q, FormatTypes %q (file %d types, Go %d)",
					i, want, have, len(v.Types), len(got))
			}
		}
		t.Fatalf("format.json types differ: file %d types, FormatTypes %d", len(v.Types), len(got))
	}
	if !slices.IsSorted(v.Types) {
		t.Error("format.json types are not sorted by byte order")
	}
	for i := 1; i < len(v.Types); i++ {
		if v.Types[i] == v.Types[i-1] {
			t.Errorf("format.json lists %q twice", v.Types[i])
		}
	}

	// The comparison above is exact: a type of the file that the Go side does not know, and a
	// type the Go side knows that the file lacks, both fail it. Proven on a copy, never by
	// editing the file.
	missing := slices.Clone(v.Types)
	missing[len(missing)/2] = "card.invented"
	if slices.Equal(missing, got) {
		t.Error("a format.json list with one unknown type still matches FormatTypes(): the check is not exact")
	}
	extra := slices.Clone(got)
	extra[len(extra)/2] = "card.invented"
	if slices.Equal(v.Types, extra) {
		t.Error("FormatTypes with one extra type still matches format.json: the check is not exact")
	}
	if !slices.Equal(FormatTypes(), got) {
		t.Error("FormatTypes is not stable across calls")
	}
}

// TestEventTypeListsMatch checks that phase1Types (the types Validate accepts) and allTypes (the
// types of PROTOCOL.md §4.3, which the vector runner and FormatTypes use) hold the same event
// types. Both lists are written by hand, so a new type must not land in one of them only: Validate
// would refuse a type the vectors use, or accept a type no vector file may name.
func TestEventTypeListsMatch(t *testing.T) {
	all := slices.Sorted(maps.Keys(allTypes))
	phase1 := slices.Sorted(maps.Keys(phase1Types))
	for _, typ := range all {
		if !phase1Types[typ] {
			t.Errorf("%q is in allTypes only: Validate would refuse it", typ)
		}
	}
	for _, typ := range phase1 {
		if !allTypes[typ] {
			t.Errorf("%q is in phase1Types only: the vector runner and FormatTypes would not know it", typ)
		}
	}
	if !slices.Equal(all, phase1) {
		t.Errorf("the two event type lists differ:\n allTypes:    %v\n phase1Types: %v", all, phase1)
	}
}
