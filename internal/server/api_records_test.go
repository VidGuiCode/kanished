package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

const (
	aiPath   = "/api/v1/ai-connection"
	listPath = "/api/v1/my-boards"
)

// newRecordServer is a test server with an instance.db, a fake clock and a log that goes to w. change
// can set limits before the server is built.
func newRecordServer(t *testing.T, w io.Writer, change func(*config.Config)) (*Server, *fakeClock) {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	if change != nil {
		change(&cfg)
	}
	log := slog.New(slog.NewJSONHandler(w, &slog.HandlerOptions{Level: slog.LevelDebug}))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	clock := &fakeClock{t: time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)}
	in, err := store.OpenInstance(t.Context(), cfg.DataDir, cfg.MaxRecords, clock.now().UnixMilli(), log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = in.Close() })
	s := New(cfg, log, testWebFS(), st)
	s.now = clock.now
	s.SetInstance(in)
	return s, clock
}

// newAuth returns a fresh bearer value and its hash.
func newAuth(t *testing.T) (auth, hash string) {
	t.Helper()
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	return bearer(secret), crypto.HashSecret(secret)
}

// sealed returns a blob with n bytes of plaintext, different every time.
func sealed(t *testing.T, n int) string {
	t.Helper()
	k, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := crypto.Seal(k, "Qm9hcmQxMjM0NTY3ODkwMQ", crypto.PurposeAIList, make([]byte, n))
	if err != nil {
		t.Fatal(err)
	}
	return blob
}

// fields is a JSON object.
type fields map[string]any

// with returns a copy of f in which other's fields replace or, when nil, remove its own.
func (f fields) with(other fields) fields {
	out := fields{}
	for _, m := range []fields{f, other} {
		for k, v := range m {
			out[k] = v
			if v == nil {
				delete(out, k)
			}
		}
	}
	return out
}

// sendJSON is doReq with a JSON object as body.
func sendJSON(t *testing.T, s *Server, method, path, auth string, body fields) *httptest.ResponseRecorder {
	t.Helper()
	var b []byte
	if body != nil {
		var err error
		if b, err = json.Marshal(body); err != nil {
			t.Fatal(err)
		}
	}
	return doReq(t, s, method, path, b, auth)
}

// wantError checks status and code of an error answer and returns its message.
func wantError(t *testing.T, what string, rec *httptest.ResponseRecorder, status int, code string) string {
	t.Helper()
	got, gotCode, msg := errorBody(t, rec)
	if got != status || gotCode != code {
		t.Errorf("%s: %d %s %q, want %d %s", what, got, gotCode, msg, status, code)
	}
	return msg
}

// wantVersion checks the answer to a write.
func wantVersion(t *testing.T, what string, rec *httptest.ResponseRecorder, status, version int) {
	t.Helper()
	if want := fmt.Sprintf("{\"version\":%d}\n", version); rec.Code != status || rec.Body.String() != want {
		t.Errorf("%s: %d %s, want %d %s", what, rec.Code, rec.Body.String(), status, want)
	}
}

// newAIConnection and newList return the body of a valid POST that makes a record, with the owner
// link of a room as proof.
func newAIConnection(t *testing.T, roomID string, secret []byte) fields {
	t.Helper()
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	return fields{"room": roomID, "roomSecret": bearer(secret), "connectionId": id, "tokenHash": hashOf(t),
		"wrapped": sealed(t, 32), "mine": sealed(t, 32), "list": sealed(t, 4096)}
}

func newList(t *testing.T, roomID string, secret []byte) fields {
	t.Helper()
	return fields{"room": roomID, "roomSecret": bearer(secret), "list": sealed(t, 4096)}
}

func TestAIConnectionLife(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	body := newAIConnection(t, roomID, secrets[store.RoleOwner])
	rec := sendJSON(t, s, "POST", aiPath, auth, body)
	wantVersion(t, "create", rec, 201, 1)
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}

	read := func(auth string, version int, mine, list, day any) {
		t.Helper()
		rec := doReq(t, s, "GET", aiPath, nil, auth)
		var got map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != 200 {
			t.Fatalf("read: %d %s", rec.Code, rec.Body.String())
		}
		want := map[string]any{"connectionId": body["connectionId"], "version": float64(version), "mine": mine, "list": list, "lastUsedDay": day, "signedIn": false}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("read version %d: other content than written, or other fields", version)
		}
	}
	read(auth, 1, body["mine"], body["list"], nil)

	list2 := sealed(t, 8192)
	wantVersion(t, "replace list", sendJSON(t, s, "PUT", aiPath, auth, fields{"ifVersion": 1, "list": list2}), 200, 2)
	read(auth, 2, body["mine"], list2, nil)

	// The AI app uses the token; the owner sees the day.
	oldToken := body["tokenHash"].(string)
	if _, err := s.instance.UseAIConnection(t.Context(), oldToken, clock.now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	read(auth, 2, body["mine"], list2, "2026-12-23")

	next := fields{"ifVersion": 2, "tokenHash": hashOf(t), "wrapped": sealed(t, 32), "mine": sealed(t, 32), "list": sealed(t, 4096)}
	wantVersion(t, "new token", sendJSON(t, s, "POST", aiPath+"/token", auth, next), 200, 3)
	read(auth, 3, next["mine"], next["list"], "2026-12-23")
	if _, err := s.instance.UseAIConnection(t.Context(), oldToken, clock.now().UnixMilli()); !errors.Is(err, store.ErrRecordNotFound) {
		t.Errorf("the replaced token: %v, want ErrRecordNotFound", err)
	}

	newBearer, newHash := newAuth(t)
	mine := sealed(t, 32)
	wantVersion(t, "new secret", sendJSON(t, s, "POST", aiPath+"/secret", auth, fields{"ifVersion": 3, "newAuthHash": newHash, "mine": mine}), 200, 4)
	msg := wantError(t, "old secret", doReq(t, s, "GET", aiPath, nil, auth), 404, "not_found")
	if msg != "This AI connection is not on this server. It was deleted, or not used for 90 days." {
		t.Errorf("not found: %q", msg)
	}
	read(newBearer, 4, mine, next["list"], "2026-12-23")

	if rec := doReq(t, s, "DELETE", aiPath, nil, newBearer); rec.Code != 204 || rec.Body.Len() != 0 {
		t.Errorf("delete: %d %s", rec.Code, rec.Body.String())
	}
	wantError(t, "after delete", doReq(t, s, "GET", aiPath, nil, newBearer), 404, "not_found")
	// Nothing of a deleted connection stays in the way of a new one.
	wantVersion(t, "create again", sendJSON(t, s, "POST", aiPath, newBearer, body), 201, 1)

	clock.add(90 * 24 * time.Hour)
	wantError(t, "90 days later", doReq(t, s, "GET", aiPath, nil, newBearer), 404, "not_found")
}

func TestMyBoardsLife(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	body := newList(t, roomID, secrets[store.RoleView]) // any link will do
	wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, body), 201, 1)
	read := func(auth string, version int, list any) {
		t.Helper()
		rec := doReq(t, s, "GET", listPath, nil, auth)
		want := fmt.Sprintf("{\"version\":%d,\"list\":%q}\n", version, list)
		if rec.Code != 200 || rec.Body.String() != want {
			t.Errorf("read version %d: %d, or other content than written", version, rec.Code)
		}
		if n, typ := rec.Header().Get("Content-Length"), rec.Header().Get("Content-Type"); n != fmt.Sprint(len(want)) || typ != "application/json" {
			t.Errorf("read version %d: Content-Length %q, want %d; Content-Type %q", version, n, len(want), typ)
		}
	}
	read(auth, 1, body["list"])

	// The largest list a browser may write fits, in one body.
	key, _ := crypto.NewKey()
	big, err := crypto.SealRecord(key, "Qm9hcmQxMjM0NTY3ODkwMQ", crypto.PurposeMyBoards, bytes.Repeat([]byte("x"), crypto.MaxMyBoardsBytes))
	if err != nil {
		t.Fatal(err)
	}
	wantVersion(t, "largest list", sendJSON(t, s, "PUT", listPath, auth, fields{"ifVersion": 1, "list": big}), 200, 2)
	read(auth, 2, big)

	newBearer, newHash := newAuth(t)
	list := sealed(t, 4096)
	wantVersion(t, "new code", sendJSON(t, s, "POST", listPath+"/code", auth, fields{"ifVersion": 2, "newAuthHash": newHash, "list": list}), 200, 3)
	read(newBearer, 3, list)
	if rec := doReq(t, s, "DELETE", listPath, nil, newBearer); rec.Code != 204 {
		t.Errorf("delete: %d %s", rec.Code, rec.Body.String())
	}

	// Both codes are retired, for every request; the POST that would make a list included.
	for name, auth := range map[string]string{"replaced": auth, "deleted": newBearer} {
		for _, r := range recordRequests(t, roomID, secrets[store.RoleOwner]) {
			if strings.HasPrefix(r.path, listPath) {
				if msg := wantError(t, name+" code, "+r.name(), sendJSON(t, s, r.method, r.path, auth, r.body), 410, "gone"); msg != "This code was replaced or deleted." {
					t.Errorf("message %q", msg)
				}
			}
		}
	}

	fresh, _ := newAuth(t)
	wantVersion(t, "create", sendJSON(t, s, "POST", listPath, fresh, body), 201, 1)
	clock.add(364 * 24 * time.Hour)
	read(fresh, 1, body["list"]) // a request keeps the list
	clock.add(364 * 24 * time.Hour)
	read(fresh, 1, body["list"])
	clock.add(365 * 24 * time.Hour)
	msg := wantError(t, "a year later", doReq(t, s, "GET", listPath, nil, fresh), 404, "not_found")
	if msg != "This list is not on this server. It was deleted, or not used for a year." {
		t.Errorf("not found: %q", msg)
	}
}

// recordRequest is one valid request to a route of the sealed records.
type recordRequest struct {
	method, path string
	body         fields
	status       int // of the answer when it succeeds on version 1
}

func (r recordRequest) name() string { return r.method + " " + r.path }

// recordRequests returns a valid request for every route.
func recordRequests(t *testing.T, roomID string, owner []byte) []recordRequest {
	t.Helper()
	return []recordRequest{
		{"POST", aiPath, newAIConnection(t, roomID, owner), 201},
		{"GET", aiPath, nil, 200},
		{"PUT", aiPath, fields{"ifVersion": 1, "list": sealed(t, 4096)}, 200},
		{"POST", aiPath + "/token", fields{"ifVersion": 1, "tokenHash": hashOf(t), "wrapped": sealed(t, 32), "mine": sealed(t, 32), "list": sealed(t, 4096)}, 200},
		{"POST", aiPath + "/secret", fields{"ifVersion": 1, "newAuthHash": hashOf(t), "mine": sealed(t, 32)}, 200},
		{"DELETE", aiPath, nil, 204},
		{"POST", listPath, newList(t, roomID, owner), 201},
		{"GET", listPath, nil, 200},
		{"PUT", listPath, fields{"ifVersion": 1, "list": sealed(t, 4096)}, 200},
		{"POST", listPath + "/code", fields{"ifVersion": 1, "newAuthHash": hashOf(t), "list": sealed(t, 4096)}, 200},
		{"DELETE", listPath, nil, 204},
	}
}

// isCreate reports whether the request makes a record.
func (r recordRequest) isCreate() bool {
	return r.method == "POST" && (r.path == aiPath || r.path == listPath)
}

// TestRecordCredentials: every route with every kind of credential.
func TestRecordCredentials(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	_, tokenSecret := mustToken(t, s, roomID, owner, "local", "edit")

	for _, r := range recordRequests(t, roomID, owner) {
		t.Run(r.name(), func(t *testing.T) {
			for name, header := range map[string]string{"no credential": "", "too short": "Bearer abc", "other scheme": "Basic " + bearer(owner), "padded": "Bearer " + bearer(owner) + "="} {
				b, _ := json.Marshal(r.body)
				req := httptest.NewRequest(r.method, r.path, bytes.NewReader(b))
				req.Header.Set("Content-Type", "application/json")
				if header != "" {
					req.Header.Set("Authorization", header)
				}
				rec := httptest.NewRecorder()
				s.Handler().ServeHTTP(rec, req)
				wantError(t, name, rec, 401, "unauthorized")
				if rec.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("%s: no Cache-Control: no-store", name)
				}
			}
			// The secrets of a room open no record.
			if !r.isCreate() {
				for name, secret := range map[string][]byte{"owner link": owner, "API token": tokenSecret} {
					wantError(t, name, sendJSON(t, s, r.method, r.path, bearer(secret), r.body), 404, "not_found")
				}
			}

			// A record of this kind opens the route, one of the other kind does not.
			auth, _ := newAuth(t)
			own, other := newAIConnection(t, roomID, owner), newList(t, roomID, owner)
			ownPath, otherPath := aiPath, listPath
			if strings.HasPrefix(r.path, listPath) {
				own, other, ownPath, otherPath = other, own, listPath, aiPath
			}
			s.records = newRecordLimits(s.now) // the day's limits are tested elsewhere
			if !r.isCreate() {
				otherAuth, _ := newAuth(t)
				wantVersion(t, "create other", sendJSON(t, s, "POST", otherPath, otherAuth, other), 201, 1)
				wantError(t, "record of the other kind", sendJSON(t, s, r.method, r.path, otherAuth, r.body), 404, "not_found")
				wantVersion(t, "create", sendJSON(t, s, "POST", ownPath, auth, own), 201, 1)
				if r.body != nil {
					msg := wantError(t, "other version", sendJSON(t, s, r.method, r.path, auth, r.body.with(fields{"ifVersion": 2})), 409, "conflict")
					if !strings.Contains(msg, "was changed in another browser. Load it again") {
						t.Errorf("message %q", msg)
					}
				}
			}
			if rec := sendJSON(t, s, r.method, r.path, auth, r.body); rec.Code != r.status {
				t.Errorf("own record: %d %s, want %d", rec.Code, rec.Body.String(), r.status)
			}
			if r.isCreate() {
				// Nothing was changed elsewhere, and the answer does not say so.
				msg := wantError(t, "the same again", sendJSON(t, s, r.method, r.path, auth, r.body), 409, "conflict")
				if !strings.HasSuffix(msg, "already exists on this server.") {
					t.Errorf("the same again: %q", msg)
				}
			}
		})
	}
	// Other methods and paths have no route.
	auth, _ := newAuth(t)
	for _, r := range [][2]string{{"PATCH", aiPath}, {"PATCH", listPath}, {"PUT", aiPath + "/token"}, {"DELETE", listPath + "/code"}} {
		if rec := doReq(t, s, r[0], r[1], nil, auth); rec.Code != 404 {
			t.Errorf("%v: %d, want 404", r, rec.Code)
		}
	}
}

// TestRecordInUse: a hash or a connection id of another record is a conflict, and the answer does not
// say that the record was changed.
func TestRecordInUse(t *testing.T) {
	inUse := func(what string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if msg := wantError(t, what, rec, 409, "conflict"); msg != "This value is already in use on this server. Try again." {
			t.Errorf("%s: %q", what, msg)
		}
	}
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	a, aHash := newAuth(t)
	first := newAIConnection(t, roomID, owner)
	wantVersion(t, "first", sendJSON(t, s, "POST", aiPath, a, first), 201, 1)
	b, _ := newAuth(t)
	second := newAIConnection(t, roomID, owner)
	for _, name := range []string{"connectionId", "tokenHash"} {
		inUse(name+" in use", sendJSON(t, s, "POST", aiPath, b, second.with(fields{name: first[name]})))
	}
	wantVersion(t, "second", sendJSON(t, s, "POST", aiPath, b, second), 201, 1)
	inUse("token of the first", sendJSON(t, s, "POST", aiPath+"/token", b,
		second.with(fields{"room": nil, "roomSecret": nil, "connectionId": nil, "ifVersion": 1, "tokenHash": first["tokenHash"]})))
	inUse("secret of the first", sendJSON(t, s, "POST", aiPath+"/secret", b,
		fields{"ifVersion": 1, "newAuthHash": aHash, "mine": sealed(t, 32)}))

	c, cHash := newAuth(t)
	wantVersion(t, "list", sendJSON(t, s, "POST", listPath, c, newList(t, roomID, owner)), 201, 1)
	d, _ := newAuth(t)
	wantVersion(t, "other list", sendJSON(t, s, "POST", listPath, d, newList(t, roomID, owner)), 201, 1)
	inUse("code of another list", sendJSON(t, s, "POST", listPath+"/code", d,
		fields{"ifVersion": 1, "newAuthHash": cHash, "list": sealed(t, 4096)}))
}

// TestRecordFields: every field of every body is checked before anything is written.
func TestRecordFields(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	ai, _ := newAuth(t)
	list, _ := newAuth(t)
	wantVersion(t, "connection", sendJSON(t, s, "POST", aiPath, ai, newAIConnection(t, roomID, secrets[store.RoleOwner])), 201, 1)
	wantVersion(t, "list", sendJSON(t, s, "POST", listPath, list, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)

	longest := map[string]int{aiPath: crypto.MaxAIListBytes, listPath: crypto.MaxMyBoardsBytes}
	for _, r := range recordRequests(t, roomID, secrets[store.RoleOwner]) {
		if r.body == nil {
			continue
		}
		base, auth := aiPath, ai
		if strings.HasPrefix(r.path, listPath) {
			base, auth = listPath, list
		}
		if r.isCreate() {
			auth, _ = newAuth(t)
		}
		check := func(what string, change fields, status int, code, names string) {
			t.Helper()
			msg := wantError(t, r.name()+", "+what, sendJSON(t, s, r.method, r.path, auth, r.body.with(change)), status, code)
			if !strings.Contains(msg, names) {
				t.Errorf("%s, %s: %q does not name %s", r.name(), what, msg, names)
			}
		}
		check("unknown field", fields{"lastUsedDay": "2026-01-01"}, 400, "bad_request", "lastUsedDay")
		for name := range r.body {
			switch name {
			case "room", "roomSecret":
				check("no "+name, fields{name: nil}, 403, "forbidden", "board that exists")
			case "ifVersion":
				check("no version", fields{name: nil}, 400, "bad_request", name)
				check("version 0", fields{name: 0}, 400, "bad_request", name)
				check("version as text", fields{name: "1"}, 400, "bad_request", "malformed")
			case "connectionId":
				check("no id", fields{name: nil}, 400, "bad_request", name)
				check("short id", fields{name: "abc"}, 400, "bad_request", name)
			case "tokenHash", "newAuthHash":
				check("no hash", fields{name: nil}, 400, "bad_request", name)
				check("upper case hash", fields{name: strings.Repeat("A", 64)}, 400, "bad_request", name)
			case "wrapped", "mine", "list":
				n := 32
				if name == "list" {
					n = longest[base]
				}
				check("no blob", fields{name: nil}, 400, "bad_request", name)
				check("padded blob", fields{name: r.body[name].(string)[1:] + "="}, 400, "bad_request", name)
				check("other version byte", fields{name: "Ag" + strings.Repeat("A", 60)}, 400, "bad_request", name)
				check("too long", fields{name: sealed(t, n+1)}, 413, "payload_too_large", name)
			default:
				t.Errorf("field %s is not tested", name)
			}
		}
		// A blob of the greatest length passes: the answer is about the version or, for a new record, 201.
		if _, ok := r.body["list"]; ok {
			change := fields{"list": sealed(t, longest[base])}
			if r.isCreate() {
				wantVersion(t, r.name()+", longest list", sendJSON(t, s, r.method, r.path, auth, r.body.with(change)), 201, 1)
			} else {
				change["ifVersion"] = 9
				check("longest list", change, 409, "conflict", "")
			}
		}
	}
	// Nothing above changed a record.
	for path, auth := range map[string]string{aiPath: ai, listPath: list} {
		if rec := doReq(t, s, "GET", path, nil, auth); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"version":1`) {
			t.Errorf("%s: %d, or another version than 1", path, rec.Code)
		}
	}
}

// TestRecordBodyLimit: the two paths have their own body limits, and what arrives counts in the
// server's share for small uploads, not in that of the snapshots.
func TestRecordBodyLimit(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	for path, limit := range map[string]int{aiPath: 64 << 10, listPath: 256 << 10} {
		auth, _ := newAuth(t)
		body := newAIConnection(t, roomID, secrets[store.RoleOwner])
		if path == listPath {
			body = newList(t, roomID, secrets[store.RoleOwner])
		}
		b, _ := json.Marshal(body)
		over := append([]byte(`{"list":"`), bytes.Repeat([]byte("A"), limit)...)
		wantError(t, "POST "+path, doReq(t, s, "POST", path, over, auth), 413, "payload_too_large")
		full := append(b, bytes.Repeat([]byte(" "), limit-len(b))...)
		wantVersion(t, "POST "+path+" with a body of the limit", doReq(t, s, "POST", path, full, auth), 201, 1)
		wantError(t, "PUT "+path, doReq(t, s, "PUT", path, over, auth), 413, "payload_too_large")
		var u *upload
		s.shareMemory(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u = limitBody(w, r, int64(limit))
		})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("PUT", path, strings.NewReader("{}")))
		if u.from != s.apiBodies {
			t.Errorf("%s: the body counts among the snapshots", path)
		}
	}
	if bodyCost*myBoardsBodyLimit > apiBodyMemoryPerClient {
		t.Error("one list needs more memory than a client may hold")
	}
}

func TestRecordProof(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	otherRoom, otherSecrets := newTestRoom(t, s)
	_, localToken := mustToken(t, s, roomID, secrets[store.RoleOwner], "local", "edit")
	_, webToken := mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "edit")
	before, err := s.st.Room(t.Context(), roomID)
	if err != nil {
		t.Fatal(err)
	}
	clock.add(time.Hour)

	for _, c := range []struct {
		name     string
		room     string
		secret   string
		ai, list bool // whether the proof is good for each kind
	}{
		{"owner link", roomID, bearer(secrets[store.RoleOwner]), true, true},
		{"join link", roomID, bearer(secrets[store.RoleEdit]), false, true},
		{"view link", roomID, bearer(secrets[store.RoleView]), false, true},
		{"local token", roomID, bearer(localToken), false, false},
		{"web token", roomID, bearer(webToken), false, false},
		{"link of another room", roomID, bearer(otherSecrets[store.RoleOwner]), false, false},
		{"unknown room", "AAAAAAAAAAAAAAAAAAAAAA", bearer(secrets[store.RoleOwner]), false, false},
		{"no room id", "../" + otherRoom, bearer(otherSecrets[store.RoleOwner]), false, false},
		{"broken secret", roomID, "x", false, false},
	} {
		for path, good := range map[string]bool{aiPath: c.ai, listPath: c.list} {
			body := newList(t, c.room, nil)
			if path == aiPath {
				body = newAIConnection(t, c.room, nil)
			}
			body["roomSecret"] = c.secret
			auth, _ := newAuth(t)
			rec := sendJSON(t, s, "POST", path, auth, body)
			if good {
				wantVersion(t, c.name+" "+path, rec, 201, 1)
				continue
			}
			// The same answer whatever was wrong.
			if msg := wantError(t, c.name+" "+path, rec, 403, "forbidden"); msg != "This needs a board that exists on this server." {
				t.Errorf("%s %s: %q", c.name, path, msg)
			}
			wantError(t, "read after a failed proof", doReq(t, s, "GET", path, nil, auth), 404, "not_found")
		}
	}
	if after, err := s.st.Room(t.Context(), roomID); err != nil || after.LastActivityAt != before.LastActivityAt {
		t.Errorf("a proof counted as activity of the room (%v)", err)
	}
}

// TestRecordProofError: a room that cannot be opened is a server error, and the log does not say which.
func TestRecordProofError(t *testing.T) {
	var log bytes.Buffer
	s, _ := newRecordServer(t, &log, nil)
	const roomID = "Qm9hcmQxMjM0NTY3ODkwMQ"
	if err := os.WriteFile(filepath.Join(s.cfg.DataDir, "rooms", roomID+".db"), []byte("no database at all"), 0o600); err != nil {
		t.Fatal(err)
	}
	auth, _ := newAuth(t)
	wantError(t, "damaged room", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, make([]byte, 32))), 500, "internal")
	if !strings.Contains(log.String(), "cannot open the board") || strings.Contains(log.String(), roomID) {
		t.Errorf("log: %s", log.String())
	}
	if err := s.st.Close(); err != nil {
		t.Fatal(err)
	}
	wantError(t, "closed store", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, make([]byte, 32))), 503, "storage_unavailable")
}

func TestRecordDailyLimits(t *testing.T) {
	for _, path := range []string{aiPath, listPath} {
		t.Run(path, func(t *testing.T) {
			s, clock := newRecordServer(t, io.Discard, nil)
			var rooms []createdRoom
			for range 4 {
				id, secrets := newTestRoom(t, s)
				rooms = append(rooms, createdRoom{id, secrets})
			}
			create := func(room int, peer string) *httptest.ResponseRecorder {
				t.Helper()
				auth, _ := newAuth(t)
				body := newAIConnection(t, rooms[room].room, rooms[room].secrets[store.RoleOwner])
				if path == listPath {
					body = newList(t, rooms[room].room, rooms[room].secrets[store.RoleOwner])
				}
				b, _ := json.Marshal(body)
				return reqFrom(s, "POST", path, peer, string(b), "Authorization: Bearer "+auth)
			}
			refused := func(what string, rec *httptest.ResponseRecorder, text string) {
				t.Helper()
				if msg := wantError(t, what, rec, 429, "rate_limited"); !strings.Contains(msg, text) || !strings.HasSuffix(msg, "Try again in 24 hours.") {
					t.Errorf("%s: %q", what, msg)
				}
				if got := rec.Header().Get("Retry-After"); got != "86400" {
					t.Errorf("%s: Retry-After %q", what, got)
				}
			}
			const a, b = "192.0.2.1:1", "192.0.2.2:1"
			for range 5 {
				wantVersion(t, "room 0", create(0, a), 201, 1)
			}
			// A refusal takes no place: neither the room's nor the address's.
			for range 7 {
				refused("sixth with a board", create(0, a), "with this board today")
			}
			for range 5 {
				wantVersion(t, "room 1", create(1, a), 201, 1)
			}
			for range 7 {
				refused("eleventh of an address", create(2, a), "from your network today")
			}
			for range 5 {
				wantVersion(t, "room 2, other address", create(2, b), 201, 1)
			}
			clock.add(24 * time.Hour)
			wantVersion(t, "a day later", create(0, a), 201, 1)
		})
	}
	// The kinds are counted apart.
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	for range 5 {
		auth, _ := newAuth(t)
		wantVersion(t, "connection", sendJSON(t, s, "POST", aiPath, auth, newAIConnection(t, roomID, secrets[store.RoleOwner])), 201, 1)
		wantVersion(t, "list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)
	}
}

// TestRecordDailyLimitOfViewLink: who has only the view link of a board cannot use up what the people with
// a better link may save with that board.
func TestRecordDailyLimitOfViewLink(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	peer := 0
	create := func(role store.Role) *httptest.ResponseRecorder {
		t.Helper()
		peer++ // the count of the address is another matter
		auth, _ := newAuth(t)
		b, _ := json.Marshal(newList(t, roomID, secrets[role]))
		return reqFrom(s, "POST", listPath, fmt.Sprintf("192.0.2.%d:1", peer), string(b), "Authorization: Bearer "+auth)
	}
	refused := func(role store.Role) {
		t.Helper()
		if msg := wantError(t, "with the "+string(role)+" link", create(role), 429, "rate_limited"); !strings.Contains(msg, "with this board today") {
			t.Errorf("with the %s link: %q", role, msg)
		}
	}
	for range recordsPerRoom {
		wantVersion(t, "with the view link", create(store.RoleView), 201, 1)
	}
	refused(store.RoleView)
	for i := range recordsPerRoom {
		role := []store.Role{store.RoleOwner, store.RoleEdit}[i%2]
		wantVersion(t, "with the "+string(role)+" link", create(role), 201, 1)
	}
	refused(store.RoleOwner)
	refused(store.RoleEdit)
}

// TestClockAheadAtStart: until the first clean-up after the start, a record that is only too old by the
// clock is "try again later" on every route, and it is as before when the clock was set right. "Not found"
// would make a browser forget it for good.
func TestClockAheadAtStart(t *testing.T) {
	const ahead = 5 * 365 * 24 * time.Hour
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	_, webToken := mustToken(t, s, roomID, owner, "web", "edit")
	auths := map[string]string{}
	connection := newAIConnection(t, roomID, owner)
	for _, path := range []string{aiPath, listPath} {
		auth, _ := newAuth(t)
		auths[path] = auth
		body := connection
		if path == listPath {
			body = newList(t, roomID, owner)
		}
		wantVersion(t, "create", sendJSON(t, s, "POST", path, auth, body), 201, 1)
	}
	authOf := func(r recordRequest) string {
		if strings.HasPrefix(r.path, aiPath) {
			return auths[aiPath]
		}
		return auths[listPath]
	}
	s.expireFirst = time.Hour
	addr := runServer(t, s)
	if got := getStatus(t, addr, listPath, auths[listPath]); got != 200 { // Run has begun
		t.Fatalf("a list after the start: %d", got)
	}

	clock.add(ahead)
	s.rl.ip = limits.NewLimiter(config.RateLimit{N: 3, Per: 1000 * time.Hour}, limits.DefaultMaxKeys, s.now)
	for _, r := range recordRequests(t, roomID, owner) {
		if msg := wantError(t, r.name(), sendJSON(t, s, r.method, r.path, authOf(r), r.body), 503, "storage_unavailable"); msg != recordsTooEarlyMessage {
			t.Errorf("%s: %q", r.name(), msg)
		}
	}
	// Only the two that make a record were charged like a wrong secret, as always.
	unknown, _ := newAuth(t)
	wantError(t, "an unknown list", sendJSON(t, s, "GET", listPath, unknown, nil), 404, "not_found")
	mustToken(t, s, roomID, owner, "local", "read") // ends no other token
	// Who knows a value of the connection cannot put another one in its place.
	for _, value := range []string{"connectionId", "tokenHash"} {
		other := newAIConnection(t, roomID, owner)
		other[value] = connection[value]
		body, _ := json.Marshal(other)
		rec := reqFrom(s, "POST", aiPath, "198.51.100.7:1", string(body), "Authorization: Bearer "+unknown)
		wantError(t, "a new connection with the same "+value, rec, 409, "conflict")
	}

	clock.add(-ahead)
	for _, path := range []string{aiPath, listPath} {
		rec := sendJSON(t, s, "GET", path, auths[path], nil)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"version":1,`) {
			t.Errorf("%s when the clock is right: %d %.200s", path, rec.Code, rec.Body.String())
		}
	}
	// The room knows the token; it only serves it behind /mcp.
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(webToken)); rec.Code != 403 {
		t.Errorf("the web token when the clock is right: %d %s", rec.Code, rec.Body.String())
	}
}

// TestClockTrusted: some time after the start the clock counts, also on a server without an instance.db:
// what is too old is gone, whether it is deleted already or not.
func TestClockTrusted(t *testing.T) {
	for _, withInstance := range []bool{true, false} {
		s, clock := newRecordServer(t, io.Discard, nil)
		roomID, secrets := newTestRoom(t, s)
		owner := secrets[store.RoleOwner]
		_, webToken := mustToken(t, s, roomID, owner, "web", "edit")
		auth, _ := newAuth(t)
		wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, owner)), 201, 1)
		if !withInstance {
			s.SetInstance(nil)
		}
		s.doubtClock(true)
		s.expireFirst = time.Millisecond
		runServer(t, s)
		waitFor(t, 5*time.Second, func() bool { return !s.clockDoubt.Load() }, "the clock stays in doubt")
		clock.add(400 * 24 * time.Hour)
		if withInstance {
			wantError(t, "an expired list", sendJSON(t, s, "GET", listPath, auth, nil), 404, "not_found")
		}
		mustToken(t, s, roomID, owner, "local", "read")
		clock.add(-400 * 24 * time.Hour)
		if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(webToken)); rec.Code != 401 {
			t.Errorf("the ended web token: %d, want 401", rec.Code)
		}
	}
}

// TestCodeChangesLimit: an address replaces 20 codes a day, whatever lists they belong to, because
// the server remembers only a number of old codes. A refused change is not counted.
func TestCodeChangesLimit(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	var auths [2]string
	var versions [2]int
	for i := range auths {
		auths[i], _ = newAuth(t)
		versions[i] = 1
		wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auths[i], newList(t, roomID, secrets[store.RoleView])), 201, 1)
	}
	change := func(i int, peer string, version int) (*httptest.ResponseRecorder, string) {
		t.Helper()
		next, hash := newAuth(t)
		b, _ := json.Marshal(fields{"ifVersion": version, "newAuthHash": hash, "list": sealed(t, 4096)})
		return reqFrom(s, "POST", listPath+"/code", peer, string(b), "Authorization: Bearer "+auths[i]), next
	}
	const a, b = "192.0.2.1:1", "192.0.2.2:1"
	for n := range 20 {
		i := n % 2
		rec, _ := change(i, a, 99)
		wantError(t, "wrong version", rec, 409, "conflict")
		rec, next := change(i, a, versions[i])
		versions[i]++
		wantVersion(t, "change", rec, 200, versions[i])
		auths[i] = next
	}
	rec, _ := change(0, a, versions[0])
	if msg := wantError(t, "change 21", rec, 429, "rate_limited"); msg != "Too many codes were replaced from your network today. Try again in 24 hours." {
		t.Errorf("message %q", msg)
	}
	if got := rec.Header().Get("Retry-After"); got != "86400" {
		t.Errorf("Retry-After %q", got)
	}
	// The list still works, also from there, and another address is not stopped.
	if rec := reqFrom(s, "GET", listPath, a, "", "Authorization: Bearer "+auths[0]); rec.Code != 200 {
		t.Errorf("read after the refusal: %d", rec.Code)
	}
	rec, next := change(0, b, versions[0])
	wantVersion(t, "change from another address", rec, 200, versions[0]+1)
	auths[0] = next
	clock.add(24 * time.Hour)
	rec, _ = change(1, a, versions[1])
	wantVersion(t, "a day later", rec, 200, versions[1]+1)
}

// TestRecordServerFull: a full server takes no new records; those that exist go on working.
func TestRecordServerFull(t *testing.T) {
	s, clock := newRecordServer(t, io.Discard, func(c *config.Config) { c.MaxRecords = 2 })
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	empty, err := s.storage.Get(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	auth, _ := newAuth(t)
	for i := range 2 {
		if i == 1 {
			auth, _ = newAuth(t)
		}
		wantVersion(t, "list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, owner)), 201, 1)
	}
	if used, err := s.storage.Get(t.Context()); err != nil || used < empty+2*4096 {
		t.Errorf("storage %d after two lists, %d before (%v)", used, empty, err)
	}
	other, _ := newAuth(t)
	for range 11 { // a refused record takes no place of the day
		msg := wantError(t, "third list", sendJSON(t, s, "POST", listPath, other, newList(t, roomID, owner)), 403, "record_limit_reached")
		if msg != "This server has reached its limit of 2 lists of boards. Try again later or ask the server's operator." {
			t.Errorf("message %q", msg)
		}
	}
	wantVersion(t, "connection beside two lists", sendJSON(t, s, "POST", aiPath, other, newAIConnection(t, roomID, owner)), 201, 1)

	// The measured total counts instance.db.
	var files int64
	for _, name := range []string{"instance.db", filepath.Join("rooms", roomID+".db")} {
		info, err := os.Stat(filepath.Join(s.cfg.DataDir, name))
		if err != nil {
			t.Fatal(err)
		}
		files += info.Size()
	}
	clock.add(storageCacheTTL)
	if used, err := s.storage.Get(t.Context()); err != nil || used < files {
		t.Errorf("measured %d, but the room and instance.db have %d (%v)", used, files, err)
	}

	s.cfg.MaxTotalStorage = 1
	third, _ := newAuth(t)
	wantError(t, "connection on full storage", sendJSON(t, s, "POST", aiPath, third, newAIConnection(t, roomID, owner)), 507, "storage_full")
	wantVersion(t, "change on full storage", sendJSON(t, s, "PUT", listPath, auth, fields{"ifVersion": 1, "list": sealed(t, 4096)}), 200, 2)
	newBearer, newHash := newAuth(t)
	wantVersion(t, "new code on a full server", sendJSON(t, s, "POST", listPath+"/code", auth,
		fields{"ifVersion": 2, "newAuthHash": newHash, "list": sealed(t, 4096)}), 200, 3)
	if rec := doReq(t, s, "DELETE", listPath, nil, newBearer); rec.Code != 204 {
		t.Errorf("delete on a full server: %d", rec.Code)
	}
}

// unreadBody fails the test when the server reads it.
type unreadBody struct{ t *testing.T }

func (b unreadBody) Read([]byte) (int, error) {
	b.t.Error("the body was read")
	return 0, io.EOF
}

func TestRecordBudgets(t *testing.T) {
	const ip = "198.51.100.9:4000"
	small := func(c *config.Config) { c.RateLimit = config.RateLimit{N: 5, Per: time.Minute} }
	setup := func(t *testing.T, change func(*config.Config)) (*Server, string, map[store.Role][]byte) {
		s, _ := newRecordServer(t, io.Discard, change)
		id, secrets := newTestRoomFrom(t, s, "203.0.113.50:1000")
		return s, id, secrets
	}

	t.Run("a request that opens nothing uses the strict budget", func(t *testing.T) {
		for _, r := range recordRequests(t, "", nil) {
			for _, auth := range []string{"abc", bearer(make([]byte, 32))} {
				s, _, _ := setup(t, small)
				b := ""
				if r.body != nil {
					b = `{"ifVersion":1}`
				}
				for i := range 5 {
					if rec := reqFrom(s, r.method, r.path, ip, b, "Authorization: Bearer "+auth); rec.Code == 429 {
						t.Fatalf("%s: request %d is refused already", r.name(), i+1)
					}
				}
				want429(t, reqFrom(s, r.method, r.path, ip, b, "Authorization: Bearer "+auth))
				if rec := reqFrom(s, r.method, r.path, "198.51.100.10:1", b, "Authorization: Bearer "+auth); rec.Code == 429 {
					t.Errorf("%s: another address is refused", r.name())
				}
			}
		}
	})

	t.Run("a new record is charged before its body is read", func(t *testing.T) {
		s, _, _ := setup(t, small)
		for range 5 {
			reqFrom(s, "POST", "/api/v1/rooms", ip, "{}")
		}
		for _, path := range []string{aiPath, listPath} {
			auth, _ := newAuth(t)
			req := httptest.NewRequest("POST", path, unreadBody{t})
			req.RemoteAddr = ip
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+auth)
			rec := httptest.NewRecorder()
			s.Handler().ServeHTTP(rec, req)
			want429(t, rec)
		}
	})

	t.Run("a retired code uses the strict budget", func(t *testing.T) {
		s, id, secrets := setup(t, small)
		auth, _ := newAuth(t)
		wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, id, secrets[store.RoleView])), 201, 1)
		if rec := doReq(t, s, "DELETE", listPath, nil, auth); rec.Code != 204 {
			t.Fatal(rec.Code)
		}
		for range 5 {
			wantError(t, "retired", reqFrom(s, "GET", listPath, ip, "", "Authorization: Bearer "+auth), 410, "gone")
		}
		want429(t, reqFrom(s, "GET", listPath, ip, "", "Authorization: Bearer "+auth))
	})

	t.Run("a record has the budget of a link", func(t *testing.T) {
		s, id, secrets := setup(t, func(c *config.Config) { small(c); c.RateLimitLink.N = 8 })
		first, _ := newAuth(t)
		second, _ := newAuth(t)
		for _, auth := range []string{first, second} {
			wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, id, secrets[store.RoleView])), 201, 1)
			for range 7 { // more than the strict budget, which a good request does not touch
				if rec := reqFrom(s, "GET", listPath, ip, "", "Authorization: Bearer "+auth); rec.Code != 200 {
					t.Fatalf("read: %d", rec.Code)
				}
			}
			want429(t, reqFrom(s, "GET", listPath, "198.51.100.77:1", "", "Authorization: Bearer "+auth))
		}
	})

	t.Run("a new secret does not refill the budget of a connection", func(t *testing.T) {
		s, id, secrets := setup(t, func(c *config.Config) { c.RateLimitLink.N = 4 })
		auth, _ := newAuth(t)
		wantVersion(t, "create", sendJSON(t, s, "POST", aiPath, auth, newAIConnection(t, id, secrets[store.RoleOwner])), 201, 1)
		for i := range 5 {
			next, hash := newAuth(t)
			b, _ := json.Marshal(fields{"ifVersion": i + 1, "newAuthHash": hash, "mine": sealed(t, 32)})
			rec := reqFrom(s, "POST", aiPath+"/secret", fmt.Sprintf("198.51.100.%d:1", i+1), string(b), "Authorization: Bearer "+auth)
			if i == 4 {
				want429(t, rec)
				break
			}
			wantVersion(t, "new secret", rec, 200, i+2)
			auth = next
		}
	})

	t.Run("the address has its budget over all records", func(t *testing.T) {
		s, id, secrets := setup(t, func(c *config.Config) { c.RateLimitAddress.N = 4 })
		var auths []string
		for range 2 {
			auth, _ := newAuth(t)
			auths = append(auths, auth)
			wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, id, secrets[store.RoleView])), 201, 1)
		}
		for i := range 5 {
			rec := reqFrom(s, "GET", listPath, ip, "", "Authorization: Bearer "+auths[i%2])
			if i == 4 {
				want429(t, rec)
			} else if rec.Code != 200 {
				t.Fatalf("read %d: %d", i+1, rec.Code)
			}
		}
	})
}

// TestRecordsWithoutInstance: a server whose instance.db cannot be opened serves boards, and says
// that lists are not available.
func TestRecordsWithoutInstance(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	s.SetInstance(nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	for _, r := range recordRequests(t, roomID, secrets[store.RoleOwner]) {
		if msg := wantError(t, r.name(), sendJSON(t, s, r.method, r.path, auth, r.body), 503, "storage_unavailable"); msg != recordsUnavailableMessage {
			t.Errorf("%s: %q", r.name(), msg)
		}
	}
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleView])); rec.Code != 200 {
		t.Errorf("room info: %d", rec.Code)
	}
	s.expireRecords(t.Context()) // returns at once
}

// TestRecordStoreErrors: what the database answers becomes a plain answer.
func TestRecordStoreErrors(t *testing.T) {
	var log bytes.Buffer
	s, _ := newRecordServer(t, &log, nil)
	for _, c := range []struct {
		err    error
		status int
		code   string
	}{
		{store.ErrInstanceDamaged, 503, "storage_unavailable"},
		{store.ErrStorageFull, 507, "storage_full"},
		{store.ErrBadInput, 400, "bad_request"},
		{errors.New("disk on fire"), 500, "internal"},
	} {
		rec := httptest.NewRecorder()
		s.writeRecordError(rec, myBoardsRoute, fmt.Errorf("wrapped: %w", c.err))
		if msg := wantError(t, c.err.Error(), rec, c.status, c.code); strings.Contains(msg, "fire") {
			t.Errorf("the answer holds the error: %q", msg)
		}
	}
	if !strings.Contains(log.String(), "damaged") || !strings.Contains(log.String(), "fire") {
		t.Errorf("the operator learns nothing: %s", log.String())
	}
	if err := s.instance.Close(); err != nil {
		t.Fatal(err)
	}
	auth, _ := newAuth(t)
	wantError(t, "closed file", doReq(t, s, "GET", listPath, nil, auth), 503, "storage_unavailable")
}

// TestRecordTwoWriters: of many changes of one version at once exactly one is stored.
func TestRecordTwoWriters(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	for path, body := range map[string]fields{
		aiPath: newAIConnection(t, roomID, secrets[store.RoleOwner]), listPath: newList(t, roomID, secrets[store.RoleOwner]),
	} {
		auth, _ := newAuth(t)
		first, _ := json.Marshal(body)
		var creates [][]byte
		var writes [][]byte
		lists := map[string]int{}
		for i := range 8 {
			creates = append(creates, first)
			list := sealed(t, 4096)
			lists[list] = i
			b, _ := json.Marshal(fields{"ifVersion": 1, "list": list})
			writes = append(writes, b)
		}
		race := func(method string, bodies [][]byte, ok int) (winner int) {
			codes := make([]int, len(bodies))
			var wg sync.WaitGroup
			for i, b := range bodies {
				wg.Go(func() { codes[i] = doReq(t, s, method, path, b, auth).Code })
			}
			wg.Wait()
			winner = -1
			for i, c := range codes {
				switch {
				case c == ok && winner < 0:
					winner = i
				case c != 409:
					t.Errorf("%s %s: answers %v, want one %d and else 409", method, path, codes, ok)
				}
			}
			return winner
		}
		race("POST", creates, 201)
		winner := race("PUT", writes, 200)
		var got struct {
			Version int
			List    string
		}
		if err := json.Unmarshal(doReq(t, s, "GET", path, nil, auth).Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if i, ok := lists[got.List]; got.Version != 2 || !ok || i != winner {
			t.Errorf("%s: version %d with the list of writer %d, want 2 of writer %d", path, got.Version, i, winner)
		}
	}
	// The creations that lost the race gave their places of the day back.
	for range 4 {
		auth, _ := newAuth(t)
		wantVersion(t, "another list", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)
	}
}

// TestDeleteRecordVersion: a delete that names a version leaves a newer record as it is.
func TestDeleteRecordVersion(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	for path, body := range map[string]fields{
		aiPath: newAIConnection(t, roomID, secrets[store.RoleOwner]), listPath: newList(t, roomID, secrets[store.RoleOwner]),
	} {
		auth, _ := newAuth(t)
		wantVersion(t, "create", sendJSON(t, s, "POST", path, auth, body), 201, 1)
		wantVersion(t, "change", sendJSON(t, s, "PUT", path, auth, fields{"ifVersion": 1, "list": sealed(t, 4096)}), 200, 2)
		for _, bad := range []string{"", "0", "-1", "x", "1.5", "99999999999999999999"} {
			wantError(t, path+" version "+bad, doReq(t, s, "DELETE", path+"?ifVersion="+bad, nil, auth), 400, "bad_request")
		}
		for _, other := range []string{"1", "3"} {
			wantError(t, path+" version "+other, doReq(t, s, "DELETE", path+"?ifVersion="+other, nil, auth), 409, "conflict")
		}
		if rec := doReq(t, s, "GET", path, nil, auth); rec.Code != 200 {
			t.Fatalf("%s: %d after a refused delete", path, rec.Code)
		}
		if rec := doReq(t, s, "DELETE", path+"?ifVersion=2", nil, auth); rec.Code != 204 || rec.Body.Len() != 0 {
			t.Errorf("%s: delete: %d %s", path, rec.Code, rec.Body.String())
		}
		if rec := doReq(t, s, "GET", path, nil, auth); rec.Code == 200 {
			t.Errorf("%s: it is still there", path)
		}
	}
}

// TestRecordRechecked: a change whose body arrives after its secret was replaced is refused.
func TestRecordRechecked(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	ai, _ := newAuth(t)
	wantVersion(t, "connection", sendJSON(t, s, "POST", aiPath, ai, newAIConnection(t, roomID, secrets[store.RoleOwner])), 201, 1)
	list, _ := newAuth(t)
	wantVersion(t, "list", sendJSON(t, s, "POST", listPath, list, newList(t, roomID, secrets[store.RoleOwner])), 201, 1)
	change, _ := json.Marshal(fields{"ifVersion": 2, "list": sealed(t, 4096)})

	aiNew, aiNewHash := newAuth(t)
	rec := lateReq(s, "PUT", aiPath, change, ai, func() {
		wantVersion(t, "new secret", sendJSON(t, s, "POST", aiPath+"/secret", ai, fields{"ifVersion": 1, "newAuthHash": aiNewHash, "mine": sealed(t, 32)}), 200, 2)
	})
	wantError(t, "late change of a connection", rec, 404, "not_found")
	listNew, listNewHash := newAuth(t)
	rec = lateReq(s, "PUT", listPath, change, list, func() {
		wantVersion(t, "new code", sendJSON(t, s, "POST", listPath+"/code", list, fields{"ifVersion": 1, "newAuthHash": listNewHash, "list": sealed(t, 4096)}), 200, 2)
	})
	wantError(t, "late change of a list", rec, 410, "gone")
	for path, auth := range map[string]string{aiPath: aiNew, listPath: listNew} {
		if rec := doReq(t, s, "GET", path, nil, auth); !strings.Contains(rec.Body.String(), `"version":2`) {
			t.Errorf("%s: another version than 2", path)
		}
	}
}

// TestRecordsLeaveNoTrace: no value of any request or answer reaches the log, and instance.db holds
// nothing that leads to a room or a person.
func TestRecordsLeaveNoTrace(t *testing.T) {
	var log bytes.Buffer
	s, clock := newRecordServer(t, &log, func(c *config.Config) { c.MaxRecords = 6 })
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	roomBearer := bearer(owner)
	log.Reset() // the creation of the room may name it

	inLog := map[string]string{"proof room": roomID, "proof secret": roomBearer, "hash of the proof": crypto.HashSecret(owner)}
	stored := map[string][]string{} // one of each must be in the file, or the search proves nothing
	noteBody := func(name string, body fields) {
		for k, v := range body {
			if text, ok := v.(string); ok {
				inLog[name+" "+k] = text
			}
		}
	}
	for _, path := range []string{aiPath, listPath} {
		var auth, hash string
		for _, r := range recordRequests(t, roomID, owner) {
			if !strings.HasPrefix(r.path, path) {
				continue
			}
			// Every request with a record of its own: refused as unknown, refused for its version, done, repeated.
			unknown, unknownHash := newAuth(t)
			inLog[r.name()+" unknown"], inLog[r.name()+" unknown hash"] = unknown, unknownHash
			if !r.isCreate() {
				sendJSON(t, s, r.method, r.path, unknown, r.body)
			}
			auth, hash = newAuth(t)
			inLog[r.name()+" bearer"], inLog[r.name()+" hash"] = auth, hash
			noteBody(r.name(), r.body)
			if !r.isCreate() {
				body := newAIConnection(t, roomID, owner)
				if path == listPath {
					body = newList(t, roomID, owner)
				}
				noteBody(r.name()+" first", body)
				sendJSON(t, s, "POST", path, auth, body)
				if r.body != nil {
					sendJSON(t, s, r.method, r.path, auth, r.body.with(fields{"ifVersion": 7}))
				}
			}
			sendJSON(t, s, r.method, r.path, auth, r.body)
			sendJSON(t, s, r.method, r.path, auth, r.body)
			sendJSON(t, s, r.method, r.path, auth, r.body.with(fields{"list": "broken blob"}))
			sendJSON(t, s, "POST", path, unknown, newList(t, roomID, make([]byte, 32)))
			if r.method == "PUT" {
				// The list lies on several pages of the file; at most one of the two parts is cut in two.
				list := r.body["list"].(string)
				stored[path+" hash"], stored[path+" list"] = []string{hash}, []string{list[1000:1200], list[3000:3200]}
			}
			s.records = newRecordLimits(s.now)
		}
	}
	text := log.String()
	for what, v := range inLog {
		if strings.Contains(text, v) {
			t.Errorf("the log holds: %s", what)
		}
	}
	for _, want := range []string{aiPath + "/secret", listPath + "/code", `"status":410`, `"status":404`, `"status":409`, `"status":403`, "80 % of KANISHED_MAX_RECORDS"} {
		if !strings.Contains(text, want) {
			t.Errorf("the log has no %s, so the check proves less than it should", want)
		}
	}

	var file []byte
	for _, name := range []string{"instance.db", "instance.db-wal"} {
		b, err := os.ReadFile(filepath.Join(s.cfg.DataDir, name))
		if err != nil {
			t.Fatal(err)
		}
		file = append(file, b...)
	}
	for what, parts := range stored {
		if !slices.ContainsFunc(parts, func(v string) bool { return bytes.Contains(file, []byte(v)) }) {
			t.Errorf("instance.db has no %s: the search proves nothing", what)
		}
	}
	for what, v := range map[string]string{
		"room id": roomID, "proof": roomBearer, "hash of the proof": crypto.HashSecret(owner), "address": "192.0.2.1",
		"time in ms": fmt.Sprint(clock.now().UnixMilli())[:8], "time in s": fmt.Sprint(clock.now().Unix())[:8], "date": "2026-",
	} {
		if bytes.Contains(file, []byte(v)) {
			t.Errorf("instance.db holds: %s", what)
		}
	}
}

// TestExpireRecords: Run deletes what expired, again and again, and ends that before it returns.
func TestExpireRecords(t *testing.T) {
	log := &syncBuffer{}
	s, clock := newRecordServer(t, log, nil)
	s.expireFirst, s.expireEvery = time.Millisecond, time.Millisecond
	roomID, secrets := newTestRoom(t, s)
	run := func() (stop func()) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		s.runListener = func(string, string) (net.Listener, error) { return ln, nil }
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() { done <- s.Run(ctx) }()
		return func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("Run: %v", err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("Run does not return")
			}
		}
	}
	create := func() {
		t.Helper()
		auth, _ := newAuth(t)
		wantVersion(t, "create", sendJSON(t, s, "POST", aiPath, auth, newAIConnection(t, roomID, secrets[store.RoleOwner])), 201, 1)
	}
	deleted := func() int { return strings.Count(log.String(), `"msg":"expired records deleted","records":1`) }

	create()
	stop := run()
	time.Sleep(20 * time.Millisecond)
	if deleted() != 0 {
		t.Error("a new record was deleted")
	}
	for i := range 2 {
		clock.add(90 * 24 * time.Hour)
		waitFor(t, 5*time.Second, func() bool { return deleted() == i+1 }, "the expired record is not deleted")
		create()
	}
	// When Run is over, nothing uses the file any more, so it can be closed.
	stop()
	if err := s.instance.Close(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	const failed = `"msg":"delete expired records"`
	if strings.Contains(log.String(), failed) {
		t.Errorf("records are deleted after Run returned: %s", log.String())
	}
	// A failure is logged and does not stop the server.
	stop = run()
	if !waitLogContains(log, failed, 5*time.Second) {
		t.Errorf("the failure is not logged: %s", log.String())
	}
	stop()
}

// cutWriter is a response writer that calls hook once, when more than after bytes were written.
type cutWriter struct {
	*httptest.ResponseRecorder
	after int
	hook  func()
}

func (w *cutWriter) Write(b []byte) (int, error) {
	n, err := w.ResponseRecorder.Write(b)
	if w.hook != nil && w.Body.Len() > w.after {
		hook := w.hook
		w.hook = nil
		hook()
	}
	return n, err
}

// TestListReplacedWhileSent: the parts of two versions never come together. The answer ends before
// the length it announced.
func TestListReplacedWhileSent(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	old := sealed(t, 150_000)
	wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth, newList(t, roomID, secrets[store.RoleView]).with(fields{"list": old})), 201, 1)
	w := &cutWriter{ResponseRecorder: httptest.NewRecorder(), after: 40_000, hook: func() {
		wantVersion(t, "replace", sendJSON(t, s, "PUT", listPath, auth, fields{"ifVersion": 1, "list": sealed(t, 150_000)}), 200, 2)
	}}
	req := httptest.NewRequest("GET", listPath, nil)
	req.Header.Set("Authorization", "Bearer "+auth)
	s.Handler().ServeHTTP(w, req)
	whole := fmt.Sprintf("{\"version\":1,\"list\":%q}\n", old)
	if got := w.Body.String(); w.hook != nil || len(got) >= len(whole) || !strings.HasPrefix(whole, got) {
		t.Errorf("%d of %d bytes, or bytes of another version", len(got), len(whole))
	}
	if got := w.Header().Get("Content-Length"); got != fmt.Sprint(len(whole)) {
		t.Errorf("Content-Length %s, want %d", got, len(whole))
	}
}

// TestStalledListReadersMemory: clients that ask for a long list and do not read it hold little.
func TestStalledListReadersMemory(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	roomID, secrets := newTestRoom(t, s)
	auth, _ := newAuth(t)
	wantVersion(t, "create", sendJSON(t, s, "POST", listPath, auth,
		newList(t, roomID, secrets[store.RoleView]).with(fields{"list": sealed(t, crypto.MaxMyBoardsBytes)})), 201, 1)
	addr := runServer(t, s)
	heap := func() int64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := heap()
	const readers = 100
	for range readers {
		c := rawRequest(t, addr, "GET "+listPath+" HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+auth+"\r\n\r\n")
		if err := c.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Read(make([]byte, 1)); err != nil { // the answer has begun
			t.Fatal(err)
		}
	}
	time.Sleep(200 * time.Millisecond) // every request has what it can hold
	if grown := heap() - before; grown > readers*128<<10 {
		t.Errorf("%d stalled readers hold %d KiB each, want at most 128", readers, grown/readers>>10)
	}
	if got := getStatus(t, addr, listPath, auth); got != 200 {
		t.Errorf("another reader: %d", got)
	}
}
