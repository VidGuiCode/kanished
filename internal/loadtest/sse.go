package loadtest

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
)

const (
	// probedRooms is the most rooms with open streams.
	probedRooms = 5
	// publishEvery is the pause between two changes in a probed room.
	publishEvery = time.Second
	// deliverWithin is how long a stream may take to show a change before it counts as lost.
	deliverWithin = 5 * time.Second
)

// RunSSE opens streams, changes a card in each probed room once a second for cfg.Duration, after
// cfg.Warmup, and measures how long each change needs from its sending to each stream. It runs beside
// RunMCP: the delivery under load is what counts.
func RunSSE(ctx context.Context, cfg Config, rooms []Room) ([]Sample, error) {
	rooms = rooms[:min(probedRooms, len(rooms))]
	ctx, closeStreams := context.WithCancel(ctx)
	defer closeStreams()
	start := time.Now().Add(cfg.Warmup)
	a := api{cfg.URL, cfg.client()}
	probes := make([]*probe, len(rooms))
	var streams, publishers sync.WaitGroup
	defer streams.Wait()
	defer closeStreams() // before the Wait, also after an error
	for i, r := range rooms {
		p := &probe{api: a, room: r, index: i, subscribers: cfg.Subscribers, open: map[string]*change{}, done: make(chan struct{}, 1)}
		probes[i] = p
		for range cfg.Subscribers {
			body, err := p.subscribe(ctx)
			if err != nil {
				return nil, err
			}
			streams.Go(func() { p.read(body) })
		}
	}
	for _, p := range probes {
		publishers.Go(func() { p.publish(ctx, start, start.Add(cfg.Duration)) })
	}
	publishers.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var samples []Sample
	for _, p := range probes {
		samples = append(samples, p.wait(ctx)...)
	}
	return samples, ctx.Err()
}

// change is one published change that not every stream has shown yet.
type change struct {
	sent time.Time
	left int // streams
}

// probe measures one room.
type probe struct {
	api         api
	room        Room
	index       int
	subscribers int

	mu      sync.Mutex
	open    map[string]*change // by event id
	samples []Sample
	why     string        // why changes can be missing
	done    chan struct{} // gets a value when open becomes empty
}

// errNoStream is the error of a stream whose answer does not begin.
var errNoStream = fmt.Errorf("no answer within %s; a proxy may hold the stream back", patience)

// subscribe opens one stream and returns when the server has accepted it. ctx ends the stream.
func (p *probe) subscribe(ctx context.Context) (io.ReadCloser, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	late := time.AfterFunc(patience, func() { cancel(errNoStream) })
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s%s/%s/stream?after=%d", p.api.origin, roomsPath, p.room.ID, p.room.LastSeq), nil)
	if err != nil {
		return nil, fmt.Errorf("open a stream: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+crypto.B64U(p.room.Edit))
	res, err := p.api.client.Do(req)
	if !late.Stop() && err == nil { // too late by a moment: the stream is ended already
		_ = res.Body.Close()
		err = errNoStream
	}
	if err != nil {
		if errors.Is(context.Cause(ctx), errNoStream) {
			err = errNoStream
		}
		return nil, fmt.Errorf("open a stream: %w", err)
	}
	if res.StatusCode != http.StatusOK {
		defer res.Body.Close()
		return nil, fmt.Errorf("open a stream: %w", refusal(res))
	}
	return res.Body, nil
}

// read notes the changes of a stream until it ends.
func (p *probe) read(body io.ReadCloser) {
	defer body.Close()
	lines := bufio.NewScanner(body)
	lines.Buffer(nil, 1<<20) // one line holds one event, at most 64 KiB of blob
	event := ""
	for lines.Scan() {
		field, value, _ := strings.Cut(lines.Text(), ": ")
		switch field {
		case "event":
			event = value
		case "data":
			var env struct{ ID string }
			if event == "event" && json.Unmarshal([]byte(value), &env) == nil {
				p.arrived(env.ID, time.Now())
			}
		}
	}
	p.failed("a stream ended before all changes arrived") // counts only while changes are missing
}

func (p *probe) arrived(id string, at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	c := p.open[id]
	if c == nil {
		return // a change by someone else
	}
	s := Sample{Dur: at.Sub(c.sent), Room: p.index}
	if s.Dur > deliverWithin {
		s.Err, s.Why = true, "a change arrived too late"
	}
	p.samples = append(p.samples, s)
	if c.left--; c.left > 0 {
		return
	}
	if delete(p.open, id); len(p.open) == 0 {
		select {
		case p.done <- struct{}{}:
		default:
		}
	}
}

// failed keeps the first reason why changes can be missing.
func (p *probe) failed(why string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.why == "" {
		p.why = why
	}
}

// refused counts one error for a change that the server did not take or did not answer as it should, also when
// the streams showed it: the person who made it sees that it was not saved. No stream is waited for any more.
func (p *probe) refused(id string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.samples = append(p.samples, Sample{Err: true, Why: err.Error(), Room: p.index})
	delete(p.open, id)
}

// publish changes the title of a card once in publishEvery, from start until end, and returns when all changes
// are answered. A slow answer does not hold up the next change.
func (p *probe) publish(ctx context.Context, start, end time.Time) {
	var sending sync.WaitGroup
	defer sending.Wait()
	for n := 0; ; n++ {
		at := start.Add(time.Duration(n) * publishEvery)
		if !at.Before(end) || !sleepUntil(ctx, at) {
			return
		}
		title := fmt.Sprintf("Changed %d times", n+1)
		blob, err := sealEvent(p.room, events.TypeCardUpdated, memberID, events.CardUpdated{CardID: p.room.CardIDs[n%len(p.room.CardIDs)], Title: &title})
		if err != nil {
			p.refused("", err)
			return
		}
		id, err := crypto.NewID(16)
		if err != nil {
			p.refused("", err)
			return
		}
		p.mu.Lock()
		p.open[id] = &change{sent: time.Now(), left: p.subscribers}
		p.mu.Unlock()
		sending.Go(func() {
			if err := p.api.call(ctx, "store a change", http.MethodPost, roomsPath+"/"+p.room.ID+"/events", p.room.Edit, object{"id": id, "blob": blob}, nil); err != nil {
				p.refused(id, err)
			}
		})
	}
}

// wait gives the last changes their time and returns all samples. A change that a stream did not show is
// an error.
func (p *probe) wait(ctx context.Context) []Sample {
	timeout := time.NewTimer(deliverWithin)
	defer timeout.Stop()
	for {
		p.mu.Lock()
		left := len(p.open)
		p.mu.Unlock()
		if left == 0 {
			break
		}
		select {
		case <-p.done:
			continue
		case <-timeout.C:
		case <-ctx.Done():
		}
		break
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	why := p.why
	if why == "" {
		why = "a change did not arrive"
	}
	for id, c := range p.open {
		for range c.left {
			p.samples = append(p.samples, Sample{Dur: time.Since(c.sent), Err: true, Why: why, Room: p.index})
		}
		delete(p.open, id)
	}
	return p.samples
}
