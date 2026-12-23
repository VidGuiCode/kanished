package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/VidGuiCode/kanished/internal/store"
)

// slowSource sends size bytes at rate bytes per second, in pieces as they come from a network. It
// ends when stop is closed, as a read does at its deadline.
type slowSource struct {
	left, rate int
	stalls     int           // this many bytes before the end nothing more comes
	drip       time.Duration // or, when set, one byte each time
	pause      time.Duration // or, when set, the rest comes after this time
	stop       chan struct{}
}

func (r *slowSource) Read(p []byte) (int, error) {
	if r.left == 0 {
		return 0, io.EOF
	}
	n := min(len(p), r.left-r.stalls)
	wait := time.Duration(n) * time.Second / time.Duration(r.rate)
	if r.left <= r.stalls {
		switch {
		case r.pause > 0:
			n, wait, r.stalls = 1, r.pause, 0
		case r.drip > 0:
			n, wait = 1, r.drip
		default:
			<-r.stop
			return 0, os.ErrDeadlineExceeded
		}
	}
	select {
	case <-time.After(wait):
	case <-r.stop:
		return 0, os.ErrDeadlineExceeded
	}
	r.left -= n
	return n, nil
}

// client is one upload of TestUploadsTogether.
type client struct {
	key        string
	size, rate int
	after      time.Duration // when it starts
	stalls     int           // the last bytes, which never come
	drip       time.Duration // or one by one, with this time between them
	pause      time.Duration // or after this time
}

// uploadAll runs the uploads against us with the server's times and returns how many were stored
// and when the last one ended.
func uploadAll(us *uploads, clients []client) (stored int, took time.Duration) {
	var wg sync.WaitGroup
	var n atomic.Int64
	start := time.Now()
	for _, c := range clients {
		wg.Go(func() {
			time.Sleep(c.after)
			src := &slowSource{left: c.size, rate: c.rate, stalls: c.stalls, drip: c.drip, pause: c.pause, stop: make(chan struct{})}
			end := sync.OnceFunc(func() { close(src.stop) })
			timeout := time.AfterFunc(30*time.Second, end) // the server's ReadTimeout
			defer timeout.Stop()
			u := &upload{from: us, src: src, ctx: context.Background(), key: c.key, size: int64(c.size), wait: memoryWait, began: time.Now(), stop: end}
			us.start(u)
			defer us.release(u)
			var err error
			for buf := make([]byte, 4<<10); err == nil; {
				_, err = u.Read(buf)
			}
			if u.arrived() || err != io.EOF {
				return
			}
			time.Sleep(100 * time.Millisecond) // the store writes it
			n.Add(1)
		})
	}
	wg.Wait()
	return int(n.Load()), time.Since(start)
}

// TestUploadsTogether sends uploads that need more memory together than there is, at every speed:
// at least one is always stored, and no more are refused than the memory asks for.
func TestUploadsTogether(t *testing.T) {
	const kb, mb = 1000, 1000 * 1000
	run := func(t *testing.T, us func() *uploads, clients []client, atLeast int) {
		t.Helper()
		synctest.Test(t, func(t *testing.T) {
			us := us()
			stored, took := uploadAll(us, clients)
			if stored < atLeast {
				t.Errorf("%d of %d stored after %s, want at least %d", stored, len(clients), took, atLeast)
			}
			if used := us.budget.Used(); used != 0 || len(us.active) != 0 {
				t.Errorf("%d bytes and %d uploads left at the end", used, len(us.active))
			}
		})
	}
	snapshots := func() *uploads { return newUploads(snapshotBodyMemory, snapshotBodyMemory) }
	changes := func() *uploads { return newUploads(apiBodyMemory, apiBodyMemoryPerClient) }

	for _, size := range []int{2_000 * kb, 2_670 * kb, 4_270 * kb, 8_270 * kb} {
		for _, rate := range []int{100 * kb, 200 * kb, 260 * kb, 300 * kb, 1 * mb, 20 * mb, 1000 * mb} {
			if time.Duration(size)*time.Second/time.Duration(rate) > 29*time.Second {
				continue // it does not arrive in time alone either
			}
			for _, n := range []int{2, 3, 4, 6, 12} {
				t.Run(fmt.Sprintf("%d x %d kB at %d kB/s", n, size/kb, rate/kb), func(t *testing.T) {
					clients := make([]client, n)
					for i := range clients {
						clients[i] = client{key: fmt.Sprint(i), size: size, rate: rate}
					}
					run(t, snapshots, clients, min(n, max(1, snapshotBodyLimit/size-1)))
				})
			}
		}
	}
	t.Run("changes of one address", func(t *testing.T) {
		for _, rate := range []int{10 * kb, 50 * kb, 1 * mb, 100 * mb} {
			clients := make([]client, 40)
			for i := range clients {
				clients[i] = client{key: "a", size: 87 * kb, rate: rate}
			}
			run(t, changes, clients, 6)
		}
	})
	t.Run("two wait beside one that stalls", func(t *testing.T) {
		clients := []client{
			{key: "a", size: 8 * mb, rate: 20 * mb, stalls: 5 * mb},
			{key: "b", size: 4_270 * kb, rate: 20 * mb},
			{key: "c", size: 4_270 * kb, rate: 20 * mb},
		}
		run(t, snapshots, clients, 1)
	})
	t.Run("different starts and speeds", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(1, 2))
		for range 100 {
			size := 1_000*kb + rnd.IntN(7_300*kb)
			slowest := max(100*kb, size/20) // each would arrive in 20 s alone
			clients := make([]client, 2+rnd.IntN(8))
			for i := range clients {
				rate := slowest + rnd.IntN(slowest)
				if rnd.IntN(4) == 0 {
					rate = 5 * mb
				}
				clients[i] = client{key: fmt.Sprint(i % 3), size: size, rate: rate, after: time.Duration(rnd.Int64N(int64(time.Second)))}
			}
			run(t, snapshots, clients, 1)
		}
	})
}

// TestSlowUploadsKeepComing starts a slow upload every few seconds, for longer than one takes: those
// that are almost done are not ended for the new ones.
func TestSlowUploadsKeepComing(t *testing.T) {
	const kb = 1000
	run := func(t *testing.T, clients []client) (stored int) {
		t.Helper()
		synctest.Test(t, func(t *testing.T) {
			stored, _ = uploadAll(newUploads(snapshotBodyMemory, snapshotBodyMemory), clients)
		})
		return stored
	}
	// Equal boards at 200 kB/s, as from the browsers of one room.
	for _, c := range []struct {
		size    int
		every   time.Duration
		n       int
		atLeast int
	}{
		{5_000 * kb, 5 * time.Second, 14, 4},
		{5_000 * kb, 5 * time.Second, 60, 15},
		{4_000 * kb, 3 * time.Second, 60, 20},
		{2_670 * kb, 2 * time.Second, 60, 35},
	} {
		t.Run(fmt.Sprintf("%d x %d kB, one every %s", c.n, c.size/kb, c.every), func(t *testing.T) {
			clients := make([]client, c.n)
			for i := range clients {
				clients[i] = client{key: fmt.Sprint(i), size: c.size, rate: 200 * kb, after: time.Duration(i) * c.every}
			}
			if stored := run(t, clients); stored < c.atLeast {
				t.Errorf("%d stored, want at least %d", stored, c.atLeast)
			}
		})
	}
	// Different boards and speeds: about 235 of 600. About 160 when only the bytes that arrived decide,
	// 172 when the delay does.
	t.Run("different sizes and speeds", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(3, 4))
		stored, sent := 0, 0
		for range 10 {
			clients := make([]client, 60)
			var after time.Duration
			for i := range clients {
				rate := 120*kb + rnd.IntN(140*kb)
				after += time.Duration(rnd.Int64N(int64(2500 * time.Millisecond)))
				clients[i] = client{key: fmt.Sprint(i), size: rate * (5 + rnd.IntN(20)), rate: rate, after: after}
			}
			stored += run(t, clients)
			sent += len(clients)
		}
		if stored < 210 {
			t.Errorf("%d of %d stored, want at least 210", stored, sent)
		}
	})
}

// TestStalledUploadsGiveWay fills the memory for changes with uploads that sent almost all and then
// stall, and new ones keep coming: a client on a slow line still gets its changes stored.
func TestStalledUploadsGiveWay(t *testing.T) {
	const n = 10
	for _, c := range []struct {
		name  string
		rest  int
		every time.Duration // between two bytes of the rest; 0: they never come
	}{
		{"last byte missing", 1, 0},
		{"a byte per second", 40, time.Second},
		{"many small bytes", 800, 50 * time.Millisecond},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var clients []client
				for i := range 150 { // none of these is ever complete: the ReadTimeout comes first
					after := time.Duration(max(0, i-24)) * 500 * time.Millisecond
					clients = append(clients, client{key: fmt.Sprint(i % 6), size: apiBodyLimit, rate: 100 << 20, after: after, stalls: c.rest, drip: c.every})
				}
				for i := range n {
					clients = append(clients, client{key: "slow", size: 125_000, rate: 20_000, after: time.Duration(3+7*i) * time.Second})
				}
				if stored, _ := uploadAll(newUploads(apiBodyMemory, apiBodyMemoryPerClient), clients); stored < n-1 {
					t.Errorf("%d of %d slow changes stored, want at least %d", stored, n, n-1)
				}
			})
		})
	}
}

// TestPausedUploads sends more changes over slow lines than there is memory for, and each pauses once
// on its way: those that pause are not ended for the ones that have just begun. About 410 are
// stored, and 70 when a pause counts for much more than its length.
func TestPausedUploads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		clients := make([]client, 1000)
		for i := range clients {
			clients[i] = client{key: fmt.Sprint(i), size: 64_000, rate: 12_000, after: time.Duration(i) * 40 * time.Millisecond, stalls: 19_000, pause: 2500 * time.Millisecond}
		}
		if stored, _ := uploadAll(newUploads(apiBodyMemory, apiBodyMemoryPerClient), clients); stored < 350 {
			t.Errorf("%d of %d stored, want at least 350", stored, len(clients))
		}
	})
}

// TestWhichLateUploadGivesWay checks the choice between uploads that are all late.
func TestWhichLateUploadGivesWay(t *testing.T) {
	type up struct {
		size, got int64
		sending   time.Duration // at a steady speed
		silent    time.Duration // since then, while the server waits for the client
		waits     time.Duration // since then, while it waits for memory
	}
	const kb, s = 1000, time.Second
	cases := []struct {
		name string
		ups  []up // the first one asks
		ends int
	}{
		{"same size and speed: the newer one", []up{{5000 * kb, 4000 * kb, 20 * s, 0, 0}, {5000 * kb, 1000 * kb, 5 * s, 0, 0}}, 1},
		{"it can be the one that asks", []up{{5000 * kb, 1000 * kb, 5 * s, 0, 0}, {5000 * kb, 4000 * kb, 20 * s, 0, 0}}, 0},
		{"same size and part: the slower one", []up{{5000 * kb, 2000 * kb, 10 * s, 0, 0}, {5000 * kb, 2000 * kb, 15 * s, 0, 0}}, 1},
		{"same part and speed: the larger one", []up{{3000 * kb, 2000 * kb, 10 * s, 0, 0}, {5000 * kb, 2000 * kb, 10 * s, 0, 0}}, 1},
		{"one that stalls", []up{{5000 * kb, 2000 * kb, 10 * s, 0, 0}, {5000 * kb, 3000 * kb, 29 * s, 0, 0}}, 1},
		{"one that is silent before its last bytes", []up{{5000 * kb, 1000 * kb, 5 * s, 0, 0}, {5000 * kb, 4999 * kb, 20 * s, 18 * s, 0}}, 1},
		{"not one that pauses before its last bytes", []up{{64 * kb, 16 * kb, 1333 * time.Millisecond, 0, 0}, {64 * kb, 57 * kb, 4750 * time.Millisecond, 3 * s, 0}}, 0},
		{"not one that waits for memory", []up{{5000 * kb, 4000 * kb, 20 * s, 0, 4 * s}, {5000 * kb, 1000 * kb, 5 * s, 0, 0}}, 1},
		{"never one in time", []up{{5000 * kb, 4000 * kb, 20 * s, 0, 0}, {5000 * kb, 100 * kb, s, 0, 0}}, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			us := newUploads(100, 100)
			var ups []*upload
			var ended []*bool
			for _, h := range c.ups {
				u, e := holder(us, "a", 50, 0)
				u.size = h.size
				sent := time.Now().Add(-h.silent - h.waits)
				u.began = sent.Add(-h.sending)
				const parts = 100
				for i := range time.Duration(parts) {
					u.arrive(h.got/parts, u.began.Add((i+1)*h.sending/parts))
				}
				if h.waits > 0 {
					u.since = sent
				}
				ups, ended = append(ups, u), append(ended, e)
			}
			us.makeRoom(ups[0], 10, time.Now())
			for i, e := range ended {
				if *e != (i == c.ends) {
					t.Errorf("upload %d ended: %v, want %v", i, *e, i == c.ends)
				}
			}
		})
	}
}

// TestDripGetsSlower lets half of the last bytes arrive every 3 s, so they never take long at the speed
// just before: the upload does not seem almost done.
func TestDripGetsSlower(t *testing.T) {
	now := time.Now()
	u := &upload{from: newUploads(1, 1), size: apiBodyLimit, began: now}
	u.arrive(apiBodyLimit-1024, now)
	for n := int64(512); n > 0; n /= 2 {
		now = now.Add(3 * time.Second)
		u.arrive(n, now)
	}
	if left := u.left(now); left < 20 {
		t.Errorf("%.1f s left after 30 s of dripping, want at least 20", left)
	}
}

// TestUploadSize checks what counts as the size of an upload: what the client announced, or the
// limit when it announced nothing.
func TestUploadSize(t *testing.T) {
	for _, c := range []struct{ announced, want int64 }{{5, 5}, {0, 0}, {-1, 100}} {
		r := httptest.NewRequest(http.MethodPut, "/", strings.NewReader("{   }"))
		r.ContentLength = c.announced
		if u := limitBody(httptest.NewRecorder(), r, 100); u.size != c.want {
			t.Errorf("announced %d: size %d, want %d", c.announced, u.size, c.want)
		}
	}
}

// holder adds an upload of key that holds memory and waits for more since waits ago; 0: it does not
// wait.
func holder(us *uploads, key string, held int64, waits time.Duration) (u *upload, ended *bool) {
	ended = new(bool)
	u = &upload{from: us, ctx: context.Background(), key: key, wait: time.Second, stop: func() { *ended = true }}
	us.start(u)
	now := time.Now()
	u.began = now
	if waits > 0 {
		u.since = now.Add(-waits)
	}
	if !us.budget.TryAcquire(key, held) {
		panic("the test holds more than there is")
	}
	u.held = held
	return u, ended
}

// TestWhichUploadGivesWay checks the choice between uploads that are all in time.
func TestWhichUploadGivesWay(t *testing.T) {
	const ms = time.Millisecond
	type up struct {
		key   string
		held  int64
		waits time.Duration
	}
	cases := []struct {
		name string
		ups  []up // oldest first; the total is 100, 60 for one key
		asks int  // this one asks for need
		need int64
		ends []int
	}{
		{"the newer one", []up{{"a", 50, ms}, {"b", 50, ms}}, 0, 10, []int{1}},
		{"not the older one", []up{{"a", 50, ms}, {"b", 50, ms}}, 1, 10, nil},
		{"the newest first", []up{{"a", 20, ms}, {"b", 40, ms}, {"c", 40, ms}}, 0, 10, []int{2}},
		{"as many as it takes", []up{{"a", 20, ms}, {"b", 30, ms}, {"c", 20, ms}, {"d", 30, ms}}, 0, 40, []int{2, 3}},
		{"nobody while one arrives", []up{{"a", 40, ms}, {"b", 30, 0}, {"c", 30, ms}}, 0, 10, nil},
		{"one arrives for too long", []up{{"a", 40, 600 * ms}, {"b", 30, 0}, {"c", 30, ms}}, 0, 10, []int{2}},
		{"never one that arrives", []up{{"a", 40, 600 * ms}, {"b", 60, 0}}, 0, 10, nil},
		{"own share: no other key", []up{{"a", 60, 600 * ms}, {"b", 20, ms}, {"b", 20, ms}}, 0, 10, nil},
		{"own share: own uploads", []up{{"a", 30, ms}, {"a", 30, ms}, {"b", 30, ms}}, 0, 10, []int{1}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			us := newUploads(100, 60)
			var ups []*upload
			var ended []*bool
			for _, h := range c.ups {
				u, e := holder(us, h.key, h.held, h.waits)
				ups, ended = append(ups, u), append(ended, e)
			}
			us.makeRoom(ups[c.asks], c.need, time.Now())
			us.makeRoom(ups[c.asks], c.need, time.Now()) // what was ended is on its way back: no more end
			var got []int
			for i, e := range ended {
				if *e {
					got = append(got, i)
				}
			}
			if fmt.Sprint(got) != fmt.Sprint(c.ends) {
				t.Errorf("ended %v, want %v", got, c.ends)
			}
		})
	}
}

// TestOwnShareSparesOthers uses up the share of one client: an upload of another client that is late
// goes on. It ends once the total is used up.
func TestOwnShareSparesOthers(t *testing.T) {
	us := newUploads(100, 60)
	other, ended := holder(us, "b", 30, 0)
	other.began = time.Now().Add(-10 * time.Second)
	own, ownEnded := holder(us, "a", 50, 0)
	own.began = time.Now().Add(-5 * time.Second)
	asks, _ := holder(us, "a", 5, time.Millisecond)

	us.makeRoom(asks, 30, time.Now()) // more than a's share and more than the total has left
	if *ended || !*ownEnded {
		t.Fatalf("with the own share used up: other client ended %v, own late upload ended %v; want only the own one", *ended, *ownEnded)
	}
	us.release(own)
	if us.makeRoom(asks, 20, time.Now()); *ended {
		t.Fatal("the other client's upload ended although there is room")
	}
	if !us.budget.TryAcquire("c", 60) {
		t.Fatal("no room for a third client")
	}
	if us.makeRoom(asks, 20, time.Now()); !*ended {
		t.Error("the late upload goes on although the total is used up")
	}
}

// TestEndedUploadStopsWaiting ends an upload while it waits for memory: it does not hold its part
// until its own wait is over.
func TestEndedUploadStopsWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		us := newUploads(100, 100)
		old, _ := holder(us, "a", 60, 0)
		waiting, _ := holder(us, "b", 40, 0)
		waiting.wait, old.wait = memoryWait, memoryWait
		start := time.Now()
		go func() {
			if waiting.take(10) {
				t.Error("the newer upload got memory")
			}
			us.release(waiting)
		}()
		synctest.Wait()
		if !old.take(10) {
			t.Error("the older upload was refused")
		}
		if took := time.Since(start); took > 100*time.Millisecond {
			t.Errorf("the older upload waited %s", took)
		}
	})
}

// snapshotBody returns the body of a PUT …/snapshot of about size bytes.
func snapshotBody(size int) string {
	head := `{"upToSeq":1,"formatVersion":1,"blob":"`
	return head + testBlobOf((size-len(head)-2)/4*4) + `"}`
}

// send writes text on the connection at rate bytes per second (0: at once). A server that ended the
// upload may have closed the connection, so errors say nothing here.
func send(c net.Conn, text string, rate int) {
	const part = 2 << 10
	for rate > 0 && len(text) > part {
		_, _ = io.WriteString(c, text[:part])
		text = text[part:]
		time.Sleep(part * time.Second / time.Duration(rate))
	}
	_, _ = io.WriteString(c, text)
}

// TestSnapshotsWaitForEachOther sends two uploads that hold all memory together and both need more:
// the older one is stored at once, and only the newer one is refused.
func TestSnapshotsWaitForEachOther(t *testing.T) {
	t.Parallel()
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const size = 150_000
	s.snapshotBodies = newUploads(bodyCost*size, bodyCost*size)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 1, 40)
	addr := runServer(t, s)
	body := snapshotBody(size)
	head := uploadHead("PUT", "/api/v1/rooms/"+roomID+"/snapshot", bearer(secrets[store.RoleEdit]), len(body))
	held := func(n int) func() bool {
		return func() bool { return s.snapshotBodies.budget.Used() == int64(bodyCost*n) }
	}
	const part = 80_000
	older := rawRequest(t, addr, head+body[:part])
	waitFor(t, 2*time.Second, held(part-smallBody), "the first part did not arrive")
	newer := rawRequest(t, addr, head+body[:part])
	waitFor(t, 2*time.Second, held(2*(part-smallBody)), "the second part did not arrive")

	start := time.Now()
	go send(newer, body[part:], 0)
	go send(older, body[part:], 0)
	if res := answerOf(t, older); res.StatusCode != http.StatusNoContent {
		t.Errorf("older upload: %d, want 204", res.StatusCode)
	}
	if res := answerOf(t, newer); res.StatusCode != http.StatusTooManyRequests {
		t.Errorf("newer upload: %d, want 429", res.StatusCode)
	}
	if took := time.Since(start); took > memoryWait/2 {
		t.Errorf("they waited %s for each other", took)
	}
}

// TestSlowSnapshotsTogether sends equal uploads that are all late when the memory is used up: only
// as many end as needed.
func TestSlowSnapshotsTogether(t *testing.T) {
	t.Parallel()
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const size, n = 90_000, 4
	s.snapshotBodies = newUploads(bodyCost*3*size, bodyCost*3*size) // for three of the four
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 1, 40)
	addr := runServer(t, s)
	body := snapshotBody(size)
	head := uploadHead("PUT", "/api/v1/rooms/"+roomID+"/snapshot", bearer(secrets[store.RoleEdit]), len(body))
	var conns []net.Conn
	for range n {
		c := rawRequest(t, addr, head)
		conns = append(conns, c)
		go send(c, body, 40_000)
	}
	stored := 0
	for _, c := range conns {
		if res := answerOf(t, c); res.StatusCode == http.StatusNoContent {
			stored++
		}
	}
	if stored < n-2 {
		t.Errorf("%d of %d slow uploads stored, want at least %d", stored, n, n-2)
	}
}

// TestOtherClientsUploadSurvives lets one address use up its share with unfinished uploads while
// another address sends a change slowly: the change is stored.
func TestOtherClientsUploadSurvives(t *testing.T) {
	t.Parallel()
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.rl.trusted = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	roomID, secrets := newTestRoom(t, s)
	addr := runServer(t, s)
	head := func(ip string, size int) string {
		h := uploadHead("POST", "/api/v1/rooms/"+roomID+"/events", bearer(secrets[store.RoleEdit]), size)
		return strings.Replace(h, "\r\n", "\r\nX-Forwarded-For: "+ip+"\r\n", 1)
	}
	event := `{"id":"` + newEventID(t) + `","blob":"` + testBlobOf(60_000) + `"}`
	slow := rawRequest(t, addr, head("198.51.100.1", len(event))+event[:20_000])
	time.Sleep(uploadGrace + 200*time.Millisecond) // late from here on

	var greedy []net.Conn
	for range 8 {
		c := rawRequest(t, addr, head("203.0.113.9", apiBodyLimit))
		greedy = append(greedy, c)
		go send(c, strings.Repeat(" ", apiBodyLimit-1), 0)
	}
	refused := make(chan struct{}, len(greedy))
	for _, c := range greedy {
		go func() {
			if _, err := c.Read(make([]byte, 1)); err == nil || errors.Is(err, io.EOF) {
				refused <- struct{}{}
			}
		}()
	}
	select {
	case <-refused: // the address has used up its share
	case <-time.After(10 * time.Second):
		t.Fatal("no upload of the greedy address was refused")
	}
	if used := s.apiBodies.budget.Used(); used > apiBodyMemory/2 {
		t.Fatalf("%d bytes in use: the total was to have room", used)
	}
	send(slow, event[20_000:], 0)
	if res := answerOf(t, slow); res.StatusCode != http.StatusCreated {
		t.Errorf("slow change of another address: %d, want 201", res.StatusCode)
	}
}
