package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/loadtest"
)

// fakeRun makes the command return res and err, and keeps the config that it got.
func fakeRun(t *testing.T, res loadtest.Result, err error) *loadtest.Config {
	t.Helper()
	got := &loadtest.Config{}
	runTest = func(_ context.Context, cfg loadtest.Config) (loadtest.Result, error) {
		*got = cfg
		return res, err
	}
	t.Cleanup(func() { runTest = loadtest.Run })
	return got
}

func TestExitCodes(t *testing.T) {
	good := loadtest.Result{Agent: loadtest.AgentRoom{Snapshot: loadtest.SnapshotNotDue}, MCP: loadtest.Summary{Count: 1}, SSE: loadtest.Summary{Count: 1}, Targets: loadtest.DefaultTargets(60)}
	bad := good
	bad.Late = 1
	out := filepath.Join(t.TempDir(), "new", "result.md")
	for name, tc := range map[string]struct {
		res    loadtest.Result
		err    error
		args   []string
		want   int
		stdout string
		stderr string
	}{
		"good":         {good, nil, []string{"-url", "http://x", "-bridge=false", "-out", out}, 0, "| `/mcp` late ticks | 0 | 0 | Pass |", ""},
		"bad":          {bad, nil, []string{"-url", "http://x", "-bridge=false"}, 1, "| `/mcp` late ticks | 0 | 1 | Fail |", ""},
		"error":        {loadtest.Result{}, errors.New("room 1: status 429"), []string{"-url", "http://x", "-bridge=false"}, 2, "", "kanished-load: room 1: status 429"},
		"no bridge":    {good, errors.New("start the bridge: EOF"), []string{"-url", "http://x", "-bridge=false"}, 2, "| `/mcp` errors | 0 | 0 | Pass |", "kanished-load: start the bridge: EOF"},
		"no url":       {good, nil, nil, 2, "", "-url"},
		"more":         {good, nil, []string{"-url", "http://x", "y"}, 2, "", "-url"},
		"unknown flag": {good, nil, []string{"-speed", "1"}, 2, "", "-speed"},
	} {
		t.Run(name, func(t *testing.T) {
			fakeRun(t, tc.res, tc.err)
			var stdout, stderr bytes.Buffer
			if got := run(t.Context(), tc.args, &stdout, &stderr); got != tc.want {
				t.Errorf("exit code %d, want %d", got, tc.want)
			}
			if !strings.Contains(stdout.String(), tc.stdout) || !strings.Contains(stderr.String(), tc.stderr) || (tc.stdout == "") != (stdout.Len() == 0) {
				t.Errorf("stdout:\n%s\nstderr:\n%s", &stdout, &stderr)
			}
			if name == "good" {
				if text, err := os.ReadFile(out); err != nil || string(text) != stdout.String() {
					t.Errorf("the file: %v\n%s", err, text)
				}
			}
		})
	}
}

func TestDefaults(t *testing.T) {
	got := fakeRun(t, loadtest.Result{}, nil)
	run(t.Context(), []string{"-url", "http://x", "-program", "/kanished"}, &bytes.Buffer{}, &bytes.Buffer{})
	want := loadtest.Config{URL: "http://x", Rooms: 10, Cards: 300, Subscribers: 4, Rate: 60, Duration: time.Minute, Warmup: 10 * time.Second,
		Concurrency: 64, Program: "/kanished", BridgeConcurrency: 4}
	if *got != want {
		t.Errorf("config %+v, want %+v", *got, want)
	}
	run(t.Context(), []string{"-url", "http://x", "-program", "/kanished", "-bridge=false"}, &bytes.Buffer{}, &bytes.Buffer{})
	if got.Program != "" {
		t.Error("the bridge runs without being asked for")
	}
}
