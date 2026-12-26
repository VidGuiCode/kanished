package metrics

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCounter(t *testing.T) {
	var c Counter
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() {
			for range 200 {
				c.Inc()
			}
			c.Add(3)
		})
	}
	wg.Wait()
	if got := c.Value(); got != 50*203 {
		t.Errorf("%d, want %d", got, 50*203)
	}
}

// goldenText is written by hand. The two numbers of the Go runtime are replaced by N.
const goldenText = `# HELP kanished_rooms Rooms on this server.
# TYPE kanished_rooms gauge
kanished_rooms 3
# HELP kanished_storage_bytes Size of all data files, measured at most every 10 seconds.
# TYPE kanished_storage_bytes gauge
kanished_storage_bytes 5368709120
# HELP kanished_open_streams Open live streams.
# TYPE kanished_open_streams gauge
kanished_open_streams 7
# HELP kanished_http_requests_total Finished HTTP requests; a live stream counts when it ends.
# TYPE kanished_http_requests_total counter
kanished_http_requests_total{route="api",class="2xx"} 2
kanished_http_requests_total{route="api",class="3xx"} 0
kanished_http_requests_total{route="api",class="4xx"} 1
kanished_http_requests_total{route="api",class="5xx"} 0
kanished_http_requests_total{route="stream",class="2xx"} 1
kanished_http_requests_total{route="stream",class="3xx"} 0
kanished_http_requests_total{route="stream",class="4xx"} 0
kanished_http_requests_total{route="stream",class="5xx"} 0
kanished_http_requests_total{route="mcp",class="2xx"} 0
kanished_http_requests_total{route="mcp",class="3xx"} 0
kanished_http_requests_total{route="mcp",class="4xx"} 1
kanished_http_requests_total{route="mcp",class="5xx"} 0
kanished_http_requests_total{route="oauth",class="2xx"} 1
kanished_http_requests_total{route="oauth",class="3xx"} 0
kanished_http_requests_total{route="oauth",class="4xx"} 0
kanished_http_requests_total{route="oauth",class="5xx"} 0
kanished_http_requests_total{route="static",class="2xx"} 0
kanished_http_requests_total{route="static",class="3xx"} 1
kanished_http_requests_total{route="static",class="4xx"} 0
kanished_http_requests_total{route="static",class="5xx"} 0
kanished_http_requests_total{route="health",class="2xx"} 0
kanished_http_requests_total{route="health",class="3xx"} 0
kanished_http_requests_total{route="health",class="4xx"} 0
kanished_http_requests_total{route="health",class="5xx"} 1
kanished_http_requests_total{route="other",class="2xx"} 0
kanished_http_requests_total{route="other",class="3xx"} 0
kanished_http_requests_total{route="other",class="4xx"} 1
kanished_http_requests_total{route="other",class="5xx"} 0
# HELP kanished_rate_limited_total Requests answered with 429, and tool calls of AI apps refused by a rate limit.
# TYPE kanished_rate_limited_total counter
kanished_rate_limited_total 4
# HELP kanished_limit_refusals_total Rooms, changes and tokens that were not stored because of a limit.
# TYPE kanished_limit_refusals_total counter
kanished_limit_refusals_total{limit="rooms"} 1
kanished_limit_refusals_total{limit="rooms_per_ip"} 2
kanished_limit_refusals_total{limit="room_size"} 3
kanished_limit_refusals_total{limit="storage"} 4
kanished_limit_refusals_total{limit="tokens"} 5
# HELP kanished_rooms_created_total Rooms created.
# TYPE kanished_rooms_created_total counter
kanished_rooms_created_total 6
# HELP kanished_rooms_deleted_total Rooms deleted, by their owner link or because their time was over.
# TYPE kanished_rooms_deleted_total counter
kanished_rooms_deleted_total{reason="burn"} 8
kanished_rooms_deleted_total{reason="expired"} 9
# HELP kanished_events_total New events stored.
# TYPE kanished_events_total counter
kanished_events_total 10
# HELP kanished_go_goroutines Goroutines.
# TYPE kanished_go_goroutines gauge
kanished_go_goroutines N
# HELP kanished_go_heap_bytes Memory of heap objects.
# TYPE kanished_go_heap_bytes gauge
kanished_go_heap_bytes N
# HELP kanished_uptime_seconds Time since the server started.
# TYPE kanished_uptime_seconds gauge
kanished_uptime_seconds 90
`

// known returns a Registry with the numbers of goldenText.
func known() *Registry {
	now := time.UnixMilli(1_800_000_000_000)
	r := New(func() time.Time { return now })
	now = now.Add(90*time.Second + 900*time.Millisecond)
	for _, q := range []struct {
		route  Route
		status int
	}{
		{RouteAPI, 200}, {RouteAPI, 204}, {RouteAPI, 404}, {RouteStream, 200}, {RouteMCP, 401}, {RouteOAuth, 201},
		{RouteStatic, 304}, {RouteHealth, 503}, {RouteOther, 405},
	} {
		r.Request(q.route, q.status)
	}
	for i, limit := range []Limit{LimitRooms, LimitRoomsPerIP, LimitRoomSize, LimitStorage, LimitTokens} {
		for range i + 1 {
			r.Refused(limit)
		}
	}
	r.RateLimited.Add(4)
	r.RoomsCreated.Add(6)
	r.RoomsBurned.Add(8)
	r.RoomsExpired.Add(9)
	r.Events.Add(10)
	return r
}

func gauges(roomsErr error) GaugeFuncs {
	return GaugeFuncs{
		Rooms:        func(context.Context) (int64, error) { return 3, roomsErr },
		StorageBytes: func(context.Context) (int64, error) { return 5 << 30, nil },
		OpenStreams:  func() int64 { return 7 },
	}
}

var runtimeRe = regexp.MustCompile(`(?m)^(kanished_go_\w+) [1-9][0-9]*$`)

func TestWriteText(t *testing.T) {
	text := func(g GaugeFuncs) string {
		var b strings.Builder
		if err := known().WriteText(t.Context(), &b, g); err != nil {
			t.Fatal(err)
		}
		return runtimeRe.ReplaceAllString(b.String(), "$1 N")
	}
	if got := text(gauges(nil)); got != goldenText {
		t.Errorf("got:\n%s\nwant:\n%s", got, goldenText)
	}
	want := strings.Replace(goldenText, "\nkanished_rooms 3\n", "\n# error reading kanished_rooms\n", 1)
	if got := text(gauges(errors.New("open /data/rooms: secret"))); got != want {
		t.Errorf("with an error, got:\n%s\nwant:\n%s", got, want)
	}
}

// TestRequestStatus: a status that no answer should have does not stop the server.
func TestRequestStatus(t *testing.T) {
	r := New(time.Now)
	for _, status := range []int{0, 101, 299} {
		r.Request(RouteAPI, status)
	}
	r.Request(RouteOther, 999)
	if a, b := r.requests[RouteAPI][0].Value(), r.requests[RouteOther][3].Value(); a != 3 || b != 1 {
		t.Errorf("%d and %d, want 3 and 1", a, b)
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("gone") }

func TestWriteTextError(t *testing.T) {
	if err := New(time.Now).WriteText(t.Context(), brokenWriter{}, gauges(nil)); err == nil {
		t.Error("the error of the writer is lost")
	}
}

func TestHandlerMethods(t *testing.T) {
	h := known().Handler(gauges(nil))
	for _, method := range []string{"GET", "POST", "HEAD", "DELETE", "OPTIONS"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(method, "/metrics", nil))
		if method == "GET" {
			if ct := rec.Header().Get("Content-Type"); rec.Code != http.StatusOK || ct != "text/plain; version=0.0.4; charset=utf-8" ||
				!strings.Contains(rec.Body.String(), "\nkanished_rooms 3\n") {
				t.Errorf("GET: %d %q %s", rec.Code, ct, rec.Body)
			}
			continue
		}
		if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "GET" || strings.Contains(rec.Body.String(), "kanished_") {
			t.Errorf("%s: %d, Allow %q, %s", method, rec.Code, rec.Header().Get("Allow"), rec.Body)
		}
	}
}
