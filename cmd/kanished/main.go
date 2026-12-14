// Command kanished is the single binary behind the server and (from Phase 3) the MCP bridge.
// Subcommands: serve, mcp, healthcheck, version.
package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/server"
	"github.com/VidGuiCode/kanished/internal/store"
	"github.com/VidGuiCode/kanished/web"
)

// version is "dev" in plain builds and is set with -ldflags "-X main.version=X.Y.Z" for releases.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		usage(os.Stderr)
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		os.Exit(serve(os.Args[2:]))
	case "mcp":
		os.Exit(runMCP(os.Args[2:], os.Stdin, os.Stdout, os.Stderr, os.Getenv))
	case "healthcheck":
		os.Exit(healthcheck())
	case "version":
		fmt.Printf("kanished %s\n", version)
	default:
		fmt.Fprintf(os.Stderr, "kanished: unknown command %q\n", os.Args[1])
		usage(os.Stderr)
		os.Exit(2)
	}
}

func usage(w io.Writer) {
	fmt.Fprint(w, `usage: kanished <command>

commands:
  serve        start the HTTP server (KANISHED_ADDR, default :8080)
  mcp          run the MCP bridge on stdin/stdout (--token or KANISHED_TOKEN)
  healthcheck  GET /healthz on the local server; exit 0 when healthy, 1 otherwise
  version      print the version
`)
}

// serve loads the config, prepares the data directory, logs the startup line and runs the server
// until SIGINT or SIGTERM.
func serve(args []string) int {
	if len(args) > 0 {
		fmt.Fprintf(os.Stderr, "kanished serve: unexpected arguments: %s\n", strings.Join(args, " "))
		usage(os.Stderr)
		return 2
	}
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kanished: %v\n", err)
		return 2
	}
	log := logging.New(os.Stdout, cfg.LogLevel)
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		log.Error("cannot create data directory", "error", err)
		return 1
	}
	log.Info("starting", "version", version, "config", cfg.LogValue())

	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		log.Error("cannot open store", "error", err)
		return 1
	}
	defer func() {
		if err := st.Close(); err != nil {
			log.Error("cannot close store", "error", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	srv := server.New(cfg, log, web.Dist, st)
	if err := srv.Run(ctx); err != nil {
		log.Error("server error", "error", err)
		return 1
	}
	log.Info("stopped")
	return 0
}

// healthcheck GETs /healthz on the local server (port from KANISHED_ADDR) and exits 0 on a 200
// response, 1 otherwise. Used as the Docker HEALTHCHECK (the image has no curl).
func healthcheck() int {
	port := "8080"
	addr := os.Getenv("KANISHED_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	if strings.HasPrefix(addr, ":") {
		port = addr[1:]
	} else if _, p, err := net.SplitHostPort(addr); err == nil {
		port = p
	}
	url := "http://127.0.0.1:" + port + "/healthz"
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		fmt.Fprintf(os.Stderr, "kanished healthcheck: %v\n", err)
		return 1
	}
	defer resp.Body.Close()
	// Best effort drain; the health check only needs the status code.
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode == http.StatusOK {
		return 0
	}
	fmt.Fprintf(os.Stderr, "kanished healthcheck: %s returned %d\n", url, resp.StatusCode)
	return 1
}
