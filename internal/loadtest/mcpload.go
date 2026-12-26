package loadtest

import (
	"context"
	"errors"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// MCPRun is what RunMCP measured. Elapsed is the time from the end of the warm-up to the last answer.
type MCPRun struct {
	Samples []Sample
	Late    int
	Elapsed time.Duration
}

// RunMCP offers cfg.Rate tool calls per second to /mcp, round-robin over the rooms, whether the server
// answers in time or not. A call that finds cfg.Concurrency calls open is late and is not sent.
func RunMCP(ctx context.Context, cfg Config, rooms []Room) (MCPRun, error) {
	sessions := make([]*mcpsdk.ClientSession, len(rooms))
	for i, r := range rooms {
		s, err := connectApp(ctx, cfg, r)
		if err != nil {
			return MCPRun{}, err
		}
		defer func() { _ = s.Close() }() // the server keeps nothing of a session
		sessions[i] = s
	}
	random, next := newRandom(0), 0
	run := openLoop(ctx, cfg, func() func(context.Context) Sample {
		i := next % len(rooms)
		next++
		params := pickCall(random, rooms[i])
		return func(ctx context.Context) Sample { return callTool(ctx, sessions[i], i, params) }
	})
	return run, ctx.Err()
}

// newRandom returns random numbers that are the same in every run.
func newRandom(stream uint64) *rand.Rand { return rand.New(rand.NewPCG(1, stream)) }

func connectMCP(ctx context.Context, t mcpsdk.Transport) (*mcpsdk.ClientSession, error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	return mcpsdk.NewClient(&mcpsdk.Implementation{Name: "kanished-load", Version: "1"}, nil).Connect(ctx, t, nil)
}

// withToken adds the token to every request.
type withToken struct {
	token string
	next  http.RoundTripper // nil: the default
}

func (w withToken) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+w.token)
	next := w.next
	if next == nil {
		next = http.DefaultTransport
	}
	return next.RoundTrip(r)
}

// openLoop starts a call at each tick of cfg.Rate for cfg.Warmup and cfg.Duration, and waits for the last
// answer. prepare runs for one call at a time.
func openLoop(ctx context.Context, cfg Config, prepare func() func(context.Context) Sample) MCPRun {
	var (
		run   MCPRun
		mu    sync.Mutex // guards run.Samples
		wg    sync.WaitGroup
		slots = make(chan struct{}, cfg.Concurrency)
		start = time.Now()
		count = func(d time.Duration) int { return int(d.Seconds()*cfg.Rate + 0.5) }
		warm  = count(cfg.Warmup)
	)
	for n := range warm + count(cfg.Duration) {
		// The tick is counted from the start, so that a delay does not add up.
		if !sleepUntil(ctx, start.Add(time.Duration(float64(n)/cfg.Rate*float64(time.Second)))) {
			break
		}
		call := prepare()
		select {
		case slots <- struct{}{}:
		default:
			if n >= warm {
				run.Late++
			}
			continue
		}
		wg.Go(func() {
			defer func() { <-slots }()
			s := call(ctx)
			if n >= warm {
				mu.Lock()
				defer mu.Unlock()
				run.Samples = append(run.Samples, s)
			}
		})
	}
	wg.Wait()
	run.Elapsed = max(time.Since(start)-cfg.Warmup, cfg.Duration)
	return run
}

// sleepUntil returns false when ctx ended before.
func sleepUntil(ctx context.Context, at time.Time) bool {
	d := time.Until(at)
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// pickTool chooses as agents do: 70% get_board, 20% get_card, 10% move_card.
func pickTool(r *rand.Rand) string {
	switch n := r.IntN(100); {
	case n < 70:
		return "get_board"
	case n < 90:
		return "get_card"
	default:
		return "move_card"
	}
}

func pickCall(r *rand.Rand, room Room) *mcpsdk.CallToolParams {
	p := &mcpsdk.CallToolParams{Name: pickTool(r)}
	card := room.CardIDs[r.IntN(len(room.CardIDs))]
	switch p.Name {
	case "get_card":
		p.Arguments = object{"cardId": card}
	case "move_card":
		p.Arguments = object{"cardId": card, "column": room.ColumnIDs[r.IntN(len(room.ColumnIDs))], "position": "top"}
	}
	return p
}

// callTool measures one tool call from the client's side.
func callTool(ctx context.Context, session *mcpsdk.ClientSession, room int, params *mcpsdk.CallToolParams) Sample {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	start := time.Now()
	res, err := session.CallTool(ctx, params)
	s := Sample{Dur: time.Since(start), Room: room}
	if err == nil && res.IsError {
		err = errors.New("the tool answered with an error")
		for _, c := range res.Content {
			if text, ok := c.(*mcpsdk.TextContent); ok {
				err = errors.New(text.Text)
			}
		}
	}
	if err != nil {
		s.Err, s.Why = true, params.Name+": "+err.Error()
	}
	return s
}
