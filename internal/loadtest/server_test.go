package loadtest

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/server"
	"github.com/VidGuiCode/kanished/internal/store"
)

// startServer runs a server in this process, with limits that a load test does not reach.
func startServer(t testing.TB) string {
	t.Helper()
	log := slog.New(slog.DiscardHandler)
	cfg := config.Default()
	cfg.DataDir, cfg.MaxRooms, cfg.RoomsPerIPPerDay = t.TempDir(), 1000, 1000
	high := config.RateLimit{N: 1_000_000, Per: time.Minute}
	cfg.RateLimit, cfg.RateLimitToken, cfg.RateLimitLink, cfg.RateLimitAddress, cfg.RateLimitPresence = high, high, high, high, high
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	in, err := store.OpenInstance(context.Background(), cfg.DataDir, cfg.MaxRecords, time.Now().UnixMilli(), log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	srv := server.New(cfg, log, fstest.MapFS{"dist/index.html": {Data: []byte("<!doctype html>")}}, st)
	srv.SetInstance(in)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts.URL
}

// BenchmarkGetBoard is one get_board of a board with 300 cards over /mcp, with the client.
func BenchmarkGetBoard(b *testing.B) {
	cfg := Config{URL: startServer(b), Rooms: 1, Cards: 300, Subscribers: 1, Rate: 1, Duration: 1, Concurrency: 1, HTTP: &http.Client{Transport: &http.Transport{}}}
	rooms, err := Setup(b.Context(), cfg)
	if err != nil {
		b.Fatal(err)
	}
	s, err := connectMCP(b.Context(), &mcpsdk.StreamableClientTransport{Endpoint: cfg.URL + "/mcp", DisableStandaloneSSE: true,
		HTTPClient: &http.Client{Transport: withToken{rooms[0].AI.String(), cfg.HTTP.Transport}}})
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	b.ReportAllocs()
	for b.Loop() {
		if c := callTool(b.Context(), s, 0, &mcpsdk.CallToolParams{Name: "get_board"}); c.Err {
			b.Fatal(c.Why)
		}
	}
}
