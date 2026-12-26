package loadtest

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

func small(url string, rooms int) Config {
	return Config{URL: url, Rooms: rooms, Cards: 10, Subscribers: 2, Rate: 20, Duration: time.Second, Concurrency: 8, BridgeConcurrency: 2, HTTP: &http.Client{Transport: &http.Transport{}}}
}

func setup(t *testing.T, cfg Config) []Room {
	t.Helper()
	t.Cleanup(cfg.HTTP.CloseIdleConnections)
	rooms, err := Setup(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	return rooms
}

// The room, its first member, two events for each of the 10 cards and the members of its two tokens.
const smallEvents = 1 + 1 + 2*10 + 2

func TestSetup(t *testing.T) {
	cfg := small(startServer(t), 1)
	r := setup(t, cfg)[0]
	a := api{cfg.URL, cfg.HTTP}
	var log struct {
		Events  []events.Envelope
		LastSeq int64
	}
	if err := a.call(t.Context(), "read", "GET", roomsPath+"/"+r.ID+"/events", r.Edit, nil, &log); err != nil {
		t.Fatal(err)
	}
	if log.LastSeq != smallEvents || r.LastSeq != smallEvents {
		t.Errorf("lastSeq %d, and %d in the room, want %d", log.LastSeq, r.LastSeq, smallEvents)
	}
	last, err := events.Decrypt(r.Key, r.ID, log.Events[len(log.Events)-1])
	if err != nil || last.Type != events.TypeMemberJoined || last.By != "tok_"+r.Local.TokenID {
		t.Errorf("the last event is %s by %s: %v", last.Type, last.By, err)
	}

	var snap struct {
		UpToSeq int64
		Blob    string
	}
	if err := a.call(t.Context(), "read", "GET", roomsPath+"/"+r.ID+"/snapshot", r.Edit, nil, &snap); err != nil {
		t.Fatal(err)
	}
	plain, err := crypto.Open(r.Key, r.ID, crypto.PurposeSnapshot, snap.Blob)
	if err != nil {
		t.Fatal(err)
	}
	st, err := events.LoadState(plain, events.Limits{MaxCardsPerRoom: 10, MaxColumnsPerBoard: 3})
	if err != nil {
		t.Fatal(err)
	}
	if snap.UpToSeq != smallEvents || len(st.Cards) != 10 || !r.Snapshot {
		t.Errorf("the snapshot is of event %d and has %d cards (%v)", snap.UpToSeq, len(st.Cards), r.Snapshot)
	}
	for id, c := range st.Cards {
		if len(c.Description) != 200 {
			t.Errorf("card %s has a description of %d characters", id, len(c.Description))
		}
	}

	s, err := connectMCP(t.Context(), &mcpsdk.StreamableClientTransport{Endpoint: cfg.URL + "/mcp", DisableStandaloneSSE: true,
		HTTPClient: &http.Client{Transport: withToken{r.AI.String(), cfg.HTTP.Transport}}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	res, err := s.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: "get_board"})
	if err != nil || res.IsError {
		t.Fatalf("get_board: %v %+v", err, res)
	}
	board := res.Content[0].(*mcpsdk.TextContent).Text
	for _, id := range r.CardIDs {
		if !strings.Contains(board, "`"+id+"`") {
			t.Errorf("card %s is not on the board:\n%s", id, board)
		}
	}
	if n := strings.Count(board, "**Load test card "); n != 10 {
		t.Errorf("the board shows %d cards", n)
	}
}

// TestSetupLastRoom: of several rooms the last one has no snapshot.
func TestSetupLastRoom(t *testing.T) {
	cfg := small(startServer(t), 3)
	for i, r := range setup(t, cfg) {
		var snap struct{ UpToSeq int64 }
		if err := (api{cfg.URL, cfg.HTTP}).call(t.Context(), "read", "GET", roomsPath+"/"+r.ID+"/snapshot", r.Edit, nil, &snap); err != nil {
			t.Fatal(err)
		}
		want := int64(smallEvents)
		if i == 2 {
			want = 0
		}
		if snap.UpToSeq != want || r.Snapshot != (i < 2) {
			t.Errorf("room %d: snapshot of event %d, want %d", i, snap.UpToSeq, want)
		}
		var log strings.Builder
		if slog.New(slog.NewTextHandler(&log, nil)).Info("made", "room", r); !strings.Contains(log.String(), "room=[redacted]") {
			t.Errorf("a room in a log line: %s", log.String())
		}
	}
}

// TestSetupErrors: an error names the step and the answer, and nothing secret.
func TestSetupErrors(t *testing.T) {
	var sent []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == roomsPath {
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(object{"roomId": "AAAAAAAAAAAAAAAAAAAAAA"})
			return
		}
		sent = append(sent, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		w.WriteHeader(http.StatusTooManyRequests)
		_ = json.NewEncoder(w).Encode(object{"error": object{"code": "rate_limited", "message": "x"}})
	}))
	defer ts.Close()
	_, err := Setup(t.Context(), small(ts.URL, 1))
	if want := "room 1: create a token: status 429 (rate_limited)"; err == nil || err.Error() != want {
		t.Errorf("error %v, want %q", err, want)
	}
	if len(sent) != 1 || len(sent[0]) != 43 || strings.Contains(err.Error(), sent[0]) {
		t.Errorf("%d requests with a secret", len(sent))
	}

	ts.Config.Handler = http.NotFoundHandler() // not a server of Kanished
	if _, err := Setup(t.Context(), small(ts.URL, 1)); err == nil || err.Error() != "room 1: create the room: status 404 (no code)" {
		t.Errorf("error %v", err)
	}
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Setup(ended, small(ts.URL, 1)); err != context.Canceled {
		t.Errorf("after the end of the context: %v", err)
	}
	for name, spoil := range map[string]func(*Config){
		"no rooms":       func(c *Config) { c.Rooms = 0 },
		"too many rooms": func(c *Config) { c.Rooms = 11 },
		"no cards":       func(c *Config) { c.Cards = 0 },
		"no streams":     func(c *Config) { c.Subscribers = 0 },
		"no calls":       func(c *Config) { c.Concurrency = 0 },
		"no rate":        func(c *Config) { c.Rate = 0 },
		"no time":        func(c *Config) { c.Duration = 0 },
		"no warm-up":     func(c *Config) { c.Warmup = -1 },
		"no program":     func(c *Config) { c.Program = "/no/such/program" },
		"no callers":     func(c *Config) { c.Program, c.BridgeConcurrency = "x", 0 },
	} {
		cfg := small("http://127.0.0.1:0", 1)
		spoil(&cfg)
		if _, err := Setup(t.Context(), cfg); err == nil || strings.Contains(err.Error(), "room 1") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
