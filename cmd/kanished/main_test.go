package main

import (
	"bytes"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
