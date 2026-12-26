// Command kanished-load measures the speed of a Kanished server (docs/TESTING.md §6.1). It makes ten rooms
// on it, so use a server of its own with an empty data folder and high rate limits.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/VidGuiCode/kanished/internal/loadtest"
)

var runTest = loadtest.Run // tests set another

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// run returns the exit code: 0 when every judged check holds, 1 when one does not, 2 when the test could
// not run.
func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	var cfg loadtest.Config
	fs := flag.NewFlagSet("kanished-load", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.StringVar(&cfg.URL, "url", "", "origin of the server, for example http://127.0.0.1:8090 (required)")
	fs.IntVar(&cfg.Rooms, "rooms", 10, "rooms to make, at most 10")
	fs.IntVar(&cfg.Cards, "cards", 300, "cards in each room")
	fs.Float64Var(&cfg.Rate, "rate", loadtest.DefaultRate, "/mcp calls offered per second")
	fs.DurationVar(&cfg.Duration, "duration", 60*time.Second, "how long to measure")
	fs.DurationVar(&cfg.Warmup, "warmup", 10*time.Second, "how long to run before that")
	fs.IntVar(&cfg.Concurrency, "concurrency", 64, "the most /mcp calls open at once")
	fs.IntVar(&cfg.Subscribers, "subscribers", 4, "open streams in each of the first five rooms")
	fs.IntVar(&cfg.BridgeConcurrency, "bridge-concurrency", 4, "callers of each bridge")
	fs.StringVar(&cfg.Program, "program", "", "the kanished program to start as the bridge (default: built from the source with go)")
	bridge := fs.Bool("bridge", true, "measure the bridge too")
	out := fs.String("out", "", "write the table to this file too")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if cfg.URL == "" || fs.NArg() > 0 {
		fs.Usage()
		return 2
	}
	ok, err := measure(ctx, cfg, *bridge, *out, stdout)
	if err != nil {
		fmt.Fprintln(stderr, "kanished-load:", err)
		return 2
	}
	if !ok {
		return 1
	}
	return 0
}

func measure(ctx context.Context, cfg loadtest.Config, bridge bool, out string, stdout io.Writer) (ok bool, err error) {
	if !bridge {
		cfg.Program = ""
	} else if cfg.Program == "" {
		dir, err := os.MkdirTemp("", "kanished-load-")
		if err != nil {
			return false, err
		}
		defer os.RemoveAll(dir)
		if cfg.Program, err = loadtest.BuildProgram(ctx, dir); err != nil {
			return false, err
		}
	}
	res, runErr := runTest(ctx, cfg)
	if runErr != nil && !res.Measured() {
		return false, runErr
	}
	// The bridge comes last. When it fails, the rest took a minute to measure and still counts.
	table := res.Markdown()
	fmt.Fprint(stdout, table)
	if out != "" {
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return false, err
		}
		if err := os.WriteFile(out, []byte(table), 0o644); err != nil {
			return false, err
		}
	}
	return res.Pass(), runErr
}
