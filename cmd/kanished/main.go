// Command kanished is the single binary behind the server and the MCP bridge.
// Subcommands: serve, mcp, healthcheck, version, licenses.
package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/VidGuiCode/kanished"
	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/server"
	"github.com/VidGuiCode/kanished/internal/store"
	"github.com/VidGuiCode/kanished/web"
)

// version is "dev" in plain builds and is set with -ldflags "-X main.version=X.Y.Z" for releases.
var version = "dev"

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, os.Getenv))
}

// run runs the subcommand named by the first argument and returns the exit code. An argument that
// does not belong there is never printed as it is: a misplaced API token could be among them, and
// MCP clients keep stderr in log files.
func run(args []string, stdin io.Reader, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	switch args[0] {
	case "serve":
		return serve(args[1:], stderr)
	case "mcp":
		return runMCP(args[1:], stdin, stdout, stderr, getenv)
	case "healthcheck":
		return healthcheck(getenv("KANISHED_ADDR"), stderr)
	case "version":
		fmt.Fprintf(stdout, "kanished %s\n", version)
		return 0
	case "licenses":
		fmt.Fprintf(stdout, "%s\n%s", kanished.License, kanished.ThirdPartyNotices)
		return 0
	default:
		fmt.Fprintln(stderr, "kanished: unknown command")
		usage(stderr)
		return 2
	}
}

func usage(w io.Writer) {
	fmt.Fprint(w, `usage: kanished <command>

commands:
  serve        start the HTTP server (KANISHED_ADDR, default :8080)
  mcp          run the MCP bridge on stdin/stdout (KANISHED_TOKEN or --token)
  healthcheck  GET /healthz on the local server; exit 0 when it answers, 1 otherwise
  version      print the version
  licenses     print the licences of Kanished and of the parts of others in it
`)
}

// serve loads the config and runs the server until SIGINT or SIGTERM.
func serve(args []string, stderr io.Writer) int {
	if len(args) > 0 {
		fmt.Fprintln(stderr, "kanished serve: unexpected arguments; it is configured with KANISHED_ variables only")
		usage(stderr)
		return 2
	}
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		fmt.Fprintf(stderr, "kanished: %v\n", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return runServer(ctx, cfg, logging.New(os.Stdout, cfg.LogLevel))
}

// runServer prepares the data directory, logs the startup line, opens the databases and runs the
// server until ctx ends. It returns the exit code.
func runServer(ctx context.Context, cfg config.Config, log *slog.Logger) int {
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		log.Error("cannot create data directory", "error", fmt.Errorf("KANISHED_DATA_DIR: %w", err))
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

	srv := server.New(cfg, log, web.Dist, st)
	srv.SetVersion(version)
	if in := openInstance(ctx, cfg, log); in != nil {
		srv.SetInstance(in)
		defer func() {
			if err := in.Close(); err != nil {
				log.Error("cannot close instance.db", "error", err)
			}
		}()
	}
	if err := srv.Run(ctx); err != nil {
		log.Error("server error", "error", err)
		return 1
	}
	log.Info("stopped")
	return 0
}

// openInstance opens instance.db. When that fails it logs why and returns nil: the boards do not need
// the file, so they stay available, and only AI connections and lists of boards are not.
func openInstance(ctx context.Context, cfg config.Config, log *slog.Logger) *store.Instance {
	in, err := store.OpenInstance(ctx, cfg.DataDir, cfg.MaxRecords, time.Now().UnixMilli(), log)
	if err != nil {
		log.Error("cannot open instance.db; AI connections and lists of boards are not available until the server is started with a file it can use", "error", err)
		return nil
	}
	return in
}

// healthURL is the /healthz address of the local server that listens on addr (KANISHED_ADDR). A
// server bound to one address is asked there; one bound to every address, on the loopback address.
func healthURL(addr string) string {
	host, port := "127.0.0.1", "8080"
	if h, p, err := net.SplitHostPort(addr); err == nil {
		port = p
		if ip, err := netip.ParseAddr(h); h != "" && (err != nil || !ip.Unmap().IsUnspecified()) {
			host = h
		}
	}
	u := url.URL{Scheme: "http", Host: net.JoinHostPort(host, port), Path: "/healthz"}
	return u.String()
}

// healthcheck GETs /healthz on the local server (address from KANISHED_ADDR) and returns 0 when the server
// answers 200 or 503, 1 otherwise. Used as the Docker HEALTHCHECK (the image has no curl). 503 means that the data
// folder cannot be written, for example on a full disk: boards can still be read, exported and burned then, and a
// proxy such as Traefik sends nobody to a container that is not healthy.
func healthcheck(addr string, stderr io.Writer) int {
	target := healthURL(addr)
	// An empty transport: HTTP_PROXY is not for a request to this machine's own server.
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}}
	resp, err := client.Get(target)
	if err != nil {
		fmt.Fprintf(stderr, "kanished healthcheck: %v\n", err)
		return 1
	}
	defer resp.Body.Close()
	// Best effort drain; the health check only needs the status code.
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode == http.StatusOK {
		return 0
	}
	fmt.Fprintf(stderr, "kanished healthcheck: %s returned %d\n", target, resp.StatusCode)
	if resp.StatusCode == http.StatusServiceUnavailable {
		return 0
	}
	return 1
}
