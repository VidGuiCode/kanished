package main

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/logging"
)

// TestMisplacedTokenIsNotPrinted: a token in the wrong place never reaches stderr, which MCP clients
// keep in log files.
func TestMisplacedTokenIsNotPrinted(t *testing.T) {
	const tok = "kan_local_SECRETSECRET"
	for _, args := range [][]string{
		{tok},
		{"SECRETSECRET"},
		{"serve", tok},
		{"mcp", tok},
		{"mcp", "--" + tok},
		{"mcp", "--" + tok + "=x"},
		{"mcp", "--token=x", "--" + tok},
	} {
		var out, errOut bytes.Buffer
		if code := run(args, strings.NewReader(""), &out, &errOut, noEnv); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
		if strings.Contains(out.String()+errOut.String(), "SECRET") || errOut.Len() == 0 {
			t.Errorf("%v: stderr %q, stdout %q", args, errOut.String(), out.String())
		}
	}
}

func TestRunHelpAndVersion(t *testing.T) {
	var out, errOut bytes.Buffer
	if code := run([]string{"version"}, nil, &out, &errOut, noEnv); code != 0 || out.String() != "kanished dev\n" {
		t.Fatalf("version: %d %q", code, out.String())
	}
	if code := run(nil, nil, &out, &errOut, noEnv); code != 2 || !strings.HasPrefix(errOut.String(), "usage: kanished <command>") {
		t.Fatalf("no command: %d %q", code, errOut.String())
	}
	errOut.Reset()
	if code := run([]string{"mcp", "-h"}, nil, &out, &errOut, noEnv); code != 2 || !strings.Contains(errOut.String(), "KANISHED_TOKEN") {
		t.Fatalf("mcp -h: %d %q", code, errOut.String())
	}
}

func TestHealthURL(t *testing.T) {
	for addr, want := range map[string]string{
		"":                 "http://127.0.0.1:8080/healthz",
		":9000":            "http://127.0.0.1:9000/healthz",
		"0.0.0.0:9000":     "http://127.0.0.1:9000/healthz",
		"[::]:9000":        "http://127.0.0.1:9000/healthz",
		"127.0.0.1:9000":   "http://127.0.0.1:9000/healthz",
		"10.0.0.5:8080":    "http://10.0.0.5:8080/healthz",
		"[::1]:8080":       "http://[::1]:8080/healthz",
		"localhost:8080":   "http://localhost:8080/healthz",
		"[fe80::1%lo]:808": "http://[fe80::1%25lo]:808/healthz",
	} {
		if got := healthURL(addr); got != want {
			t.Errorf("healthURL(%q) = %q, want %q", addr, got, want)
		}
	}
}

// TestHealthcheckOneAddress: a server bound to one address other than 127.0.0.1 is healthy.
func TestHealthcheckOneAddress(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.2:0")
	if err != nil {
		t.Skipf("no second loopback address on this system: %v", err)
	}
	srv := &httptest.Server{Listener: ln, Config: &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			w.WriteHeader(http.StatusNotFound)
		}
	})}}
	srv.Start()
	addr := ln.Addr().String()
	env := func(k string) string {
		if k == "KANISHED_ADDR" {
			return addr
		}
		return ""
	}
	var errOut bytes.Buffer
	if code := run([]string{"healthcheck"}, nil, nil, &errOut, env); code != 0 {
		t.Fatalf("exit %d: %s", code, errOut.String())
	}
	srv.Close()
	if code := run([]string{"healthcheck"}, nil, nil, &errOut, env); code != 1 {
		t.Fatalf("exit %d after the server stopped, want 1", code)
	}
}

// TestHealthcheckStatus: a server that cannot write its data folder is still in use, and the reason is printed.
func TestHealthcheckStatus(t *testing.T) {
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	defer srv.Close()
	for _, c := range []struct {
		status, code int
		says         string
	}{{200, 0, ""}, {503, 0, "returned 503"}, {500, 1, "returned 500"}, {404, 1, "returned 404"}} {
		status = c.status
		var errOut bytes.Buffer
		code := healthcheck(srv.Listener.Addr().String(), &errOut)
		if code != c.code || !strings.Contains(errOut.String(), c.says) || (c.says == "") != (errOut.Len() == 0) {
			t.Errorf("%d: exit %d, %q", c.status, code, errOut.String())
		}
	}
}

// TestRunServerNamesSetting: an address or a data folder that cannot be used is named by its variable.
func TestRunServerNamesSetting(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*config.Config){
		"KANISHED_ADDR":     func(c *config.Config) { c.Addr = "8080" },
		"KANISHED_DATA_DIR": func(c *config.Config) { c.DataDir = file },
	} {
		cfg := config.Default()
		cfg.DataDir = t.TempDir()
		change(&cfg)
		var log bytes.Buffer
		if code := runServer(t.Context(), cfg, logging.New(&log, "info")); code != 1 || !strings.Contains(log.String(), `"error":"`+name+": ") {
			t.Errorf("%s: exit %d, log %s", name, code, log.String())
		}
	}
}

// TestOpenInstance: the server opens or makes instance.db. A file it cannot use is left as it is, the
// log says so, and the server goes on without it.
func TestOpenInstance(t *testing.T) {
	cfg := config.Default()
	cfg.DataDir = t.TempDir()
	path := filepath.Join(cfg.DataDir, "instance.db")
	var log bytes.Buffer
	in := openInstance(t.Context(), cfg, logging.New(&log, "info"))
	if in == nil || log.Len() != 0 {
		t.Fatalf("new file: instance %v, log %s", in != nil, log.String())
	}
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	damaged := []byte(strings.Repeat("this is no database ", 300))
	if err := os.WriteFile(path, damaged, 0o600); err != nil {
		t.Fatal(err)
	}
	if in := openInstance(t.Context(), cfg, logging.New(&log, "info")); in != nil {
		t.Error("a damaged file was opened")
	}
	if !strings.Contains(log.String(), "cannot open instance.db") || !strings.Contains(log.String(), `"level":"ERROR"`) {
		t.Errorf("log: %s", log.String())
	}
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, damaged) {
		t.Errorf("the damaged file was changed (%v)", err)
	}
}

// TestServerHasInstance: the server that runs has the instance.db it opened, so an unknown record is
// 404 and not 503. It ends without an error when it is told to.
func TestServerHasInstance(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.Addr = ln.Addr().String()
	cfg.DataDir = filepath.Join(t.TempDir(), "data")
	if err := ln.Close(); err != nil { // the server takes the port that was free just now
		t.Fatal(err)
	}
	log := &syncBuf{}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan int, 1)
	go func() { done <- runServer(ctx, cfg, logging.New(log, "info")) }()

	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/v1/my-boards", "/api/v1/ai-connection"} {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+cfg.Addr+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+crypto.B64U(secret))
		var res *http.Response
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			if res, err = http.DefaultClient.Do(req); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("the server does not answer: %v; log %s", err, log.String())
			}
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("GET %s: %d, want 404", path, res.StatusCode)
		}
	}
	cancel()
	select {
	case code := <-done:
		if code != 0 || strings.Contains(log.String(), `"level":"ERROR"`) {
			t.Errorf("exit %d, log %s", code, log.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the server does not stop")
	}
}
