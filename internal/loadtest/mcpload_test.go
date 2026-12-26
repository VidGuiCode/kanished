package loadtest

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/bridge"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/mcp"
)

// TestMain is also the program that RunBridge starts: the bridge without the command line around it.
func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == "mcp" {
		if err := serveBridge(context.Background()); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func serveBridge(ctx context.Context) error {
	tok, err := crypto.ParseToken(os.Getenv("KANISHED_TOKEN"))
	if err != nil {
		return err
	}
	room, err := bridge.New(tok, bridge.Options{})
	if err != nil {
		return err
	}
	id, err := room.Identity(ctx)
	if err != nil {
		return err
	}
	return mcp.NewServer(room, id, mcp.Options{}).Run(ctx, &mcpsdk.StdioTransport{})
}

// TestRunShort is a whole run against a server in this process.
func TestRunShort(t *testing.T) {
	cfg := small(startServer(t), 1)
	var err error
	if cfg.Program, err = os.Executable(); err != nil {
		t.Fatal(err)
	}
	cfg.Duration = 1500 * time.Millisecond // two changes in the room
	res, err := Run(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if res.MCP.Count+res.Late != 30 || res.MCP.Count == 0 || res.MCP.Errors > 0 {
		t.Errorf("/mcp: %d calls, %d late, %d errors (%s); want 30 calls", res.MCP.Count, res.Late, res.MCP.Errors, res.MCP.Why)
	}
	if res.SSE.Count != 2*2 || res.SSE.Errors > 0 {
		t.Errorf("SSE: %d deliveries, %d errors (%s); want 4", res.SSE.Count, res.SSE.Errors, res.SSE.Why)
	}
	if res.Bridge.Count == 0 || res.Bridge.Errors > 0 {
		t.Errorf("bridge: %d calls, %d errors (%s)", res.Bridge.Count, res.Bridge.Errors, res.Bridge.Why)
	}
	if res.Agent != (AgentRoom{Snapshot: SnapshotNotDue}) {
		t.Errorf("the only room has a snapshot: %+v", res.Agent)
	}
}

func TestRunErrors(t *testing.T) {
	cfg := small(startServer(t), 1)
	rooms := setup(t, cfg)
	cfg.Program = "/no/such/program"
	if _, _, err := RunBridge(t.Context(), cfg, rooms); err == nil || !strings.HasPrefix(err.Error(), "start the bridge: ") {
		t.Errorf("a program that is not there: %v", err)
	}
	cfg.Program = os.Args[0]
	other := []Room{rooms[0]}
	other[0].Local.URL = "http://127.0.0.1:1"
	if _, _, err := RunBridge(t.Context(), cfg, other); err == nil || !strings.HasPrefix(err.Error(), "start the bridge: ") || !strings.Contains(err.Error(), "; it said: ") ||
		!strings.Contains(err.Error(), "127.0.0.1:1") || strings.Contains(err.Error(), other[0].Local.String()) {
		t.Errorf("a bridge that ends at its start: %v", err)
	}
	// The first call loads the board. It is not measured, so it has to work.
	other[0].Local.URL = proxy(t, cfg.URL, func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/events") || strings.HasSuffix(r.URL.Path, "/snapshot") {
			w.WriteHeader(http.StatusTeapot)
			return true
		}
		return false
	})
	if samples, _, err := RunBridge(t.Context(), cfg, other); err == nil || !strings.HasPrefix(err.Error(), "the first call of the bridge: get_board: ") || len(samples) > 0 {
		t.Errorf("a board that does not load: %v, %d samples", err, len(samples))
	}
	other[0].AI = crypto.AIToken{1}
	if _, err := RunMCP(t.Context(), cfg, other); err == nil || !strings.HasPrefix(err.Error(), "connect to /mcp: ") || strings.Contains(err.Error(), other[0].AI.String()) {
		t.Errorf("a wrong token: %v", err)
	}
}

// TestCallToolError: an error of a tool is an error of the sample.
func TestCallToolError(t *testing.T) {
	cfg := small(startServer(t), 1)
	rooms := setup(t, cfg)
	rooms[0].CardIDs = []string{"AAAAAAAAAAA"} // no such card
	cfg.Duration = 2 * time.Second
	run, err := RunMCP(t.Context(), cfg, rooms)
	if err != nil {
		t.Fatal(err)
	}
	bad := Summarize(run.Samples, run.Elapsed)
	if bad.Errors == 0 || bad.Count == 0 || !strings.Contains(bad.Why, "Card AAAAAAAAAAA not found") {
		t.Errorf("%d good calls, %d errors, the first: %s", bad.Count, bad.Errors, bad.Why)
	}
}

// TestDispatcherLate runs on a fake clock: ten ticks in a second and calls of 250 ms, one at a time.
func TestDispatcherLate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg := Config{Rate: 10, Duration: time.Second, Warmup: 500 * time.Millisecond, Concurrency: 1}
		prepared, sent := 0, 0
		run := openLoop(t.Context(), cfg, func() func(context.Context) Sample {
			prepared++
			return func(context.Context) Sample {
				sent++
				time.Sleep(250 * time.Millisecond)
				return Sample{Dur: 250 * time.Millisecond}
			}
		})
		// Sent at 0, 300, 600, 900 and 1200 ms. The first two belong to the warm-up of 500 ms.
		if prepared != 15 || sent != 5 || len(run.Samples) != 3 || run.Late != 7 || run.Elapsed != time.Second {
			t.Errorf("%d ticks, %d sent, %d samples, %d late in %s", prepared, sent, len(run.Samples), run.Late, run.Elapsed)
		}
	})
}

func TestDispatcherStops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
		defer cancel()
		run := openLoop(ctx, Config{Rate: 10, Duration: time.Hour, Concurrency: 5}, func() func(context.Context) Sample {
			return func(context.Context) Sample { return Sample{} }
		})
		if len(run.Samples) != 3 || run.Late != 0 {
			t.Errorf("%d samples, %d late", len(run.Samples), run.Late)
		}
	})
}

func TestToolWeights(t *testing.T) {
	r, n := newRandom(0), map[string]int{}
	for range 10_000 {
		n[pickTool(r)]++
	}
	for tool, want := range map[string]int{"get_board": 7000, "get_card": 2000, "move_card": 1000} {
		if d := n[tool] - want; d < -200 || d > 200 {
			t.Errorf("%s: %d of 10000, want %d", tool, n[tool], want)
		}
	}
	if len(n) != 3 {
		t.Errorf("tools: %v", n)
	}
}
