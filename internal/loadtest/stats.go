package loadtest

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/VidGuiCode/kanished/internal/mcp"
)

// Sample is one measured call or delivery. Why says what went wrong when Err is set; it never holds a
// secret or a token.
type Sample struct {
	Dur  time.Duration
	Err  bool
	Why  string
	Room int // index of the room
}

// Summary describes the samples of one run. Count, the percentiles and PerSecond are of the samples
// without an error.
type Summary struct {
	Count, Errors      int
	P50, P95, P99, Max time.Duration
	PerSecond          float64
	Why                string // the first error
}

// Summarize counts samples and takes nearest-rank percentiles. elapsed is the wall time of the run.
func Summarize(samples []Sample, elapsed time.Duration) Summary {
	var s Summary
	var durs []time.Duration
	for _, x := range samples {
		if !x.Err {
			durs = append(durs, x.Dur)
			continue
		}
		if s.Errors++; s.Why == "" {
			s.Why = x.Why
		}
	}
	s.Count = len(durs)
	if s.Count == 0 {
		return s
	}
	slices.Sort(durs)
	rank := func(percent int) time.Duration { return durs[(percent*len(durs)+99)/100-1] }
	s.P50, s.P95, s.P99, s.Max = rank(50), rank(95), rank(99), durs[len(durs)-1]
	if elapsed > 0 {
		s.PerSecond = float64(s.Count) / elapsed.Seconds()
	}
	return s
}

// Targets are the numbers a result is shown with. Only SSEMax is judged: the target for the speed of MCP
// is set by the owner from what was measured.
type Targets struct {
	MCPRate        float64 // the offered load
	MCPP95, SSEMax time.Duration
}

// DefaultTargets are those of PRD §5.
func DefaultTargets(rate float64) Targets {
	return Targets{MCPRate: rate, MCPP95: 100 * time.Millisecond, SSEMax: time.Second}
}

// What became of the room that begins without a snapshot (AgentRoom.Snapshot).
const (
	SnapshotWritten = "written"
	SnapshotMissing = "missing"
	SnapshotNotDue  = "not due" // no such room, or it had too few events
)

// Result is what a run measured.
type Result struct {
	Config  Config
	Agent   AgentRoom // the room that begins without a snapshot
	MCP     Summary
	Late    int // calls that were not sent because Config.Concurrency calls were open
	SSE     Summary
	Bridge  Summary // zero when the bridge was not measured
	Targets Targets
}

// Measured reports whether the result has numbers worth showing after an error.
func (r Result) Measured() bool { return r.MCP.Count+r.MCP.Errors > 0 }

// check is one row of the table. judged is false for a number that is only measured.
type check struct {
	name, target, measured string
	judged, ok             bool
}

func (r Result) checks() []check {
	const byOwner = "set by the owner"
	ms := func(d time.Duration) string { return fmt.Sprintf("%.1f ms", float64(d)/float64(time.Millisecond)) }
	measured := func(name, value string) check { return check{name: name, target: byOwner, measured: value} }
	none := func(name string, n int) check {
		return check{name: name, target: "0", measured: fmt.Sprint(n), judged: true, ok: n == 0}
	}
	// Without a single answer there is nothing to be content with.
	answered := func(name string, s Summary) check {
		c := none(name, s.Errors)
		if s.Count == 0 {
			c.measured, c.ok = c.measured+" (no call was answered)", false
		}
		return c
	}
	speed := func(path, unit string, s Summary) []check {
		return []check{
			measured(path+" "+unit+"/s", fmt.Sprintf("%.1f", s.PerSecond)),
			measured(path+" p50", ms(s.P50)),
			measured(path+" p95", ms(s.P95)),
			measured(path+" p99", ms(s.P99)),
			answered(path+" errors", s),
		}
	}
	rows := speed("`/mcp`", "requests", r.MCP)
	rows[0].measured += fmt.Sprintf(" (offered: %g)", r.Targets.MCPRate)
	rows[2].measured += fmt.Sprintf(" (for comparison: %d ms)", r.Targets.MCPP95.Milliseconds())
	rows = append(rows, none("`/mcp` late ticks", r.Late))
	if a := r.Agent; a.Snapshot != SnapshotNotDue {
		if a.Change.Err {
			a.Boards.Errors++
		}
		rows = append(rows,
			measured("room without a snapshot, before the load: `get_board` p95", ms(a.Boards.P95)),
			measured("the `move_card` after which the server writes it", ms(a.Change.Dur)),
			answered("errors in that room", a.Boards),
			check{name: "snapshot written there by the server", target: "yes", measured: a.Snapshot, judged: true, ok: a.Snapshot == SnapshotWritten})
	}
	if r.Config.Program != "" {
		rows = append(rows, speed("bridge", "calls", r.Bridge)...)
	}
	delivery := func(name string, d time.Duration) check {
		return check{name: name, target: "< " + ms(r.Targets.SSEMax), measured: ms(d), judged: true, ok: r.SSE.Count > 0 && d < r.Targets.SSEMax}
	}
	return append(rows, delivery("SSE delivery p95", r.SSE.P95), delivery("SSE delivery max", r.SSE.Max), none("SSE errors", r.SSE.Errors))
}

// Pass reports whether every judged check holds: calls were answered and none failed, no call was late, and
// every change arrived in time. The speed of MCP is not judged.
func (r Result) Pass() bool {
	return !slices.ContainsFunc(r.checks(), func(c check) bool { return c.judged && !c.ok })
}

// Markdown returns the table of the result.
func (r Result) Markdown() string {
	var b strings.Builder
	b.WriteString("| Check | Target | Measured | Pass |\n|---|---|---|---|\n")
	for _, c := range r.checks() {
		verdict := ""
		if c.judged {
			verdict = map[bool]string{true: "Pass", false: "Fail"}[c.ok]
		}
		fmt.Fprintf(&b, "| %s | %s | %s | %s |\n", c.name, c.target, c.measured, verdict)
	}
	fmt.Fprintf(&b, "\n%d rooms of %d cards, %g calls/s offered for %s after %s of warm-up, %d SSE samples\n",
		r.Config.Rooms, r.Config.Cards, r.Config.Rate, r.Config.Duration, r.Config.Warmup, r.SSE.Count)
	if r.Agent.Snapshot == SnapshotNotDue {
		fmt.Fprintf(&b, "\nNot checked: that the server writes a snapshot. It needs at least 2 rooms with %d events in each, about %d cards.\n",
			mcp.SnapshotEvery, mcp.SnapshotEvery/2)
	}
	for _, p := range []struct{ name, why string }{{"room without a snapshot", cmp.Or(r.Agent.Boards.Why, r.Agent.Change.Why)}, {"/mcp", r.MCP.Why}, {"bridge", r.Bridge.Why}, {"SSE", r.SSE.Why}} {
		if p.why != "" {
			fmt.Fprintf(&b, "\nFirst error (%s): %s\n", p.name, strings.Join(strings.Fields(p.why), " "))
		}
	}
	return b.String()
}
