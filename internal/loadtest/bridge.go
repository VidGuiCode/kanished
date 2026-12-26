package loadtest

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/logging"
)

// BuildProgram builds the kanished program of this source tree into dir and returns its path.
func BuildProgram(ctx context.Context, dir string) (string, error) {
	path := filepath.Join(dir, "kanished")
	if runtime.GOOS == "windows" {
		path += ".exe"
	}
	build := exec.CommandContext(ctx, "go", "build", "-o", path, "github.com/VidGuiCode/kanished/cmd/kanished")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		return "", fmt.Errorf("build the bridge: %w\n%s", err, out)
	}
	return path, nil
}

// lastLine keeps the end of what a program writes to stderr.
type lastLine struct {
	mu   sync.Mutex
	text []byte
}

func (l *lastLine) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text = append(l.text, p...)
	l.text = slices.Delete(l.text, 0, max(0, len(l.text)-1000))
	return len(p), nil
}

// quote returns the last line for the end of an error, "" when nothing was written.
func (l *lastLine) quote() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	lines := strings.Split(strings.TrimSpace(string(l.text)), "\n")
	if last := lines[len(lines)-1]; last != "" {
		return "; it said: " + logging.Redact(last)
	}
	return ""
}

// RunBridge starts one bridge (`kanished mcp`) for each room, as an agent on a person's own computer does,
// and calls its tools with cfg.BridgeConcurrency callers, each as fast as the answers come, for
// cfg.Duration. elapsed is the time until the last answer.
func RunBridge(ctx context.Context, cfg Config, rooms []Room) (samples []Sample, elapsed time.Duration, err error) {
	sessions := make([]*mcpsdk.ClientSession, len(rooms))
	for i, r := range rooms {
		cmd := exec.Command(cfg.Program, "mcp") // it ends when its input is closed, also when this process dies
		cmd.Env = append(os.Environ(), "KANISHED_TOKEN="+r.Local.String())
		var said lastLine
		cmd.Stderr = &said
		s, err := connectMCP(ctx, &mcpsdk.CommandTransport{Command: cmd})
		if err != nil {
			return nil, 0, fmt.Errorf("start the bridge: %w%s", err, said.quote())
		}
		defer func() { _ = s.Close() }()
		sessions[i] = s
		// The first call loads the whole board. An agent does that once, so it is not measured.
		if first := callTool(ctx, s, i, &mcpsdk.CallToolParams{Name: "get_board"}); first.Err {
			return nil, 0, fmt.Errorf("the first call of the bridge: %s", first.Why)
		}
	}
	var mu sync.Mutex // guards samples
	var wg sync.WaitGroup
	start := time.Now()
	for i, r := range rooms {
		for caller := range cfg.BridgeConcurrency {
			wg.Go(func() {
				random := newRandom(uint64(1 + i*cfg.BridgeConcurrency + caller))
				var mine []Sample
				for ctx.Err() == nil && time.Since(start) < cfg.Duration {
					mine = append(mine, callTool(ctx, sessions[i], i, pickCall(random, r)))
				}
				mu.Lock()
				defer mu.Unlock()
				samples = append(samples, mine...)
			})
		}
	}
	wg.Wait()
	return samples, time.Since(start), ctx.Err()
}
