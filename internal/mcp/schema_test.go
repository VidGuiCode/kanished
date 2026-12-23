package mcp

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestBoardIsTheFirstInput checks the text of the schemas: a client that decodes them loses the order.
func TestBoardIsTheFirstInput(t *testing.T) {
	n := 0
	for _, d := range toolDefs() {
		if d.many == nil {
			continue
		}
		n++
		raw, err := json.Marshal(d.many.InputSchema)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), `"properties":{"board":{`) {
			t.Errorf("%s: board is not the first input: %s", d.many.Name, raw)
		}
	}
	if n != 16 {
		t.Errorf("%d tools take a board, want 16", n)
	}
}
