package loadtest

import (
	"context"
	"fmt"
	"net/http"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/VidGuiCode/kanished/internal/mcp"
)

// Run makes the rooms and measures the one without a snapshot, then /mcp and the streams at the same time and
// then the bridge. After an error the result has what was measured until then (Result.Measured).
func Run(ctx context.Context, cfg Config) (Result, error) {
	cfg.HTTP = cfg.client() // one for the whole run
	defer cfg.HTTP.CloseIdleConnections()
	res := Result{Config: cfg, Targets: DefaultTargets(cfg.Rate)}
	rooms, err := Setup(ctx, cfg)
	if err != nil {
		return res, err
	}
	if res.Agent, err = RunAgentRoom(ctx, cfg, rooms[len(rooms)-1]); err != nil {
		return res, err
	}
	if res.MCP, res.Late, res.SSE, err = runLoad(ctx, cfg, rooms); err != nil || cfg.Program == "" {
		return res, err
	}
	samples, elapsed, err := RunBridge(ctx, cfg, rooms)
	res.Bridge = Summarize(samples, elapsed)
	return res, err
}

// runLoad measures /mcp and the streams beside it. An error of one ends the other.
func runLoad(ctx context.Context, cfg Config, rooms []Room) (calls Summary, late int, streams Summary, err error) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var shown []Sample
	done := make(chan struct{})
	go func() {
		defer close(done)
		var err error
		if shown, err = RunSSE(ctx, cfg, rooms); err != nil {
			cancel(err)
		}
	}()
	run, err := RunMCP(ctx, cfg, rooms)
	if err != nil {
		cancel(err)
	}
	<-done
	if ctx.Err() != nil {
		return Summary{}, 0, Summary{}, context.Cause(ctx)
	}
	return Summarize(run.Samples, run.Elapsed), run.Late, Summarize(shown, cfg.Duration), nil
}

// AgentRoom is what RunAgentRoom measured.
type AgentRoom struct {
	Boards   Summary // the get_board calls
	Change   Sample  // the move_card after them
	Snapshot string  // SnapshotWritten, SnapshotMissing or SnapshotNotDue
}

// agentCalls is how many get_board calls RunAgentRoom makes. The slowest of 20 is not their p95.
const agentCalls = 20

// RunAgentRoom measures a room without a snapshot, as one is that only agents use: every call reads all of its
// events. The first change makes the server write the snapshot, and from then on the room is like the others,
// so this comes before all other calls, one after another.
func RunAgentRoom(ctx context.Context, cfg Config, r Room) (AgentRoom, error) {
	if r.Snapshot || r.LastSeq < mcp.SnapshotEvery {
		return AgentRoom{Snapshot: SnapshotNotDue}, nil
	}
	s, err := connectApp(ctx, cfg, r)
	if err != nil {
		return AgentRoom{}, err
	}
	defer func() { _ = s.Close() }()
	var boards []Sample
	for range agentCalls {
		boards = append(boards, callTool(ctx, s, 0, &mcpsdk.CallToolParams{Name: "get_board"}))
	}
	move := object{"cardId": r.CardIDs[0], "column": r.ColumnIDs[len(r.ColumnIDs)-1], "position": "top"}
	res := AgentRoom{Boards: Summarize(boards, 0), Change: callTool(ctx, s, 0, &mcpsdk.CallToolParams{Name: "move_card", Arguments: move})}
	if err := ctx.Err(); err != nil {
		return AgentRoom{}, err
	}
	upTo, err := snapshotOf(ctx, cfg, r)
	if err != nil {
		return AgentRoom{}, err
	}
	res.Snapshot = SnapshotMissing
	if upTo > r.LastSeq {
		res.Snapshot = SnapshotWritten
	}
	return res, nil
}

// snapshotOf returns the last event that the snapshot of a room covers, 0 when it has none.
func snapshotOf(ctx context.Context, cfg Config, r Room) (upToSeq int64, err error) {
	var got struct{ UpToSeq int64 }
	err = api{cfg.URL, cfg.client()}.call(ctx, "look for the snapshot", http.MethodGet, roomsPath+"/"+r.ID+"/snapshot", r.Edit, nil, &got)
	return got.UpToSeq, err
}

// connectApp connects to /mcp as the AI app of a room.
func connectApp(ctx context.Context, cfg Config, r Room) (*mcpsdk.ClientSession, error) {
	client := &http.Client{Transport: withToken{r.AI.String(), cfg.client().Transport}}
	// The server has no stream of its own to listen to.
	s, err := connectMCP(ctx, &mcpsdk.StreamableClientTransport{Endpoint: cfg.URL + "/mcp", HTTPClient: client, DisableStandaloneSSE: true})
	if err != nil {
		return nil, fmt.Errorf("connect to /mcp: %w", err)
	}
	return s, nil
}
