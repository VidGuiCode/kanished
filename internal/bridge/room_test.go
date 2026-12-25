package bridge

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/mcp"
)

// testPayload is a card.created payload with the given title.
func testPayload(title string) events.Payload {
	return events.Payload{V: 1, Type: events.TypeCardCreated, By: "tok_tokenAAAAAA", At: 1,
		Data: fmt.Appendf(nil, `{"cardId":"card0000001","columnId":"colTodo0001","title":%q,"after":null}`, title)}
}

// fakeAPI is an in-memory room behind the HTTP API of PROTOCOL.md §6.1, enough for the bridge.
type fakeAPI struct {
	mu         sync.Mutex
	rights     string // "" leaves the field out of the room info
	envs       []events.Envelope
	ids        map[string]int64
	afters     []string // the `after` of every GET events
	methods    []string // "METHOD path" of every request
	snapSeq    int64
	snapBlob   *string
	older      map[int64]string // snapshots behind the newest one, by upToSeq
	first      int64            // the oldest stored seq (0 → 1): the events before it were compacted
	active     []string         // activeTokens of the room info (nil leaves it out, as an older server does)
	format     int              // formatVersion of the room info (0 leaves it out)
	snapStatus int              // the answer of PUT snapshot (0 → 204)
	snapBody   string           // the body of that answer ("" → the server's JSON error)
	puts       []int64
}

func newFakeAPI(rights string) *fakeAPI {
	return &fakeAPI{rights: rights, ids: map[string]int64{}}
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.methods = append(f.methods, r.Method+" "+r.URL.Path)
	base := "/api/v1/rooms/" + testRoomID
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == "GET" && r.URL.Path == base:
		info := map[string]any{"roomId": testRoomID, "role": "edit", "createdAt": 1, "lastActivityAt": 2,
			"inactivityDays": 30, "webConnectorActive": false, "webConnectorSince": nil,
			"limits": map[string]any{"maxCardsPerRoom": 50, "maxColumnsPerBoard": 7, "maxRoomSize": 1}, "sizeBytes": 3}
		if f.rights != "" {
			info["rights"] = f.rights
		}
		if f.active != nil {
			info["activeTokens"] = f.active
		}
		if f.format != 0 {
			info["formatVersion"] = f.format
		}
		_ = json.NewEncoder(w).Encode(info)
	case r.Method == "GET" && r.URL.Path == base+"/snapshot":
		if q := r.URL.Query().Get("before"); q != "" {
			before, _ := strconv.ParseInt(q, 10, 64)
			answer := map[string]any{"upToSeq": 0, "blob": nil, "formatVersion": 0}
			for seq, blob := range f.older {
				if seq < before {
					answer = map[string]any{"upToSeq": seq, "blob": blob, "formatVersion": 1}
				}
			}
			_ = json.NewEncoder(w).Encode(answer)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"upToSeq": f.snapSeq, "blob": f.snapBlob, "formatVersion": 1})
	case r.Method == "GET" && r.URL.Path == base+"/events":
		after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		f.afters = append(f.afters, r.URL.Query().Get("after"))
		out := []events.Envelope{}
		for _, e := range f.envs {
			if e.Seq > after && e.Seq >= f.first && len(out) < limit {
				out = append(out, e)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"events": out, "lastSeq": int64(len(f.envs))})
	case r.Method == "POST" && r.URL.Path == base+"/events":
		var body struct{ ID, Blob string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if seq, ok := f.ids[body.ID]; ok {
			_ = json.NewEncoder(w).Encode(map[string]any{"seq": seq, "ts": 1})
			return
		}
		seq := int64(len(f.envs) + 1)
		f.envs = append(f.envs, events.Envelope{Seq: seq, ID: body.ID, Actor: "token:tokenAAAAAA", TS: 1795770000000 + seq, Blob: body.Blob})
		f.ids[body.ID] = seq
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"seq": seq, "ts": 1})
	case r.Method == "PUT" && r.URL.Path == base+"/snapshot":
		var body struct {
			UpToSeq int64  `json:"upToSeq"`
			Blob    string `json:"blob"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.puts = append(f.puts, body.UpToSeq)
		if f.snapStatus != 0 {
			w.WriteHeader(f.snapStatus)
			_, _ = io.WriteString(w, cmp.Or(f.snapBody, `{"error":{"code":"x","message":"refused"}}`))
			return
		}
		f.snapSeq, f.snapBlob = body.UpToSeq, &body.Blob
		w.WriteHeader(204)
	default:
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"error":{"code":"not_found","message":"not found"}}`)
	}
}

// seed appends n sealed events posted by "another client": room.created, then cards.
func (f *fakeAPI) seed(t *testing.T, k crypto.Key, n int) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := 0; i < n; i++ {
		seq := int64(len(f.envs) + 1)
		p := events.Payload{V: 1, Type: events.TypeCardCreated, By: "memberAna01", At: 1,
			Data: fmt.Appendf(nil, `{"cardId":"card%07d","columnId":"colTodo0001","title":"Card %d","after":null}`, seq, seq)}
		if seq == 1 {
			p = events.Payload{V: 1, Type: events.TypeRoomCreated, By: "memberAna01", At: 1,
				Data: []byte(`{"name":"Room","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)}
		}
		f.store(t, k, p)
	}
}

// add stores one event that "another client" posted.
func (f *fakeAPI) add(t *testing.T, k crypto.Key, p events.Payload) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.store(t, k, p)
}

// store seals an event and puts it at the end of the log. The caller holds mu.
func (f *fakeAPI) store(t *testing.T, k crypto.Key, p events.Payload) {
	seq := int64(len(f.envs) + 1)
	blob, err := events.Encrypt(k, testRoomID, p)
	if err != nil {
		t.Errorf("seal: %v", err) // not Fatal: a handler calls this as well
		return
	}
	f.envs = append(f.envs, events.Envelope{Seq: seq, ID: fmt.Sprintf("evt%019d", seq), Actor: events.ActorLinkOwner, TS: 1795770000000 + seq, Blob: blob})
}

// snapshot seals the state of the first n events.
func (f *fakeAPI) snapshot(t *testing.T, k crypto.Key, n int) string {
	t.Helper()
	st := events.NewState(events.Limits{})
	for _, e := range f.envs[:n] {
		p, err := events.Decrypt(k, testRoomID, e)
		if err != nil {
			t.Fatal(err)
		}
		st.Apply(e, p)
	}
	plain, err := st.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(k, testRoomID, crypto.PurposeSnapshot, plain)
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

func TestNewRefuses(t *testing.T) {
	for name, tc := range map[string]struct {
		kind, url string
		want      string // "" = accepted
	}{
		"web token":      {"web", "https://h.example", "tokens that begin with kan_web_ are not used any more; create a local token on the API tokens page"},
		"http remote":    {"local", "http://example.com", "the token's server address must use https"},
		"other scheme":   {"local", "ftp://example.com", "the token's server address must use https"},
		"path":           {"local", "https://h/x", "the token's server address is not valid"},
		"query":          {"local", "https://h?x=1", "the token's server address is not valid"},
		"empty query":    {"local", "https://h?", "the token's server address is not valid"},
		"fragment":       {"local", "https://h#f", "the token's server address is not valid"},
		"user info":      {"local", "https://u@h", "the token's server address is not valid"},
		"no host":        {"local", "https://", "the token's server address is not valid"},
		"https":          {"local", "https://h", ""},
		"https slash":    {"local", "https://h/", ""},
		"http 127.0.0.1": {"local", "http://127.0.0.1:8080", ""},
		"http localhost": {"local", "http://localhost:8080", ""},
		"http ::1":       {"local", "http://[::1]:8080", ""},
	} {
		tok := testToken(t, tc.url)
		tok.Kind = tc.kind
		r, err := New(tok, Options{})
		switch {
		case tc.want == "" && err != nil:
			t.Errorf("%s: refused: %v", name, err)
		case tc.want != "" && (err == nil || err.Error() != tc.want):
			t.Errorf("%s: err = %v, want %q", name, err, tc.want)
		case err != nil && strings.Contains(err.Error(), crypto.B64U(tok.Secret)):
			t.Errorf("%s: the error holds the secret", name)
		case tc.want == "" && r.Limits() != (events.Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20}):
			t.Errorf("%s: default limits = %+v", name, r.Limits())
		}
	}
}

func TestLoadFreshEachCall(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 3)
	r, _ := newTestRoom(t, srv, tok, nil)
	st, err := r.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Cards) != 2 || r.Limits() != (events.Limits{MaxCardsPerRoom: 50, MaxColumnsPerBoard: 7}) {
		t.Fatalf("cards %d, limits %+v", len(st.Cards), r.Limits())
	}
	f.seed(t, tok.Key, 2) // another client posts between two tool calls
	st, err = r.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Cards) != 4 {
		t.Fatalf("cards after the second load = %d, want 4", len(st.Cards))
	}
	// The second load asks from the last applied event on, to compare its id.
	if strings.Join(f.afters, ",") != "0,2" {
		t.Fatalf("after values = %v, want 0,2", f.afters)
	}
	// Every Load asks for the room info first (room activity).
	infos := 0
	for _, m := range f.methods {
		if m == "GET /api/v1/rooms/"+testRoomID {
			infos++
		}
	}
	if infos != 2 {
		t.Fatalf("room info requests = %d, want 2", infos)
	}
}

func TestLoadFromSnapshot(t *testing.T) {
	f := newFakeAPI("read")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 4)
	// A snapshot of the first 3 events, written as the browser would.
	blob := f.snapshot(t, tok.Key, 3)
	f.snapSeq, f.snapBlob = 3, &blob
	r, _ := newTestRoom(t, srv, tok, nil)
	got, err := r.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// From the snapshot's last event on, whose id the next load compares.
	if len(got.Cards) != 3 || strings.Join(f.afters, ",") != "2" {
		t.Fatalf("cards %d, afters %v", len(got.Cards), f.afters)
	}
}

// TestRestoredDuringFirstLoad: the server restarts with a restored backup while the bridge loads the
// board for the first time. The bridge repeats its events request by itself, so the load succeeds, but
// its snapshot is from before the restore: the board is loaded again and holds nothing of it.
func TestRestoredDuringFirstLoad(t *testing.T) {
	api := newFakeAPI("edit")
	restored := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !restored && strings.HasSuffix(r.URL.Path, "/events") {
			restored = true
			api.mu.Lock()
			api.envs, api.snapSeq, api.snapBlob = api.envs[:11:11], 0, nil
			api.mu.Unlock()
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		api.ServeHTTP(w, r)
	}))
	defer srv.Close()
	tok := testToken(t, srv.URL)
	api.seed(t, tok.Key, 21)
	blob := api.snapshot(t, tok.Key, 21)
	api.snapSeq, api.snapBlob = 21, &blob
	r, sl := newTestRoom(t, srv, tok, &bytes.Buffer{})
	st, err := r.Load(context.Background())
	if err != nil || len(st.Cards) != 10 || st.LastSeq != 11 {
		t.Fatalf("Load during the restore: %v, state %+v", err, st)
	}
	if len(sl.d) != 1 {
		t.Fatalf("the events request was repeated %d times, want 1", len(sl.d))
	}
	// 30 other cards; the ids from before the restore are not among them.
	api.seed(t, tok.Key, 60)
	api.mu.Lock()
	api.envs = append(api.envs[:11:11], api.envs[41:71]...)
	for i := range api.envs[11:] {
		api.envs[11+i].Seq = int64(12 + i)
	}
	api.mu.Unlock()
	if st, err = r.Load(context.Background()); err != nil || len(st.Cards) != 40 {
		t.Fatalf("Load after the restore: %v, %d cards, want 40", err, len(st.Cards))
	}
}

func TestAppendEncrypts(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	r, _ := newTestRoom(t, srv, tok, nil)
	p := testPayload("Secret title")
	seq, err := r.Append(context.Background(), p)
	if err != nil || seq != 1 {
		t.Fatalf("Append = %d, %v", seq, err)
	}
	env := f.envs[0]
	if len(env.ID) != 22 {
		t.Fatalf("event id %q has %d characters, want 22", env.ID, len(env.ID))
	}
	if b, err := crypto.DecodeB64U(env.ID); err != nil || len(b) != 16 {
		t.Fatalf("event id is not 16 base64url bytes")
	}
	if strings.Contains(env.Blob, "Secret") {
		t.Fatal("the blob holds plaintext")
	}
	got, err := events.Decrypt(tok.Key, testRoomID, env)
	if err != nil {
		t.Fatal(err)
	}
	want, _ := json.Marshal(p)
	gotJSON, _ := json.Marshal(got)
	if !bytes.Equal(want, gotJSON) {
		t.Fatalf("decrypted payload = %s, want %s", gotJSON, want)
	}
}

func TestIdentityRights(t *testing.T) {
	for rights, want := range map[string]string{"read": "read", "edit": "edit", "": "", "admin": ""} {
		f := newFakeAPI(rights)
		srv := httptest.NewServer(f)
		tok := testToken(t, srv.URL)
		r, _ := newTestRoom(t, srv, tok, nil)
		id, err := r.Identity(context.Background())
		if want == "" {
			if err == nil || err.Error() != "the server did not return the token's rights; update the server" {
				t.Errorf("rights %q: err = %v", rights, err)
			}
		} else if err != nil || id != (mcp.Identity{RoomID: testRoomID, TokenID: "tokenAAAAAA", Rights: want}) {
			t.Errorf("rights %q: %+v, %v", rights, id, err)
		}
		srv.Close()
	}
	// A revoked token: 401 → mcp.ErrTokenInvalid.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(401)
		_, _ = io.WriteString(w, `{"error":{"code":"unauthorized","message":"missing or invalid credential"}}`)
	}))
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	if _, err := r.Identity(context.Background()); !errors.Is(err, mcp.ErrTokenInvalid) {
		t.Fatalf("revoked: err = %v", err)
	}
	if _, err := r.Load(context.Background()); !errors.Is(err, mcp.ErrTokenInvalid) {
		t.Fatalf("revoked Load: err = %v", err)
	}
	if _, err := r.Info(context.Background()); !errors.Is(err, mcp.ErrTokenInvalid) {
		t.Fatalf("revoked Info: err = %v", err)
	}
}

func TestInfoMeta(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	m, err := r.Info(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if m.ID != testRoomID || m.CreatedAt != 1 || m.LastActivityAt != 2 || m.InactivityDays != 30 || m.SizeBytes != 3 || m.WebConnectorSince != 0 {
		t.Fatalf("meta = %+v", m)
	}
}

func TestAppendWritesSnapshot(t *testing.T) {
	for _, status := range []int{0, 403, 500} {
		f := newFakeAPI("edit")
		f.snapStatus = status
		srv := httptest.NewServer(f)
		tok := testToken(t, srv.URL)
		f.seed(t, tok.Key, mcp.SnapshotEvery-1)
		var buf bytes.Buffer
		r, _ := newTestRoom(t, srv, tok, &buf)
		if _, err := r.Load(context.Background()); err != nil {
			t.Fatal(err)
		}
		if _, err := r.Append(context.Background(), testPayload("Card at 500")); err != nil {
			t.Fatalf("status %d: Append failed: %v", status, err)
		}
		wantPuts := 1
		if status == 500 {
			wantPuts = 4 // retried like any 5xx
		}
		if len(f.puts) != wantPuts || f.puts[0] != int64(mcp.SnapshotEvery) {
			t.Fatalf("status %d: puts = %v", status, f.puts)
		}
		if status == 0 && (f.snapBlob == nil || f.snapSeq != int64(mcp.SnapshotEvery)) {
			t.Fatal("no snapshot stored")
		}
		if status != 0 && !strings.Contains(buf.String(), "snapshot not written") {
			t.Fatalf("status %d: no warn line: %s", status, buf.String())
		}
		srv.Close()
	}
	// A read token never writes a snapshot.
	f := newFakeAPI("read")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, mcp.SnapshotEvery+1)
	r, _ := newTestRoom(t, srv, tok, nil)
	if _, err := r.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.snapshotIfDue(context.Background())
	if len(f.puts) != 0 {
		t.Fatalf("a read token wrote a snapshot: %v", f.puts)
	}
}

// TestAppendAfterCompaction: a bridge that was idle while the server compacted the log, and whose
// newest snapshot is unreadable too, still stores a snapshot with every card. With no readable
// snapshot at all it answers with an error and stores nothing.
func TestAppendAfterCompaction(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 5)
	r, _ := newTestRoom(t, srv, tok, nil)
	if _, err := r.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.seed(t, tok.Key, 1395)
	junk := "AAAA"
	f.snapSeq, f.snapBlob = 1300, &junk
	f.older = map[int64]string{800: f.snapshot(t, tok.Key, 800)}
	f.first = 301
	st, err := r.Load(t.Context())
	if err != nil || len(st.Cards) != 1399 {
		t.Fatalf("load: %v", err)
	}
	if _, err := r.Append(t.Context(), testPayload("New")); err != nil {
		t.Fatal(err)
	}
	if len(f.puts) != 1 || f.puts[0] != 1401 {
		t.Fatalf("puts = %v, want [1401]", f.puts)
	}
	fresh, _ := newTestRoom(t, srv, tok, nil)
	if st, err := fresh.Load(t.Context()); err != nil || len(st.Cards) != 1400 {
		t.Fatalf("a fresh client does not see the full board: %v", err)
	}

	f.snapBlob, f.older, f.puts = &junk, nil, nil
	lost, _ := newTestRoom(t, srv, tok, nil)
	if _, err := lost.Load(t.Context()); err == nil || !strings.Contains(err.Error(), "history before #301 is not available") {
		t.Fatalf("err = %v", err)
	}
	if _, err := lost.Append(t.Context(), testPayload("x")); err != nil {
		t.Fatal(err)
	}
	if len(f.puts) != 0 {
		t.Fatalf("a snapshot was stored over the hole: %v", f.puts)
	}
}

// TestApplied: after an Append the Room knows whether the reducer applied the event or ignored it
// because of another client's change.
func TestApplied(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 2)
	r, _ := newTestRoom(t, srv, tok, nil)
	if _, known := r.Applied(1); known {
		t.Fatal("known before the first Load")
	}
	if _, err := r.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, want := range []bool{true, false} { // the second card has the same id
		seq, err := r.Append(t.Context(), testPayload("Card"))
		if err != nil {
			t.Fatal(err)
		}
		if applied, known := r.Applied(seq); applied != want || !known {
			t.Fatalf("Applied(%d) = %v, %v; want %v, true", seq, applied, known, want)
		}
		if _, known := r.Applied(seq + 1); known {
			t.Fatal("an event after the state is known")
		}
	}
}

// TestReadAfterWriteFails: a person deletes the card at the moment the agent comments on it, and the
// bridge cannot read the board after its POST. The tool must not say that the comment is there.
func TestReadAfterWriteFails(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int // of the reads after the POST (0: they work)
		reads  int // how many of them fail (0: all)
		want   error
	}{
		{"works", 0, 0, mcp.ErrNotApplied},
		{"works again", http.StatusTooManyRequests, 1, mcp.ErrNotApplied},
		{"unavailable", http.StatusServiceUnavailable, 0, mcp.ErrUnconfirmed},
		{"bad gateway", http.StatusBadGateway, 0, mcp.ErrUnconfirmed},
		{"rate limit", http.StatusTooManyRequests, 0, mcp.ErrUnconfirmed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeAPI("edit")
			var key crypto.Key
			posted, failed := false, 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost {
					posted = true
					deleted := events.Payload{V: 1, Type: events.TypeCardDeleted, By: "memberAna01", At: 1, Data: []byte(`{"cardId":"card0000002"}`)}
					f.add(t, key, deleted)
				} else if posted && tc.status != 0 && (tc.reads == 0 || failed < tc.reads) {
					failed++
					w.WriteHeader(tc.status)
					_, _ = io.WriteString(w, `{"error":{"code":"x","message":"not now"}}`)
					return
				}
				f.ServeHTTP(w, r)
			}))
			defer srv.Close()
			tok := testToken(t, srv.URL)
			key = tok.Key
			f.seed(t, key, 3)
			r, _ := newTestRoom(t, srv, tok, nil)
			id, err := r.Identity(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			text, err := mcp.NewTools(r, id, nil, nil).AddComment(t.Context(), mcp.AddCommentInput{CardID: "card0000002", Text: "Done"})
			if err != tc.want {
				t.Fatalf("%q, %v; want %v", text, err, tc.want)
			}
			if len(f.ids) != 1 {
				t.Fatalf("%d events posted", len(f.ids))
			}
		})
	}
}

func TestFormatVersion(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	for sent, want := range map[int]int{0: 1, 1: 1, 2: 2} {
		f.format = sent
		if v, err := r.FormatVersion(t.Context()); err != nil || v != want {
			t.Errorf("formatVersion %d: %d, %v; want %d", sent, v, err, want)
		}
	}
}

// TestSlowSnapshotUpload: a snapshot that cannot be uploaded in time holds one write tool for its own
// short time only, without a repeat, and the next writes do not pay for it again at once.
func TestSlowSnapshotUpload(t *testing.T) {
	old := snapshotTimeout
	snapshotTimeout = 200 * time.Millisecond
	t.Cleanup(func() { snapshotTimeout = old })
	release := make(chan struct{})
	var puts atomic.Int32
	f := newFakeAPI("edit")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			puts.Add(1)
			select {
			case <-release:
			case <-time.After(10 * time.Second):
			}
			w.WriteHeader(204)
			return
		}
		f.ServeHTTP(w, r)
	}))
	defer srv.Close()
	defer close(release)
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, mcp.SnapshotEvery-1)
	r, _ := newTestRoom(t, srv, tok, nil)
	if _, err := r.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	add := func(n int) {
		t.Helper()
		for i := range n {
			if _, err := r.Append(t.Context(), testPayload("x")); err != nil {
				t.Fatalf("append %d: %v", i, err)
			}
		}
	}
	start := time.Now()
	add(1)
	if took := time.Since(start); puts.Load() != 1 || took > 5*time.Second {
		t.Fatalf("%d uploads, %v; want one that ends early", puts.Load(), took)
	}
	add(49)
	if puts.Load() != 1 {
		t.Fatalf("%d uploads within 50 events of the slow one", puts.Load())
	}
	add(1)
	if puts.Load() != 2 {
		t.Fatalf("%d uploads, want a second try 50 events later", puts.Load())
	}
}

func TestSnapshotConflictMapped(t *testing.T) {
	f := newFakeAPI("edit")
	f.snapStatus = 409
	srv := httptest.NewServer(f)
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	if err := (snapshotSink{r}).PutSnapshot(context.Background(), 5, "blob"); !errors.Is(err, mcp.ErrSnapshotConflict) {
		t.Fatalf("err = %v, want ErrSnapshotConflict", err)
	}
}

// TestSnapshotTooLargeForProxy: a 413, here from a proxy without the server's JSON body, is not
// tried again with every event, only after 500 more of them (PROTOCOL.md §6.3).
func TestSnapshotTooLargeForProxy(t *testing.T) {
	f := newFakeAPI("edit")
	f.snapStatus, f.snapBody = 413, "<html><body>413 Request Entity Too Large</body></html>"
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, mcp.SnapshotEvery-1)
	var buf bytes.Buffer
	r, _ := newTestRoom(t, srv, tok, &buf)
	if _, err := r.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	add := func() {
		t.Helper()
		if _, err := r.Append(context.Background(), testPayload("One more card")); err != nil {
			t.Fatal(err)
		}
	}
	for range 4 {
		add()
	}
	if len(f.puts) != 1 {
		t.Fatalf("uploads for 4 events = %v, want one", f.puts)
	}
	if !strings.Contains(buf.String(), "snapshot too large") {
		t.Fatalf("no warn line: %s", buf.String())
	}
	f.seed(t, tok.Key, mcp.SnapshotEvery-4)
	add()
	if len(f.puts) != 2 || f.puts[1] != 2*int64(mcp.SnapshotEvery) {
		t.Fatalf("after 500 more events: puts = %v, want a second one at 1000", f.puts)
	}
}

func TestAppendBeforeLoadNoSnapshot(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	r, _ := newTestRoom(t, srv, testToken(t, srv.URL), nil)
	if _, err := r.Identity(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Append(context.Background(), testPayload("x")); err != nil {
		t.Fatal(err)
	}
	if len(f.puts) != 0 {
		t.Fatal("snapshot without a loader")
	}
}

func TestNeverDeletesRoom(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 2)
	r, _ := newTestRoom(t, srv, tok, nil)
	if _, err := r.Identity(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Append(context.Background(), testPayload("x")); err != nil {
		t.Fatal(err)
	}
	for _, m := range f.methods {
		if strings.HasPrefix(m, "DELETE") {
			t.Fatalf("the bridge sent %s", m)
		}
	}
}

// joined is the member.joined of an agent.
func joined(tokenID string) events.Payload {
	return events.Payload{V: 1, Type: events.TypeMemberJoined, By: "memberAna01", At: 1,
		Data: fmt.Appendf(nil, `{"memberId":"tok_%s","name":"Agent","kind":"agent"}`, tokenID)}
}

// infos counts the requests for the room info.
func (f *fakeAPI) infos() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, m := range f.methods {
		if m == "GET /api/v1/rooms/"+testRoomID {
			n++
		}
	}
	return n
}

// TestRevokedAgents: the room info of a load says which agents are revoked. Only a new one costs one
// more request, once.
func TestRevokedAgents(t *testing.T) {
	f := newFakeAPI("edit")
	srv := httptest.NewServer(f)
	defer srv.Close()
	tok := testToken(t, srv.URL)
	f.seed(t, tok.Key, 1)
	for _, id := range []string{"tokenAAAAAA", "tokenBBBBBB", "tokenCCCCCC"} {
		f.add(t, tok.Key, joined(id))
	}
	r, _ := newTestRoom(t, srv, tok, nil)
	step := func(name string, active []string, infos int, want ...string) {
		t.Helper()
		f.mu.Lock()
		f.active = active
		f.mu.Unlock()
		before := f.infos()
		if _, err := r.Load(t.Context()); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got := r.Revoked()
		if len(got) != len(want) || f.infos()-before != infos {
			t.Fatalf("%s: revoked %v after %d requests, want %v after %d", name, got, f.infos()-before, want, infos)
		}
		for _, id := range want {
			if !got["tok_"+id] {
				t.Fatalf("%s: revoked %v, want %v", name, got, want)
			}
		}
	}
	step("an older server", nil, 1)
	step("all are active", []string{"tokenAAAAAA", "tokenBBBBBB", "tokenCCCCCC"}, 1)
	step("one was revoked", []string{"tokenAAAAAA", "tokenCCCCCC"}, 2, "tokenBBBBBB")
	step("the same", []string{"tokenAAAAAA", "tokenCCCCCC"}, 1, "tokenBBBBBB")
	step("another one", []string{"tokenAAAAAA"}, 2, "tokenBBBBBB", "tokenCCCCCC")
	step("a restored backup", []string{"tokenAAAAAA", "tokenBBBBBB"}, 1, "tokenCCCCCC")
}

// TestAgentThatJoinsDuringLoad: a token that is made between the room info and the events is not taken
// for a revoked one.
func TestAgentThatJoinsDuringLoad(t *testing.T) {
	api := newFakeAPI("edit")
	tok := testToken(t, "")
	made := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !made && strings.HasSuffix(r.URL.Path, "/events") {
			made = true
			api.mu.Lock()
			api.active = append(api.active, "tokenBBBBBB")
			api.mu.Unlock()
			api.add(t, tok.Key, joined("tokenBBBBBB"))
		}
		api.ServeHTTP(w, r)
	}))
	defer srv.Close()
	tok.URL = srv.URL
	api.seed(t, tok.Key, 1)
	api.active = []string{"tokenAAAAAA"}
	r, _ := newTestRoom(t, srv, tok, nil)
	st, err := r.Load(t.Context())
	if err != nil || len(st.Members) != 1 || len(r.Revoked()) != 0 {
		t.Fatalf("%v, members %v, revoked %v", err, st.Members, r.Revoked())
	}
}
