package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

func testEvent(t *testing.T, roomID, id string) postEventRequest {
	t.Helper()
	return postEventRequest{ID: id, Blob: sealTestBlob(t, roomID)}
}

func testEvents(t *testing.T, roomID string, n int) []postEventRequest {
	t.Helper()
	evs := make([]postEventRequest, n)
	for i := range evs {
		evs[i] = testEvent(t, roomID, newEventID(t))
	}
	return evs
}

func batchBody(evs ...postEventRequest) []byte {
	b, err := json.Marshal(map[string]any{"events": evs})
	if err != nil {
		panic(err) // strings only
	}
	return b
}

func postBatch(t *testing.T, s *Server, roomID, auth string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	return doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events/batch", body, auth)
}

// batchResults checks for 201 and returns the results.
func batchResults(t *testing.T, rec *httptest.ResponseRecorder) []postEventResponse {
	t.Helper()
	var out postBatchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusCreated {
		t.Fatalf("batch: %d %s, want 201 with results", rec.Code, rec.Body.String())
	}
	return out.Results
}

func lastSeq(t *testing.T, s *Server, roomID string) int64 {
	t.Helper()
	m, err := s.st.Room(t.Context(), roomID)
	if err != nil {
		t.Fatal(err)
	}
	return m.LastSeq
}

// TestBatchEndpoint stores the largest batch, twice, while a stream is open.
func TestBatchEndpoint(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	edit := bearer(secrets[store.RoleEdit])
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")
	evs := testEvents(t, roomID, maxBatchEvents)
	first := batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs...)))
	if len(first) != len(evs) {
		t.Fatalf("%d results, want %d", len(first), len(evs))
	}
	for i, res := range first {
		if res.Seq != int64(i+1) || res.TS != first[0].TS || res.TS == 0 {
			t.Fatalf("result %d = %+v", i, res)
		}
	}
	again := batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs...)))
	if fmt.Sprint(again) != fmt.Sprint(first) || lastSeq(t, s, roomID) != int64(len(evs)) {
		t.Error("the same batch again gave other results or new events")
	}
	// Some are new: only these are sent, once, after all others.
	more := testEvents(t, roomID, 2)
	mixed := batchResults(t, postBatch(t, s, roomID, edit, batchBody(more[0], more[1], evs[4])))
	if len(mixed) != 3 || mixed[0].Seq != 501 || mixed[1].Seq != 502 || mixed[2] != first[4] {
		t.Errorf("mixed batch: %+v", mixed)
	}
	single := testEvents(t, roomID, 1)
	batchResults(t, postBatch(t, s, roomID, edit, batchBody(single...)))
	for i, want := range append(append(evs, more...), single...) {
		if env := envOf(t, c.nextEvent(t, 10*time.Second)); env.Seq != int64(i+1) || env.ID != want.ID || env.Blob != want.Blob || env.Actor != "link:edit" {
			t.Fatalf("event %d on the stream is %d %s by %s", i+1, env.Seq, env.ID, env.Actor)
		}
	}
}

// TestBatchKeepsSubscribers: a batch has more events than a subscriber's buffer has places. It takes
// one place and no bytes, so a stream that reads a moment later is not dropped.
func TestBatchKeepsSubscribers(t *testing.T) {
	s, _, roomID, secrets := newStreamTestServer(t)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	for range 3 {
		body := batchBody(testEvents(t, roomID, maxBatchEvents)...)
		for range 2 { // the second one stores nothing, so it adds no message
			batchResults(t, postBatch(t, s, roomID, bearer(secrets[store.RoleEdit]), body))
		}
	}
	if sub.Ended() || len(sub.C()) != 3 {
		t.Fatalf("ended: %v, %d messages; want an open subscription with 3", sub.Ended(), len(sub.C()))
	}
	if m := <-sub.C(); m.Event != room.Stored || m.Seq != maxBatchEvents || len(m.Data) != 0 {
		t.Errorf("message = %q %d with %d bytes", m.Event, m.Seq, len(m.Data))
	}
}

// TestBatchStreamOrder posts batches and single events at the same time: the stream has each event
// once, in order.
func TestBatchStreamOrder(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	edit := bearer(secrets[store.RoleEdit])
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "0")
	const writers, rounds, size = 3, 5, 20
	var bodies [2 * writers][rounds][]byte
	for w := range writers {
		for i := range rounds {
			bodies[w][i] = batchBody(testEvents(t, roomID, size)...)
			bodies[writers+w][i] = eventBody(t, roomID, newEventID(t))
		}
	}
	var wg sync.WaitGroup
	for w := range bodies {
		path := "/api/v1/rooms/" + roomID + "/events"
		if w < writers {
			path += "/batch"
		}
		wg.Go(func() {
			for _, body := range bodies[w] {
				if rec := doReq(t, s, "POST", path, body, edit); rec.Code != http.StatusCreated {
					t.Errorf("%s: %d", path, rec.Code)
				}
			}
		})
	}
	for want := int64(1); want <= writers*rounds*(size+1); want++ {
		if env := envOf(t, c.nextEvent(t, 10*time.Second)); env.Seq != want {
			t.Fatalf("seq %d on the stream, want %d", env.Seq, want)
		}
	}
	wg.Wait()
}

func TestBatchBadRequests(t *testing.T) {
	s, _ := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	good := testEvents(t, roomID, 4)
	with := func(i int, ev postEventRequest) []byte {
		evs := append([]postEventRequest(nil), good...)
		evs[i] = ev
		return batchBody(evs...)
	}
	raw := func(entry string) []byte {
		first, err := json.Marshal(good[0])
		if err != nil {
			t.Fatal(err)
		}
		return fmt.Appendf(nil, `{"events":[%s,%s]}`, first, entry)
	}
	const count, object = "events must have 1 to 500 entries", "events[1] must be an object with id and blob of one event"
	big := "AQ" + strings.Repeat("A", eventBlobLimit)
	cases := []struct {
		name string
		body []byte
		msg  string
	}{
		{"no events", []byte(`{"events":[]}`), count},
		{"events missing", []byte(`{}`), count},
		{"events null", []byte(`{"events":null}`), count},
		{"501 events", batchBody(testEvents(t, roomID, 501)...), count},
		{"501 bad entries", []byte(`{"events":[` + strings.Repeat("0,", 500) + `0]}`), count},
		{"not a list", []byte(`{"events":{"id":"x"}}`), "malformed JSON body"},
		{"another field", []byte(`{"events":[],"more":1}`), "unknown field more"},
		{"a cut body", batchBody(good...)[:300], "malformed JSON body"},
		{"id", with(2, postEventRequest{ID: "short", Blob: good[2].Blob}), "events[2].id must be 16 random bytes in base64url"},
		{"blob", with(3, postEventRequest{ID: good[3].ID, Blob: "AAAA"}), "events[3].blob is not a valid encrypted blob"},
		{"blob missing", with(1, postEventRequest{ID: good[1].ID}), "events[1].blob is not a valid encrypted blob"},
		{"large blob", with(0, postEventRequest{ID: good[0].ID, Blob: big}), "events[0].blob is too large"},
		{"an id twice", with(3, postEventRequest{ID: good[1].ID, Blob: good[3].Blob}), "events[3].id is the id of events[1] too"},
		{"null entry", raw("null"), "events[1].id must be 16 random bytes in base64url"},
		{"a number", raw("7"), object},
		{"a blob that is a number", raw(`{"id":"` + good[1].ID + `","blob":7}`), object},
		{"another field in an entry", raw(`{"id":"` + good[1].ID + `","blob":"` + good[1].Blob + `","seq":1}`), object},
		{"an entry over the limit of one event", raw(`{"id":"` + good[1].ID + `","blob":"` + good[1].Blob + `"` + strings.Repeat(" ", apiBodyLimit) + `}`), object},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if status, code, msg := errorBody(t, postBatch(t, s, roomID, edit, c.body)); status != 400 || code != "bad_request" || msg != c.msg {
				t.Errorf("%d %s %q, want 400 bad_request %q", status, code, msg, c.msg)
			}
		})
	}
	t.Run("events twice", func(t *testing.T) { // the last one counts, and it takes nothing from the first
		first := batchBody(good[0])
		body := fmt.Appendf(nil, `%s,"events":[{"id":"%s"}]}`, first[:len(first)-1], good[1].ID)
		const want = "events[0].blob is not a valid encrypted blob"
		if status, _, msg := errorBody(t, postBatch(t, s, roomID, edit, body)); status != 400 || msg != want {
			t.Errorf("%d %q, want 400 %q", status, msg, want)
		}
	})
	t.Run("over 4 MiB", func(t *testing.T) {
		body := append([]byte(`{"events":[`), bytes.Repeat([]byte(" "), batchBodyLimit)...)
		if status, code, _ := errorBody(t, postBatch(t, s, roomID, edit, body)); status != 413 || code != "payload_too_large" {
			t.Errorf("%d %s, want 413 payload_too_large", status, code)
		}
	})
	t.Run("view link", func(t *testing.T) {
		for _, body := range [][]byte{batchBody(good...), []byte("{")} { // refused before the body is read
			rec := postBatch(t, s, roomID, bearer(secrets[store.RoleView]), body)
			if status, code, _ := errorBody(t, rec); status != 403 || code != "forbidden" {
				t.Errorf("%d %s, want 403 forbidden", status, code)
			}
		}
	})
	if n := lastSeq(t, s, roomID); n != 0 {
		t.Errorf("lastSeq = %d: a refused batch stored events", n)
	}
}

// TestBatchLargest: a batch that nearly fills the body limit is stored and read back.
func TestBatchLargest(t *testing.T) {
	s, _ := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(key, roomID, crypto.PurposeEvent, make([]byte, eventBlobLimit*3/4-30))
	if err != nil || len(blob) > eventBlobLimit {
		t.Fatalf("blob of %d, %v", len(blob), err)
	}
	evs := testEvents(t, roomID, 63)
	for i := range evs {
		evs[i].Blob = blob
	}
	body := batchBody(evs...)
	if len(body) < batchBodyLimit*49/50 || len(body) > batchBodyLimit {
		t.Fatalf("the body has %d bytes", len(body))
	}
	size, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	least := size + int64(len(evs)*len(blob))
	for i := range 2 { // the second one adds nothing
		if res := batchResults(t, postBatch(t, s, roomID, bearer(secrets[store.RoleEdit]), body)); res[62].Seq != 63 {
			t.Errorf("last result %+v", res[62])
		}
		after, err := s.storage.Get(t.Context())
		if err != nil || after < least || i == 1 && after != size {
			t.Errorf("total size %d after %d, %v; want at least %d and no growth by a retry", after, size, err, least)
		}
		size = after
	}
	if used := s.snapshotBodies.budget.Used() + s.apiBodies.budget.Used(); used != 0 {
		t.Errorf("%d bytes of memory are still taken", used)
	}
}

// TestBatchDecodeMemory: the entries over the limit take no memory, whatever their number.
func TestBatchDecodeMemory(t *testing.T) {
	body := []byte(`{"events":[` + strings.Repeat("0,", batchBodyLimit/2-10) + `0]}`)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	var req postBatchRequest
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&after)
	if used := after.TotalAlloc - before.TotalAlloc; used > 4<<20 {
		t.Errorf("%d bytes for %d bytes of JSON", used, len(body))
	}
	if _, problem := checkBatch(&req); problem == "" {
		t.Error("two million entries were accepted")
	}
}

func TestBatchRoomFull(t *testing.T) {
	cfg := config.Default()
	cfg.MaxRoomSize = config.MinRoomSize
	s, _ := configuredServer(t, cfg)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	// Too large together, not one by one.
	evs := testEvents(t, roomID, maxBatchEvents)
	for i := range evs {
		evs[i].Blob += strings.Repeat("A", 4*150)
	}
	if status, code, _ := errorBody(t, postBatch(t, s, roomID, edit, batchBody(evs...))); status != 507 || code != "room_full" {
		t.Errorf("%d %s, want 507 room_full", status, code)
	}
	if n := lastSeq(t, s, roomID); n != 0 {
		t.Errorf("lastSeq = %d, want 0", n)
	}
	batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs[:5]...)))
}

func TestBatchStorageFull(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	wantFull := func(what string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if status, code, msg := errorBody(t, rec); status != 507 || code != "storage_full" || msg != storageFullEventMessage {
			t.Errorf("%s: %d %s %q, want 507 storage_full", what, status, code, msg)
		}
	}
	evs := testEvents(t, roomID, 3)
	s.writer = fullWriter{s.st}
	wantFull("a full disk", postBatch(t, s, roomID, edit, batchBody(evs...)))
	s.writer = s.st

	first := batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs[:2]...)))
	fillStorage(s, clock)
	if again := batchResults(t, postBatch(t, s, roomID, edit, batchBody(evs[:2]...))); fmt.Sprint(again) != fmt.Sprint(first) {
		t.Errorf("a retry on full storage: %v, want %v", again, first)
	}
	wantFull("one new event", postBatch(t, s, roomID, edit, batchBody(evs...)))
	if n := lastSeq(t, s, roomID); n != 2 {
		t.Errorf("lastSeq = %d, want 2", n)
	}
}

// TestBatchIsOneRequest: a batch takes one request from the budget of the link and moves the room's
// last activity.
func TestBatchIsOneRequest(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitLink = config.RateLimit{N: 1, Per: time.Minute}
	s, clock := configuredServer(t, cfg)
	roomID, secrets := newTestRoom(t, s)
	edit := bearer(secrets[store.RoleEdit])
	clock.add(time.Hour)
	batchResults(t, postBatch(t, s, roomID, edit, batchBody(testEvents(t, roomID, 50)...)))
	want429(t, postBatch(t, s, roomID, edit, batchBody(testEvents(t, roomID, 1)...)))
	m, err := s.st.Room(t.Context(), roomID)
	if err != nil || m.LastActivityAt != s.nowMillis() || m.LastSeq != 50 {
		t.Errorf("last activity %d, lastSeq %d, %v; want %d and 50", m.LastActivityAt, m.LastSeq, err, s.nowMillis())
	}
}
