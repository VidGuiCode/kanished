package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/bridge"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/mcp"
)

// nopWriteCloser is stdout for the MCP transport: closing the session must not close stdout.
type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// runMCP is `kanished mcp`: the MCP bridge on stdin/stdout (PROTOCOL.md §9, FR-MCP-03). stdout is
// the MCP channel, so everything else — usage, errors, logs — goes to stderr. The token comes from
// --token or KANISHED_TOKEN and is never printed. The variable is the better place: every account on
// the machine can read the arguments of a running program, only its owner the environment.
//
// When the board cannot be opened at the start (the token was revoked, the server is not there), the
// reason goes to stderr and the MCP server runs all the same, so that the client can show it: see
// mcp.NewWaitingServer. Exit codes: 0 when the session ends (stdin closed), 1 on a runtime error or when
// the board could not be opened until then, 2 on a usage or token error.
func runMCP(args []string, stdin io.Reader, stdout, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(io.Discard) // its errors repeat the argument
	flagToken := fs.String("token", "", "the local API token (kan_local_…); better set KANISHED_TOKEN")
	if err := fs.Parse(args); errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(stderr, "usage: kanished mcp")
		fmt.Fprintln(stderr, "  KANISHED_TOKEN  the local API token (kan_local_...)")
		fmt.Fprintln(stderr, "  --token string  the same as an argument, which other accounts on this computer can read")
		return 2
	} else if err != nil || fs.NArg() > 0 {
		// The arguments are not echoed: a pasted token could be among them.
		fmt.Fprintln(stderr, "kanished mcp: unexpected arguments; pass the token with --token or KANISHED_TOKEN")
		return 2
	}
	raw := strings.TrimSpace(*flagToken)
	if raw == "" {
		raw = strings.TrimSpace(getenv("KANISHED_TOKEN"))
	}
	if raw == "" {
		fmt.Fprintln(stderr, "kanished mcp: no token; pass --token or set KANISHED_TOKEN")
		return 2
	}
	if strings.HasPrefix(raw, "kan_ai_") {
		fmt.Fprintln(stderr, "kanished mcp: this token is for a web AI app; the bridge needs a local token (create one on the API tokens page)")
		return 2
	}
	tok, err := crypto.ParseToken(raw)
	if err != nil {
		fmt.Fprintln(stderr, "kanished mcp: the token is not valid (copy it again from the API tokens page)")
		return 2
	}
	level := getenv("KANISHED_LOG_LEVEL")
	if level == "" {
		level = "warn"
	}
	log := logging.New(stderr, level)
	room, err := bridge.New(tok, bridge.Options{Log: log, Version: version})
	if err != nil {
		fmt.Fprintf(stderr, "kanished mcp: %v\n", err)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	opts := mcp.Options{Version: version, Logger: log}
	var server *mcpsdk.Server
	var opened atomic.Bool
	if id, err := firstIdentity(ctx, room); err == nil {
		opened.Store(true)
		server = mcp.NewServer(room, id, opts)
	} else {
		fmt.Fprintf(stderr, "kanished mcp: %s\n", identitySentence(err))
		server = mcp.NewWaitingServer(room, err, func(ctx context.Context) (mcp.Identity, error) {
			id, err := room.Identity(ctx)
			opened.Store(err == nil)
			return id, err
		}, opts)
	}
	t := &mcpsdk.IOTransport{Reader: io.NopCloser(stdin), Writer: nopWriteCloser{stdout}}
	if err := server.Run(ctx, t); err != nil && !sessionEnded(err) {
		if ctx.Err() != nil {
			return 0 // SIGINT or SIGTERM
		}
		log.Error("mcp session failed", "error", err)
		return 1
	}
	if !opened.Load() {
		return 1 // the reason is on stderr
	}
	return 0
}

// startTime is how long the start waits for the server before the MCP client gets its first answer: a
// client gives up after a time of its own, often 30 seconds. A variable only so a test can lower it.
var startTime = 10 * time.Second

// firstIdentity asks the server for the rights of the token.
func firstIdentity(ctx context.Context, room *bridge.Room) (mcp.Identity, error) {
	ctx, cancel := context.WithTimeout(ctx, startTime)
	defer cancel()
	return room.Identity(ctx)
}

// sessionEnded reports the errors of a normal end: the client closed stdin.
func sessionEnded(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, mcpsdk.ErrConnectionClosed)
}

// identitySentence turns the start-up error into one plain sentence without the token.
func identitySentence(err error) string {
	var te *mcp.ToolError
	if errors.As(err, &te) {
		return te.Msg
	}
	var ae *mcp.APIError
	if errors.As(err, &ae) {
		return fmt.Sprintf("the server refused the request (%d %s): %s", ae.Status, ae.Code, ae.Message)
	}
	return "cannot reach the server (" + err.Error() + ")"
}
