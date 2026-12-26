package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// newTestServerWithLog builds a server whose log goes to buf (for the no-secrets test).
func newTestServerWithLog(t *testing.T, buf *bytes.Buffer) *Server {
	t.Helper()
	return newTestServerWithWriter(t, buf)
}

// newTestServerWithWriter is newTestServerWithLog with any log writer. A live stream logs its
// request line only when it ends, so the no-secrets test needs a writer that is safe to read while
// a handler still runs (syncBuffer below).
func newTestServerWithWriter(t *testing.T, w io.Writer) *Server {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	log := slog.New(slog.NewJSONHandler(w, nil))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return New(cfg, log, testWebFS(), st)
}

// syncBuffer is a log writer a handler goroutine can write while the test reads it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// waitLogContains waits up to d until the log holds substr, because a handler logs its request line
// when it ends and the stream ends on the test's cancel.
func waitLogContains(b *syncBuffer, substr string, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for {
		if strings.Contains(b.String(), substr) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// newTestRoom creates a room over HTTP and returns its id and the three secrets per role.
func newTestRoom(t *testing.T, s *Server) (string, map[store.Role][]byte) {
	t.Helper()
	secrets := map[store.Role][]byte{}
	hashes := map[string]string{}
	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		secret, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		secrets[role] = secret
		hashes[string(role)] = crypto.HashSecret(secret)
	}
	body, _ := json.Marshal(map[string]any{"secretHashes": hashes})
	rec := doReq(t, s, "POST", "/api/v1/rooms", body, "")
	if rec.Code != http.StatusCreated {
		t.Fatalf("create room: status %d body %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		RoomID string `json:"roomId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !crypto.ValidRoomID(resp.RoomID) {
		t.Fatalf("roomId %q is not a valid id", resp.RoomID)
	}
	return resp.RoomID, secrets
}

// doReq performs one request; auth is the base64url secret for the Bearer header ("" = none).
func doReq(t *testing.T, s *Server, method, path string, body []byte, auth string) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

// bearer returns the base64url form of a secret for the Authorization header.
func bearer(secret []byte) string {
	return crypto.B64U(secret)
}

// sealTestBlob builds a format-valid blob (the server never decrypts it).
func sealTestBlob(t *testing.T, roomID string) string {
	t.Helper()
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(k, roomID, crypto.PurposeEvent, []byte(`{"v":1}`))
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

// errorBody decodes the uniform error body.
func errorBody(t *testing.T, rec *httptest.ResponseRecorder) (int, string, string) {
	t.Helper()
	var e struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil {
		t.Fatalf("error body is not JSON: %q", rec.Body.String())
	}
	return rec.Code, e.Error.Code, e.Error.Message
}

func TestCreateRoom(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})

	hashes := func() map[string]string {
		out := map[string]string{}
		for _, role := range []string{"view", "edit", "owner"} {
			secret, _ := crypto.NewSecret()
			out[role] = crypto.HashSecret(secret)
		}
		return out
	}
	body, _ := json.Marshal(map[string]any{"secretHashes": hashes()})
	rec := doReq(t, s, "POST", "/api/v1/rooms", body, "")
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		RoomID string `json:"roomId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !crypto.ValidRoomID(resp.RoomID) {
		t.Fatalf("response = %s", rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	checkHeaders(t, rec.Result())

	bad := []struct {
		name string
		body string
		want int
	}{
		{"missing field", `{"secretHashes":{"view":"` + strings.Repeat("a", 64) + `","edit":"` + strings.Repeat("b", 64) + `"}}`, 400},
		{"uppercase hex", `{"secretHashes":{"view":"` + strings.Repeat("A", 64) + `","edit":"` + strings.Repeat("b", 64) + `","owner":"` + strings.Repeat("c", 64) + `"}}`, 400},
		{"63 chars", `{"secretHashes":{"view":"` + strings.Repeat("a", 63) + `","edit":"` + strings.Repeat("b", 64) + `","owner":"` + strings.Repeat("c", 64) + `"}}`, 400},
		{"equal hashes", `{"secretHashes":{"view":"` + strings.Repeat("a", 64) + `","edit":"` + strings.Repeat("a", 64) + `","owner":"` + strings.Repeat("c", 64) + `"}}`, 400},
		{"unknown field", `{"secretHashes":` + func() string { b, _ := json.Marshal(hashes()); return string(b) }() + `,"x":1}`, 400},
		{"trailing data", `{"secretHashes":` + func() string { b, _ := json.Marshal(hashes()); return string(b) }() + `} {}`, 400},
		{"malformed", `{`, 400},
	}
	for _, c := range bad {
		rec := doReq(t, s, "POST", "/api/v1/rooms", []byte(c.body), "")
		if rec.Code != c.want {
			t.Errorf("%s: status = %d, want %d; body %s", c.name, rec.Code, c.want, rec.Body.String())
		}
	}
	// Wrong Content-Type.
	req := httptest.NewRequest("POST", "/api/v1/rooms", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "text/html")
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Errorf("wrong content-type: %d", rec.Code)
	}
	// Body over 128 KiB → 413.
	big := []byte(`{"secretHashes":{"view":"` + strings.Repeat("a", 64) + `","edit":"` + strings.Repeat("b", 64) + `","owner":"` + strings.Repeat("c", 64) + `"},"pad":"` + strings.Repeat("x", 130*1024) + `"}`)
	rec = doReq(t, s, "POST", "/api/v1/rooms", big, "")
	if rec.Code != 413 {
		t.Errorf("big body: status = %d, want 413; body %s", rec.Code, rec.Body.String())
	}
}

func TestCreateRoomLinkVersion(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})

	// post creates a room and returns status, room id and the owner secret used.
	post := func(linkVersion any) (int, string, []byte) {
		secrets := map[string][]byte{}
		hashes := map[string]string{}
		for _, role := range []string{"view", "edit", "owner"} {
			secret, _ := crypto.NewSecret()
			secrets[role] = secret
			hashes[role] = crypto.HashSecret(secret)
		}
		body := map[string]any{"secretHashes": hashes}
		if linkVersion != nil {
			body["linkVersion"] = linkVersion
		}
		b, _ := json.Marshal(body)
		rec := doReq(t, s, "POST", "/api/v1/rooms", b, "")
		var resp struct {
			RoomID string `json:"roomId"`
		}
		if rec.Code == http.StatusCreated {
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("response not JSON: %s", rec.Body.String())
			}
		}
		return rec.Code, resp.RoomID, secrets["owner"]
	}
	linkVersionsOf := func(roomID string, owner []byte) map[string]any {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(owner))
		if rec.Code != 200 {
			t.Fatalf("room info: status %d body %s", rec.Code, rec.Body.String())
		}
		var m map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		lvs, ok := m["linkVersions"].(map[string]any)
		if !ok {
			t.Fatalf("linkVersions missing in %v", m)
		}
		return lvs
	}

	// linkVersion omitted and 0 → 201, owner sees {view:0 edit:0}.
	for _, lv := range []any{nil, 0} {
		code, roomID, owner := post(lv)
		if code != http.StatusCreated {
			t.Fatalf("linkVersion %v: status %d", lv, code)
		}
		lvs := linkVersionsOf(roomID, owner)
		if lvs["view"].(float64) != 0 || lvs["edit"].(float64) != 0 {
			t.Errorf("linkVersion %v: linkVersions = %v, want {0 0}", lv, lvs)
		}
	}
	// linkVersion 1 → 201, owner sees {view:1 edit:1}.
	code, roomID, owner := post(1)
	if code != http.StatusCreated {
		t.Fatalf("linkVersion 1: status %d", code)
	}
	lvs := linkVersionsOf(roomID, owner)
	if lvs["view"].(float64) != 1 || lvs["edit"].(float64) != 1 {
		t.Errorf("linkVersion 1: linkVersions = %v, want {1 1}", lvs)
	}
	// Invalid values → 400 bad_request.
	for _, lv := range []any{2, -1, 1.5, "1", true} {
		b, _ := json.Marshal(map[string]any{
			"secretHashes": map[string]string{"view": strings.Repeat("a", 64), "edit": strings.Repeat("b", 64), "owner": strings.Repeat("c", 64)},
			"linkVersion":  lv,
		})
		rec := doReq(t, s, "POST", "/api/v1/rooms", b, "")
		if code, c, _ := errorBody(t, rec); code != 400 || c != "bad_request" {
			t.Errorf("linkVersion %v: %d %s, want 400 bad_request", lv, code, c)
		}
	}
}

func TestAuth(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)

	// No header → 401.
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, "")
	if code, c, _ := errorBody(t, rec); code != 401 || c != "unauthorized" {
		t.Errorf("no header: %d %s", code, c)
	}
	// Basic scheme → 401.
	req := httptest.NewRequest("GET", "/api/v1/rooms/"+roomID, nil)
	req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != 401 {
		t.Errorf("Basic: %d", rec.Code)
	}
	// Bearer with non-base64url → 401.
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, "!!!")
	if rec.Code != 401 {
		t.Errorf("non-b64u: %d", rec.Code)
	}
	// 31-byte secret → 401.
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, crypto.B64U(make([]byte, 31)))
	if rec.Code != 401 {
		t.Errorf("31-byte secret: %d", rec.Code)
	}
	// Wrong secret → 401.
	wrong, _ := crypto.NewSecret()
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(wrong))
	if rec.Code != 401 {
		t.Errorf("wrong secret: %d", rec.Code)
	}
	// Unknown room → 404; malformed id → 404.
	// (A literal "../x" is path-cleaned by ServeMux into a redirect before the handler; the
	// store test covers traversal at the store level. Here: unknown valid id, 21 chars, short.)
	for _, id := range []string{"AQIDBAUGBwgJCgsMDQ4PEA", "AAAAAAAAAAAAAAAAAAAAA", "short"} {
		rec = doReq(t, s, "GET", "/api/v1/rooms/"+id, nil, bearer(secrets[store.RoleOwner]))
		if code, c, _ := errorBody(t, rec); code != 404 || c != "room_not_found" {
			t.Errorf("id %q: %d %s, want 404 room_not_found", id, code, c)
		}
	}
	// Each role → 200 with its own role in the body.
	for role, secret := range secrets {
		rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secret))
		if rec.Code != 200 {
			t.Fatalf("role %s: status %d body %s", role, rec.Code, rec.Body.String())
		}
		var info map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
			t.Fatal(err)
		}
		if info["role"] != string(role) {
			t.Errorf("role %s: body role = %v", role, info["role"])
		}
	}
}

func TestRoles(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	blob := sealTestBlob(t, roomID)

	cases := []struct {
		method, path      string
		body              func() string // fresh per call
		view, edit, owner int
	}{
		{"GET", "/api/v1/rooms/" + roomID, nil, 200, 200, 200},
		{"POST", "/api/v1/rooms/" + roomID + "/events", func() string {
			id, _ := crypto.NewID(16)
			b, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
			return string(b)
		}, 403, 201, 201},
		{"GET", "/api/v1/rooms/" + roomID + "/events", nil, 200, 200, 200},
		{"GET", "/api/v1/rooms/" + roomID + "/snapshot", nil, 200, 200, 200},
		{"PUT", "/api/v1/rooms/" + roomID + "/snapshot", func() string {
			return `{"upToSeq":1,"blob":"` + blob + `"}`
		}, 403, 204, 204},
		{"PATCH", "/api/v1/rooms/" + roomID, func() string { return `{"inactivityDays":90}` }, 403, 403, 200},
	}
	for _, c := range cases {
		for role, want := range map[store.Role]int{store.RoleView: c.view, store.RoleEdit: c.edit, store.RoleOwner: c.owner} {
			var body []byte
			if c.body != nil {
				body = []byte(c.body())
			}
			rec := doReq(t, s, c.method, c.path, body, bearer(secrets[role]))
			if rec.Code != want {
				t.Errorf("%s %s as %s: status %d, want %d; body %s", c.method, c.path, role, rec.Code, want, rec.Body.String())
			}
		}
	}
}

func TestRoomInfo(t *testing.T) {
	var buf bytes.Buffer
	s := newTestServerWithLog(t, &buf)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100) // a used room

	fake := time.UnixMilli(1_800_000_000_000)
	s.now = func() time.Time { return fake }

	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleOwner]))
	if rec.Code != 200 {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
	var info map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	// The owner sees linkVersions; other roles do not (PROTOCOL.md §6.1, P2-03). webConnectorSince
	// is there for everyone (P3-01); rights only for API tokens, so never here.
	wantKeys := []string{"roomId", "role", "createdAt", "lastActivityAt", "expiresAt", "inactivityDays", "webConnectorActive", "webConnectorSince", "limits", "sizeBytes", "formatVersion", "linkVersions"}
	gotKeys := make([]string, 0, len(info))
	for k := range info {
		gotKeys = append(gotKeys, k)
	}
	if fmt.Sprint(sorted(gotKeys)) != fmt.Sprint(sorted(wantKeys)) {
		t.Errorf("keys = %v, want %v", gotKeys, wantKeys)
	}
	lvs, ok := info["linkVersions"].(map[string]any)
	if !ok || lvs["view"].(float64) != 0 || lvs["edit"].(float64) != 0 {
		t.Errorf("linkVersions = %v, want {view:0 edit:0} (Phase 1 room)", info["linkVersions"])
	}
	for _, role := range []store.Role{store.RoleView, store.RoleEdit} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[role]))
		var m map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		if _, has := m["linkVersions"]; has {
			t.Errorf("role %s: linkVersions present, want absent", role)
		}
	}
	limits := info["limits"].(map[string]any)
	if limits["maxCardsPerRoom"].(float64) != 1000 || limits["maxColumnsPerBoard"].(float64) != 20 ||
		limits["maxRoomSize"].(float64) != 50*1024*1024 {
		t.Errorf("limits = %v", limits)
	}
	// expiresAt = lastActivityAt + inactivityDays * 86400000
	last := int64(info["lastActivityAt"].(float64))
	expires := int64(info["expiresAt"].(float64))
	if expires != last+30*86_400_000 {
		t.Errorf("expiresAt = %d, want %d", expires, last+30*86_400_000)
	}
	if info["webConnectorActive"] != false {
		t.Errorf("webConnectorActive = %v", info["webConnectorActive"])
	}
	if v, has := info["webConnectorSince"]; !has || v != nil {
		t.Errorf("webConnectorSince = %v (present %v), want null", v, has)
	}
}

func sorted(in []string) []string {
	out := append([]string{}, in...)
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j] < out[j-1]; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

func TestPostEvent(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	blob := sealTestBlob(t, roomID)
	edit := bearer(secrets[store.RoleEdit])
	owner := bearer(secrets[store.RoleOwner])

	// View role → 403.
	eventID, _ := crypto.NewID(16)
	body, _ := json.Marshal(map[string]any{"id": eventID, "blob": blob})
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, bearer(secrets[store.RoleView]))
	if code, c, _ := errorBody(t, rec); code != 403 || c != "forbidden" {
		t.Errorf("view post: %d %s", code, c)
	}
	// Edit → 201.
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit)
	if rec.Code != 201 {
		t.Fatalf("edit post: %d body %s", rec.Code, rec.Body.String())
	}
	var resp postEventResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp.Seq != 1 {
		t.Fatalf("response = %s", rec.Body.String())
	}
	// Same body again → 200 with the same seq.
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit)
	if rec.Code != 200 {
		t.Fatalf("idempotent post: %d", rec.Code)
	}
	var resp2 postEventResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp2); err != nil || resp2.Seq != resp.Seq || resp2.TS != resp.TS {
		t.Errorf("idempotent response = %s, want seq %d", rec.Body.String(), resp.Seq)
	}
	// Owner posts → actor stored as link:owner.
	id2, _ := crypto.NewID(16)
	body2, _ := json.Marshal(map[string]any{"id": id2, "blob": blob})
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body2, owner)
	if rec.Code != 201 {
		t.Fatalf("owner post: %d", rec.Code)
	}
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events", nil, bearer(secrets[store.RoleView]))
	var list listEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Events) != 2 || list.Events[0].Actor != "link:edit" || list.Events[1].Actor != "link:owner" {
		t.Errorf("actors = %v", list.Events)
	}

	// Bad id → 400.
	bad, _ := json.Marshal(map[string]any{"id": "short", "blob": blob})
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", bad, edit)
	if rec.Code != 400 {
		t.Errorf("bad id: %d", rec.Code)
	}
	// 65 537-char blob → 413.
	big, _ := json.Marshal(map[string]any{"id": id2, "blob": strings.Repeat("A", 65537)})
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", big, edit)
	if code, c, _ := errorBody(t, rec); code != 413 || c != "payload_too_large" {
		t.Errorf("big blob: %d %s", code, c)
	}
	// Version byte 0x02 → 400.
	raw, _ := crypto.DecodeB64U(blob)
	raw[0] = 0x02
	v2 := crypto.B64U(raw)
	bad2, _ := json.Marshal(map[string]any{"id": id2, "blob": v2})
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", bad2, edit)
	if rec.Code != 400 {
		t.Errorf("version 2 blob: %d body %s", rec.Code, rec.Body.String())
	}
	// Short blob → 400.
	short, _ := json.Marshal(map[string]any{"id": id2, "blob": crypto.B64U([]byte{0x01, 0x02})})
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", short, edit)
	if rec.Code != 400 {
		t.Errorf("short blob: %d", rec.Code)
	}
}

func TestListEvents(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])

	// Empty room → {"events":[],"lastSeq":0}.
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events", nil, view)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"events":[]`) {
		t.Fatalf("empty list: %d %s", rec.Code, rec.Body.String())
	}
	blob := sealTestBlob(t, roomID)
	for i := 0; i < 5; i++ {
		id, _ := crypto.NewID(16)
		body, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
		if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit); rec.Code != 201 {
			t.Fatalf("post %d: %d", i, rec.Code)
		}
	}
	// Paging.
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events?after=2&limit=2", nil, view)
	var list listEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Events) != 2 || list.Events[0].Seq != 3 || list.LastSeq != 5 {
		t.Errorf("paging: %+v lastSeq %d", list.Events, list.LastSeq)
	}
	// Invalid params.
	for _, q := range []string{"after=-1", "after=abc", "limit=0", "limit=1001"} {
		rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events?"+q, nil, view)
		if rec.Code != 400 {
			t.Errorf("%s: status %d, want 400", q, rec.Code)
		}
	}
}

func TestSnapshotEndpoints(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])
	blob := sealTestBlob(t, roomID)

	// None → 200 {"upToSeq":0,"blob":null}.
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/snapshot", nil, view)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"blob":null`) {
		t.Fatalf("no snapshot: %d %s", rec.Code, rec.Body.String())
	}
	// View put → 403.
	putBody, _ := json.Marshal(map[string]any{"upToSeq": 1, "blob": blob})
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", putBody, view)
	if rec.Code != 403 {
		t.Errorf("view put: %d", rec.Code)
	}
	// Edit put → 204 (needs an event first so upToSeq 1 is not ahead of the log).
	id, _ := crypto.NewID(16)
	evBody, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
	doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", evBody, edit)
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", putBody, edit)
	if rec.Code != 204 {
		t.Errorf("put: %d body %s", rec.Code, rec.Body.String())
	}
	// Get returns it.
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/snapshot", nil, view)
	var snap snapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil || snap.UpToSeq != 1 || snap.Blob == nil || *snap.Blob != blob {
		t.Errorf("get snapshot: %s", rec.Body.String())
	}
	// A second PUT at the same upToSeq answers 204 and keeps the stored snapshot (PROTOCOL.md
	// §6.3): the first writer's blob stays.
	other := sealTestBlob(t, roomID)
	same, _ := json.Marshal(map[string]any{"upToSeq": 1, "blob": other})
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", same, edit)
	if rec.Code != 204 {
		t.Errorf("equal upToSeq put: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/snapshot", nil, view)
	var kept snapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &kept); err != nil || kept.Blob == nil || *kept.Blob != blob {
		t.Errorf("after an equal upToSeq put: %s, want the first blob", rec.Body.String())
	}
	// Ahead of the log → 409.
	ahead, _ := json.Marshal(map[string]any{"upToSeq": 99, "blob": blob})
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", ahead, edit)
	if code, c, _ := errorBody(t, rec); code != 409 || c != "conflict" {
		t.Errorf("ahead: %d %s", code, c)
	}
	// Body over 8 MiB → 413.
	huge := []byte(`{"upToSeq":1,"blob":"` + strings.Repeat("A", 9*1024*1024) + `"}`)
	rec = doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", huge, edit)
	if code, c, _ := errorBody(t, rec); code != 413 || c != "payload_too_large" {
		t.Errorf("huge put: %d %s", code, c)
	}
}

// TestRoomInfoFormatVersion checks that every role sees the server's format version in the room
// info (PROTOCOL.md §4.6, §6.1).
func TestRoomInfoFormatVersion(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)

	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[role]))
		if rec.Code != 200 {
			t.Fatalf("role %s: status %d", role, rec.Code)
		}
		var info struct {
			FormatVersion int `json:"formatVersion"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
			t.Fatal(err)
		}
		if info.FormatVersion != events.FormatVersion {
			t.Errorf("role %s: formatVersion = %d, want %d", role, info.FormatVersion, events.FormatVersion)
		}
	}
}

// TestGetSnapshotBefore checks the optional `before` query of GET snapshot and its 400 cases
// (PROTOCOL.md §6.1).
func TestGetSnapshotBefore(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])
	blob := sealTestBlob(t, roomID)
	base := "/api/v1/rooms/" + roomID + "/snapshot"

	// No snapshot yet: the response still carries formatVersion 0.
	rec := doReq(t, s, "GET", base, nil, view)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"formatVersion":0`) {
		t.Fatalf("no snapshot: %d %s", rec.Code, rec.Body.String())
	}
	for i := 0; i < 4; i++ {
		body, _ := json.Marshal(map[string]any{"id": newEventID(t), "blob": blob})
		if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit); rec.Code != 201 {
			t.Fatalf("post %d: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	blob2 := sealTestBlob(t, roomID)
	for _, c := range []struct {
		upToSeq int64
		blob    string
	}{{2, blob}, {4, blob2}} {
		body, _ := json.Marshal(map[string]any{"upToSeq": c.upToSeq, "blob": c.blob})
		if rec := doReq(t, s, "PUT", base, body, edit); rec.Code != 204 {
			t.Fatalf("put %d: %d %s", c.upToSeq, rec.Code, rec.Body.String())
		}
	}

	// Newest, then the one before it, then nothing.
	for _, c := range []struct {
		query   string
		upToSeq int64
		blob    string
	}{{"", 4, blob2}, {"?before=4", 2, blob}, {"?before=2", 0, ""}} {
		rec := doReq(t, s, "GET", base+c.query, nil, view)
		if rec.Code != 200 {
			t.Fatalf("GET %s: %d %s", c.query, rec.Code, rec.Body.String())
		}
		var snap snapshotResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
			t.Fatal(err)
		}
		if snap.UpToSeq != c.upToSeq {
			t.Errorf("GET %s: upToSeq = %d, want %d", c.query, snap.UpToSeq, c.upToSeq)
		}
		if c.blob == "" {
			if snap.Blob != nil || snap.FormatVersion != 0 {
				t.Errorf("GET %s: %s, want blob null and formatVersion 0", c.query, rec.Body.String())
			}
			continue
		}
		if snap.Blob == nil || *snap.Blob != c.blob || snap.FormatVersion != events.FormatVersion {
			t.Errorf("GET %s: %s, want that blob and formatVersion %d", c.query, rec.Body.String(), events.FormatVersion)
		}
	}

	// A before that is not a positive integer is refused.
	for _, q := range []string{"?before=0", "?before=-1", "?before=x", "?before=1.5", "?before="} {
		rec := doReq(t, s, "GET", base+q, nil, view)
		if q == "?before=" {
			// An empty value is the same as absent: the newest snapshot.
			if rec.Code != 200 {
				t.Errorf("GET %s: status %d, want 200", q, rec.Code)
			}
			continue
		}
		if code, c, _ := errorBody(t, rec); code != 400 || c != "bad_request" {
			t.Errorf("GET %s: %d %s, want 400 bad_request", q, code, c)
		}
	}
}

// TestPutSnapshotFormatVersion checks the optional formatVersion of the snapshot body: missing
// means 1, and an older or newer version than the server's is refused (PROTOCOL.md §4.6, §6.1).
func TestPutSnapshotFormatVersion(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])
	blob := sealTestBlob(t, roomID)
	base := "/api/v1/rooms/" + roomID + "/snapshot"
	for i := 0; i < 3; i++ {
		body, _ := json.Marshal(map[string]any{"id": newEventID(t), "blob": blob})
		if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit); rec.Code != 201 {
			t.Fatalf("post %d: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	storedFormat := func() (int64, int) {
		t.Helper()
		rec := doReq(t, s, "GET", base, nil, view)
		var snap snapshotResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
			t.Fatal(err)
		}
		return snap.UpToSeq, snap.FormatVersion
	}

	// Missing → stored as format 1.
	body, _ := json.Marshal(map[string]any{"upToSeq": 1, "blob": blob})
	if rec := doReq(t, s, "PUT", base, body, edit); rec.Code != 204 {
		t.Fatalf("put without formatVersion: %d %s", rec.Code, rec.Body.String())
	}
	if upToSeq, fv := storedFormat(); upToSeq != 1 || fv != 1 {
		t.Errorf("stored snapshot = %d format %d, want 1 and 1", upToSeq, fv)
	}

	// Below 1 → 400.
	for _, fv := range []int{0, -1} {
		body, _ := json.Marshal(map[string]any{"upToSeq": 2, "blob": blob, "formatVersion": fv})
		if code, c, _ := errorBody(t, doReq(t, s, "PUT", base, body, edit)); code != 400 || c != "bad_request" {
			t.Errorf("formatVersion %d: %d %s, want 400 bad_request", fv, code, c)
		}
	}
	// Newer than this server → 400.
	body, _ = json.Marshal(map[string]any{"upToSeq": 2, "blob": blob, "formatVersion": events.FormatVersion + 1})
	if code, c, _ := errorBody(t, doReq(t, s, "PUT", base, body, edit)); code != 400 || c != "bad_request" {
		t.Errorf("newer formatVersion: %d %s, want 400 bad_request", code, c)
	}
	// A server on format 2 refuses a format-1 snapshot with 409 outdated_client.
	s.formatVersion = 2
	body, _ = json.Marshal(map[string]any{"upToSeq": 2, "blob": blob, "formatVersion": 1})
	code, c, msg := errorBody(t, doReq(t, s, "PUT", base, body, edit))
	if code != 409 || c != "outdated_client" || msg != "This page is out of date. Reload to continue." {
		t.Errorf("outdated client: %d %s %q, want 409 outdated_client with the reload message", code, c, msg)
	}
	// Nothing was written by the refused requests.
	if upToSeq, fv := storedFormat(); upToSeq != 1 || fv != 1 {
		t.Errorf("stored snapshot after refused writes = %d format %d, want 1 and 1", upToSeq, fv)
	}
	// On that server a format-2 snapshot is accepted.
	body, _ = json.Marshal(map[string]any{"upToSeq": 2, "blob": blob, "formatVersion": 2})
	if rec := doReq(t, s, "PUT", base, body, edit); rec.Code != 204 {
		t.Fatalf("format-2 snapshot on a format-2 server: %d %s", rec.Code, rec.Body.String())
	}
	if upToSeq, fv := storedFormat(); upToSeq != 2 || fv != 2 {
		t.Errorf("stored snapshot = %d format %d, want 2 and 2", upToSeq, fv)
	}
	// An unknown field is still refused.
	body = []byte(`{"upToSeq":3,"blob":"` + blob + `","epoch":1}`)
	if code, c, _ := errorBody(t, doReq(t, s, "PUT", base, body, edit)); code != 400 || c != "bad_request" {
		t.Errorf("unknown field: %d %s, want 400 bad_request", code, c)
	}
}

func TestAPINotFoundIsJSON(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	for _, c := range []struct{ method, path string }{
		{"GET", "/api/v1/x"},
		{"POST", "/api/v1/rooms/" + roomID},
		{"DELETE", "/api/v1/rooms/" + roomID},
	} {
		rec := doReq(t, s, c.method, c.path, nil, bearer(secrets[store.RoleOwner]))
		ct := rec.Header().Get("Content-Type")
		if rec.Code != 404 || !strings.Contains(ct, "application/json") {
			t.Errorf("%s %s: status %d ct %q body %s", c.method, c.path, rec.Code, ct, rec.Body.String())
		}
		if code, c2, _ := errorBody(t, rec); code != 404 || c2 != "not_found" {
			t.Errorf("%s %s: %d %s", c.method, c.path, code, c2)
		}
	}
}

func TestTouchOnRequest(t *testing.T) {
	var buf bytes.Buffer
	s := newTestServerWithLog(t, &buf)
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])

	base := time.UnixMilli(1_800_000_000_000)
	// GET info is activity itself, so the value is read from the store.
	lastActivity := func() int64 {
		m, err := s.st.Room(t.Context(), roomID)
		if err != nil {
			t.Fatal(err)
		}
		return m.LastActivityAt
	}

	s.now = func() time.Time { return base }
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, view) // touches at base
	if got := lastActivity(); got != base.UnixMilli() {
		t.Errorf("after GET info at base: lastActivityAt = %d, want %d", got, base.UnixMilli())
	}

	// GET events and GET snapshot do not move it.
	s.now = func() time.Time { return base.Add(10 * time.Minute) }
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events", nil, view)
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/snapshot", nil, view)
	if got := lastActivity(); got != base.UnixMilli() {
		t.Errorf("after GET events/snapshot: lastActivityAt = %d, want unchanged %d", got, base.UnixMilli())
	}

	// POST events moves it.
	s.now = func() time.Time { return base.Add(20 * time.Minute) }
	id, _ := crypto.NewID(16)
	blob := sealTestBlob(t, roomID)
	body, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
	doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit)
	if got := lastActivity(); got != base.Add(20*time.Minute).UnixMilli() {
		t.Errorf("after POST events: lastActivityAt = %d, want %d", got, base.Add(20*time.Minute).UnixMilli())
	}

	// PUT snapshot moves it.
	s.now = func() time.Time { return base.Add(30 * time.Minute) }
	snapBody, _ := json.Marshal(map[string]any{"upToSeq": 1, "blob": blob})
	doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", snapBody, edit)
	if got := lastActivity(); got != base.Add(30*time.Minute).UnixMilli() {
		t.Errorf("after PUT snapshot: lastActivityAt = %d, want %d", got, base.Add(30*time.Minute).UnixMilli())
	}
}

// TestRoomInfoCountsItsOwnVisit: the visit that resets the timer already sees the new expiry.
func TestRoomInfoCountsItsOwnVisit(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	fillRoom(t, s, roomID, secrets, 3, 100)
	clock.add(29 * 24 * time.Hour)
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleView]))
	var info roomInfoResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	now := clock.now()
	if info.LastActivityAt != now.UnixMilli() || info.ExpiresAt != now.Add(30*24*time.Hour).UnixMilli() {
		t.Errorf("lastActivityAt %d, expiresAt %d; want now (%d) and 30 days later", info.LastActivityAt, info.ExpiresAt, now.UnixMilli())
	}
}

// TestNoSecretsInLogs drives every request that touches a secret, a hash or a blob — room info,
// the event endpoints, the snapshot endpoints, the stream, presence and a link reset — and checks
// that none of them reaches a log line: no secret (b64u), no secret hash, no blob and no query
// string.
func TestNoSecretsInLogs(t *testing.T) {
	logs := &syncBuffer{}
	s := newTestServerWithWriter(t, logs)
	roomID, secrets := newTestRoom(t, s)
	base := "/api/v1/rooms/" + roomID

	blob := sealTestBlob(t, roomID)
	id, _ := crypto.NewID(16)
	eventBody, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
	owner := bearer(secrets[store.RoleOwner])
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])

	doReq(t, s, "GET", base+"?after=3", nil, owner)
	doReq(t, s, "POST", base+"/events", eventBody, edit)
	doReq(t, s, "GET", base+"/events?after=0&limit=10", nil, view)
	doReq(t, s, "GET", base+"/snapshot", nil, view)
	doReq(t, s, "PUT", base+"/snapshot", eventBody, edit)

	// Presence: the blob is relayed and never stored, so it must not be logged either.
	presence := presenceBlob(29)
	presenceBody, _ := json.Marshal(map[string]string{"blob": presence})
	if rec := doReq(t, s, "POST", base+"/presence", presenceBody, view); rec.Code != http.StatusNoContent {
		t.Fatalf("presence: %d %s", rec.Code, rec.Body.String())
	}

	// A link reset carries a secret hash in its body. It runs last: it ends the edit link's
	// secret, and no later request of this test may use it. The room has link version 0, so the
	// stored version + 1 is 1.
	resetHash := hashOf(t)
	resetBody, _ := json.Marshal(map[string]any{"secretHash": resetHash, "version": 1})
	if rec := doReq(t, s, "POST", base+"/links/edit", resetBody, owner); rec.Code != http.StatusNoContent {
		t.Fatalf("link reset: %d %s", rec.Code, rec.Body.String())
	}

	// The stream runs over a live server: its request line is logged when the handler ends, which
	// is why the test ends it here and waits for that line before reading the log.
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	ctx, cancel := context.WithCancel(context.Background())
	resp, _ := openStreamCtx(t, ts, roomID, secrets[store.RoleView], "7", ctx)
	cancel()
	_ = resp.Body.Close()
	if !waitLogContains(logs, base+"/stream", 5*time.Second) {
		t.Fatal("the stream request line is not in the log: the stream is unchecked here")
	}

	out := logs.String()
	// Every handler ran, so the checks below are about a log that really covers them.
	for _, path := range []string{base + "/presence", base + "/links/edit"} {
		if !strings.Contains(out, path) {
			t.Errorf("the request line of %s is not in the log: that handler is unchecked here", path)
		}
	}
	for role, secret := range secrets {
		if strings.Contains(out, crypto.B64U(secret)) {
			t.Errorf("log contains the %s secret (b64u)", role)
		}
		if strings.Contains(out, crypto.HashSecret(secret)) {
			t.Errorf("log contains the %s secret hash", role)
		}
	}
	for name, want := range map[string]string{"the blob": blob, "the presence blob": presence, "the reset secretHash": resetHash} {
		if strings.Contains(out, want) {
			t.Errorf("log contains %s", name)
		}
	}
	if strings.Contains(out, "after=") {
		t.Error("log contains the query string")
	}
	if strings.Contains(out, "Bearer") {
		t.Error("log contains the Authorization header")
	}
}

// TestSnapshotCompactionVisible posts events, PUTs a snapshot and checks the compaction through
// GET events?after=0: the first seq is upToSeq - 999 (1 000-event overlap, PROTOCOL.md §6.3). The
// clock moves 8 days between the events and the snapshot, because a snapshot deletes an event only
// when it is older than 7 days.
func TestSnapshotCompactionVisible(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	base := time.UnixMilli(1_800_000_000_000)
	s.now = func() time.Time { return base }
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])
	edit := bearer(secrets[store.RoleEdit])
	blob := sealTestBlob(t, roomID)

	for i := 0; i < 1500; i++ {
		id, _ := crypto.NewID(16)
		body, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
		if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/events", body, edit); rec.Code != 201 {
			t.Fatalf("post %d: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	s.now = func() time.Time { return base.Add(8 * 24 * time.Hour) }
	putBody, _ := json.Marshal(map[string]any{"upToSeq": 1200, "blob": blob})
	if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", putBody, edit); rec.Code != 204 {
		t.Fatalf("put snapshot: %d %s", rec.Code, rec.Body.String())
	}
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/events?after=0&limit=1", nil, view)
	if rec.Code != 200 {
		t.Fatalf("get events: %d %s", rec.Code, rec.Body.String())
	}
	var list listEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Events) != 1 || list.Events[0].Seq != 201 || list.LastSeq != 1500 {
		t.Errorf("after compaction: events %+v lastSeq %d, want first seq 201 lastSeq 1500", list.Events, list.LastSeq)
	}
}

// TestAuthOtherRoomSecret proves that a secret of one room never opens another: every role of
// room A is refused by every endpoint of room B (P2-FIX-07).
func TestAuthOtherRoomSecret(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomA, secretsA := newTestRoom(t, s)
	roomB, secretsB := newTestRoom(t, s)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)

	postBody, _ := json.Marshal(map[string]string{"id": newEventID(t), "blob": sealTestBlob(t, roomB)})
	presenceBody, _ := json.Marshal(map[string]string{"blob": presenceBlob(29)})
	base := "/api/v1/rooms/" + roomB

	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		auth := bearer(secretsA[role])
		cases := []struct {
			method string
			path   string
			body   []byte
		}{
			{http.MethodGet, base, nil},
			{http.MethodGet, base + "/events", nil},
			{http.MethodPost, base + "/events", postBody},
			{http.MethodPost, base + "/presence", presenceBody},
		}
		for _, c := range cases {
			rec := doReq(t, s, c.method, c.path, c.body, auth)
			status, code, _ := errorBody(t, rec)
			if status != http.StatusUnauthorized || code != "unauthorized" {
				t.Errorf("room A's %s secret on %s %s = %d %q, want 401 unauthorized; body %s",
					role, c.method, c.path, status, code, rec.Body.String())
			}
		}
		resp := getStream(t, ts, roomB, auth, "")
		status, code, _ := readErr(t, resp)
		if status != http.StatusUnauthorized || code != "unauthorized" {
			t.Errorf("room A's %s secret on GET stream = %d %q, want 401 unauthorized", role, status, code)
		}
	}

	// Room B is untouched: no event was accepted and room A's id was never used.
	rec := doReq(t, s, http.MethodGet, base+"/events", nil, bearer(secretsB[store.RoleView]))
	var le listEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &le); err != nil {
		t.Fatalf("room B events: %v; body %s", err, rec.Body.String())
	}
	if le.LastSeq != 0 || len(le.Events) != 0 {
		t.Errorf("room B has lastSeq %d and %d events after foreign requests, want 0 and none", le.LastSeq, len(le.Events))
	}
	// The two rooms are different files.
	if roomA == roomB {
		t.Fatalf("both rooms have the id %q", roomA)
	}
}

func TestRoomInfoLimitsFromConfig(t *testing.T) {
	cfg := config.Default()
	cfg.MaxCardsPerRoom = 3
	cfg.MaxColumnsPerBoard = 4
	cfg.MaxRoomSize = 9 << 20
	s, _ := configuredServer(t, cfg)
	id, secrets := newTestRoom(t, s)
	want := limitsJSON{MaxCardsPerRoom: 3, MaxColumnsPerBoard: 4, MaxRoomSize: 9 << 20}
	for _, role := range []store.Role{store.RoleOwner, store.RoleEdit, store.RoleView} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+id, nil, bearer(secrets[role]))
		if rec.Code != http.StatusOK {
			t.Fatalf("role %s: status %d", role, rec.Code)
		}
		var info roomInfoResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
			t.Fatal(err)
		}
		if info.Limits != want {
			t.Errorf("role %s: limits %+v, want %+v", role, info.Limits, want)
		}
	}
}
