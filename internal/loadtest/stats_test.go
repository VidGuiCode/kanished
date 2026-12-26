package loadtest

import (
	"strings"
	"testing"
	"time"
)

const ms = time.Millisecond

func TestSummarize(t *testing.T) {
	if got := Summarize(nil, time.Second); got != (Summary{}) {
		t.Errorf("no samples: %+v", got)
	}
	one := Summary{Count: 1, P50: 7 * ms, P95: 7 * ms, P99: 7 * ms, Max: 7 * ms, PerSecond: 0.5}
	if got := Summarize([]Sample{{Dur: 7 * ms}}, 2*time.Second); got != one {
		t.Errorf("one sample: %+v", got)
	}

	var samples []Sample
	for i := 100; i >= 1; i-- { // not in order
		samples = append(samples, Sample{Dur: time.Duration(i) * ms})
	}
	want := Summary{Count: 100, P50: 50 * ms, P95: 95 * ms, P99: 99 * ms, Max: 100 * ms, PerSecond: 10}
	if got := Summarize(samples, 10*time.Second); got != want {
		t.Errorf("100 samples: %+v", got)
	}
	if samples[0].Dur != 100*ms {
		t.Error("the samples were sorted in place")
	}

	samples = append(samples, Sample{Dur: time.Hour, Err: true, Why: "first"}, Sample{Dur: time.Hour, Err: true, Why: "second"})
	want.Errors, want.Why = 2, "first"
	if got := Summarize(samples, 10*time.Second); got != want {
		t.Errorf("with errors: %+v", got)
	}
	if got, want := Summarize(samples[100:], time.Second), (Summary{Errors: 2, Why: "first"}); got != want {
		t.Errorf("only errors: %+v", got)
	}
}

// good is a result in which every judged check holds, with a speed far from the one of the PRD.
func good() Result {
	return Result{
		Config:  Config{Rooms: 10, Cards: 300, Rate: 200, Duration: time.Minute, Program: "kanished"},
		Agent:   AgentRoom{Boards: Summary{Count: 20, P95: 30 * ms}, Change: Sample{Dur: 40 * ms}, Snapshot: SnapshotWritten},
		MCP:     Summary{Count: 60, PerSecond: 1, P50: time.Second, P95: 2 * time.Second, P99: 3 * time.Second, Max: 4 * time.Second},
		SSE:     Summary{Count: 1200, P95: 999 * ms, Max: 999 * ms},
		Bridge:  Summary{Count: 100, PerSecond: 25, P50: 5 * ms, P95: 6 * ms, P99: 7 * ms},
		Targets: DefaultTargets(200),
	}
}

func TestResultPass(t *testing.T) {
	if r := good(); !r.Pass() {
		t.Errorf("a good result fails:\n%s", r.Markdown())
	}
	for name, spoil := range map[string]func(*Result){
		"/mcp errors":            func(r *Result) { r.MCP.Errors = 1 },
		"no /mcp call":           func(r *Result) { r.MCP = Summary{} },
		"late":                   func(r *Result) { r.Late = 1 },
		"bridge errors":          func(r *Result) { r.Bridge.Errors = 1 },
		"only bridge errors":     func(r *Result) { r.Bridge = Summary{Errors: 1} },
		"no bridge call":         func(r *Result) { r.Bridge = Summary{} },
		"SSE p95":                func(r *Result) { r.SSE.P95 = time.Second },
		"SSE max":                func(r *Result) { r.SSE.Max = time.Second },
		"SSE errors":             func(r *Result) { r.SSE.Errors = 1 },
		"no SSE sample":          func(r *Result) { r.SSE = Summary{} },
		"snapshot not written":   func(r *Result) { r.Agent.Snapshot = SnapshotMissing },
		"snapshot never checked": func(r *Result) { r.Agent = AgentRoom{} },
		"agent room errors":      func(r *Result) { r.Agent.Boards.Errors = 1 },
		"agent room change":      func(r *Result) { r.Agent.Change.Err = true },
	} {
		r := good()
		if spoil(&r); r.Pass() {
			t.Errorf("%s: the result passes", name)
		}
	}
	r := good()
	r.Bridge, r.Config.Program, r.Agent = Summary{}, "", AgentRoom{Snapshot: SnapshotNotDue}
	if !r.Pass() || strings.Contains(r.Markdown(), "bridge") || strings.Contains(r.Markdown(), "| snapshot") || strings.Contains(r.Markdown(), "| room without") {
		t.Errorf("without a bridge and a room for the snapshot:\n%s", r.Markdown())
	}
	// What is not judged is said.
	const notChecked = "\nNot checked: that the server writes a snapshot. It needs at least 2 rooms with 500 events in each, about 250 cards.\n"
	if small, full := r.Markdown(), good().Markdown(); !strings.Contains(small, notChecked) || strings.Contains(full, "Not checked") {
		t.Errorf("the line about the snapshot:\n%s\n%s", small, full)
	}
}

func TestResultMarkdown(t *testing.T) {
	r := good()
	r.MCP.PerSecond, r.MCP.Errors, r.MCP.Why = 47.34, 3, "get_board: The server\nis busy."
	r.Agent.Change = Sample{Dur: 40 * ms, Err: true, Why: "move_card: no"}
	r.Bridge.Count = 0
	text := r.Markdown()
	for _, line := range []string{
		"| Check | Target | Measured | Pass |",
		"| `/mcp` requests/s | set by the owner | 47.3 (offered: 200) |  |",
		"| `/mcp` p50 | set by the owner | 1000.0 ms |  |",
		"| `/mcp` p95 | set by the owner | 2000.0 ms (for comparison: 100 ms) |  |",
		"| `/mcp` p99 | set by the owner | 3000.0 ms |  |",
		"| `/mcp` errors | 0 | 3 | Fail |",
		"| `/mcp` late ticks | 0 | 0 | Pass |",
		"| room without a snapshot, before the load: `get_board` p95 | set by the owner | 30.0 ms |  |",
		"| the `move_card` after which the server writes it | set by the owner | 40.0 ms |  |",
		"| errors in that room | 0 | 1 | Fail |",
		"| snapshot written there by the server | yes | written | Pass |",
		"| bridge calls/s | set by the owner | 25.0 |  |",
		"| bridge p50 | set by the owner | 5.0 ms |  |",
		"| bridge p95 | set by the owner | 6.0 ms |  |",
		"| bridge p99 | set by the owner | 7.0 ms |  |",
		"| bridge errors | 0 | 0 (no call was answered) | Fail |",
		"| SSE delivery p95 | < 1000.0 ms | 999.0 ms | Pass |",
		"| SSE delivery max | < 1000.0 ms | 999.0 ms | Pass |",
		"| SSE errors | 0 | 0 | Pass |",
		"First error (/mcp): get_board: The server is busy.",
		"First error (room without a snapshot): move_card: no",
	} {
		if !strings.Contains("\n"+text, "\n"+line+"\n") {
			t.Errorf("no line %q in\n%s", line, text)
		}
	}
}
