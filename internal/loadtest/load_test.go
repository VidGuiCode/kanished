//go:build load

package loadtest

import (
	"flag"
	"testing"
	"time"
)

var rate = flag.Float64("rate", DefaultRate, "/mcp calls offered per second")

// TestLoad is the run of cmd/kanished-load with the server in the same process, for the profiles of
// `go test` (docs/CONVENTIONS.md §Verification commands). It shares the processors with the server, so the
// numbers that count are those of the command.
func TestLoad(t *testing.T) {
	program, err := BuildProgram(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	res, err := Run(t.Context(), Config{URL: startServer(t), Rooms: 10, Cards: 300, Subscribers: 4, Rate: *rate,
		Duration: 60 * time.Second, Warmup: 10 * time.Second, Concurrency: 64, Program: program, BridgeConcurrency: 4})
	if err != nil {
		t.Fatal(err)
	}
	t.Log("\n" + res.Markdown())
	if !res.Pass() {
		t.Error("a judged check failed")
	}
}
