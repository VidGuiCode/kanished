// Package metrics counts what the server does and writes it in the Prometheus text format. Names and labels
// are fixed lists: nothing of a request, a room or a client can get into the output.
package metrics

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"runtime"
	runtimemetrics "runtime/metrics"
	"sync/atomic"
	"time"
)

// Counter is a number that only grows, until the server restarts.
type Counter struct{ v atomic.Uint64 }

// Inc adds one.
func (c *Counter) Inc() { c.v.Add(1) }

// Add adds n.
func (c *Counter) Add(n uint64) { c.v.Add(n) }

// Value returns the count.
func (c *Counter) Value() uint64 { return c.v.Load() }

// Route is a group of addresses of the server.
type Route int

// The groups of addresses.
const (
	RouteAPI Route = iota
	RouteStream
	RouteMCP
	RouteOAuth
	RouteStatic
	RouteHealth
	RouteOther
)

var routes = [...]string{"api", "stream", "mcp", "oauth", "static", "health", "other"}

var classes = [...]string{"2xx", "3xx", "4xx", "5xx"}

// Limit is a limit of the server that refuses to store something.
type Limit int

// The limits.
const (
	LimitRooms Limit = iota
	LimitRoomsPerIP
	LimitRoomSize
	LimitStorage
	LimitTokens
)

var limits = [...]string{"rooms", "rooms_per_ip", "room_size", "storage", "tokens"}

// Registry holds the counters of a server. Make it with New.
type Registry struct {
	RateLimited  Counter
	RoomsCreated Counter
	RoomsBurned  Counter // by their owner link
	RoomsExpired Counter
	Events       Counter

	requests [len(routes)][len(classes)]Counter
	refusals [len(limits)]Counter
	now      func() time.Time
	start    time.Time
}

// New returns a Registry whose uptime begins now.
func New(now func() time.Time) *Registry { return &Registry{now: now, start: now()} }

// Request counts an answered request.
func (r *Registry) Request(route Route, status int) {
	r.requests[route][min(max(status/100-2, 0), len(classes)-1)].Inc()
}

// Refused counts something that was not stored because of a limit.
func (r *Registry) Refused(limit Limit) { r.refusals[limit].Inc() }

// GaugeFuncs read the numbers that are not counted but looked up for every scrape.
type GaugeFuncs struct {
	Rooms        func(context.Context) (int64, error)
	StorageBytes func(context.Context) (int64, error)
	OpenStreams  func() int64
}

// WriteText writes all metrics. A number that cannot be read is left out, with a comment in its place.
func (r *Registry) WriteText(ctx context.Context, w io.Writer, g GaugeFuncs) error {
	var b bytes.Buffer
	head := func(name, kind, help string) {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, kind)
	}
	gauge := func(name, help string, read func() (int64, error)) {
		head(name, "gauge", help)
		if v, err := read(); err != nil {
			fmt.Fprintf(&b, "# error reading %s\n", name) // the error can name files
		} else {
			fmt.Fprintf(&b, "%s %d\n", name, v)
		}
	}
	number := func(name, help string, v int64) {
		gauge(name, help, func() (int64, error) { return v, nil })
	}
	counter := func(name, help string, c *Counter) {
		head(name, "counter", help)
		fmt.Fprintf(&b, "%s %d\n", name, c.Value())
	}

	gauge("kanished_rooms", "Rooms on this server.", func() (int64, error) { return g.Rooms(ctx) })
	gauge("kanished_storage_bytes", "Size of all data files, measured at most every 10 seconds.",
		func() (int64, error) { return g.StorageBytes(ctx) })
	number("kanished_open_streams", "Open live streams.", g.OpenStreams())

	const requests = "kanished_http_requests_total"
	head(requests, "counter", "Finished HTTP requests; a live stream counts when it ends.")
	for i, route := range routes {
		for j, class := range classes {
			fmt.Fprintf(&b, "%s{route=%q,class=%q} %d\n", requests, route, class, r.requests[i][j].Value())
		}
	}
	counter("kanished_rate_limited_total", "Requests answered with 429, and tool calls of AI apps refused by a rate limit.", &r.RateLimited)
	const refusals = "kanished_limit_refusals_total"
	head(refusals, "counter", "Rooms, changes and tokens that were not stored because of a limit.")
	for i, limit := range limits {
		fmt.Fprintf(&b, "%s{limit=%q} %d\n", refusals, limit, r.refusals[i].Value())
	}
	counter("kanished_rooms_created_total", "Rooms created.", &r.RoomsCreated)
	const deleted = "kanished_rooms_deleted_total"
	head(deleted, "counter", "Rooms deleted, by their owner link or because their time was over.")
	fmt.Fprintf(&b, "%s{reason=\"burn\"} %d\n", deleted, r.RoomsBurned.Value())
	fmt.Fprintf(&b, "%s{reason=\"expired\"} %d\n", deleted, r.RoomsExpired.Value())
	counter("kanished_events_total", "New events stored.", &r.Events)

	number("kanished_go_goroutines", "Goroutines.", int64(runtime.NumGoroutine()))
	number("kanished_go_heap_bytes", "Memory of heap objects.", heapBytes())
	number("kanished_uptime_seconds", "Time since the server started.", int64(r.now().Sub(r.start).Seconds()))

	_, err := w.Write(b.Bytes())
	return err
}

func heapBytes() int64 {
	sample := []runtimemetrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	runtimemetrics.Read(sample)
	if sample[0].Value.Kind() != runtimemetrics.KindUint64 {
		return 0 // this version of Go does not have it
	}
	return int64(sample[0].Value.Uint64())
}

// Handler answers GET with all metrics.
func (r *Registry) Handler(g GaugeFuncs) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "This address takes only GET requests.", http.StatusMethodNotAllowed)
			return
		}
		h := w.Header()
		h.Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		_ = r.WriteText(req.Context(), w, g) // the client is gone: nobody is left to tell
	})
}
