package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// testNameBlob is a token name blob (the server never reads it).
const testNameBlob = "dG9rZW4tbmFtZQ"

// postToken creates a token through the API with the given credential; it returns the response,
// the new token id (on 201) and the token's secret.
func postToken(t *testing.T, s *Server, roomID string, auth []byte, kind, rights string) (*httptest.ResponseRecorder, string, []byte) {
	t.Helper()
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]string{
		"secretHash": crypto.HashSecret(secret), "kind": kind, "rights": rights, "nameBlob": testNameBlob,
	})
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", body, bearer(auth))
	var resp struct {
		TokenID string `json:"tokenId"`
	}
	if rec.Code == http.StatusCreated {
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !validTokenID(resp.TokenID) {
			t.Fatalf("create token answer %s", rec.Body.String())
		}
	}
	return rec, resp.TokenID, secret
}

// mustToken is postToken that must succeed.
func mustToken(t *testing.T, s *Server, roomID string, auth []byte, kind, rights string) (string, []byte) {
	t.Helper()
	rec, id, secret := postToken(t, s, roomID, auth, kind, rights)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create %s/%s token: %d %s", kind, rights, rec.Code, rec.Body.String())
	}
	return id, secret
}

// listTokens returns the decoded token list as generic maps.
func listTokens(t *testing.T, s *Server, roomID string, auth []byte) []map[string]any {
	t.Helper()
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/tokens", nil, bearer(auth))
	if rec.Code != 200 {
		t.Fatalf("list tokens: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Tokens []map[string]any `json:"tokens"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp.Tokens == nil {
		t.Fatalf("list body %s", rec.Body.String())
	}
	return resp.Tokens
}

func TestTokensEndpointsRoles(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	_, readTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	victimID, editTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "edit")

	const tokenMsg = "API tokens cannot manage tokens. Use the room's edit or owner link."
	for _, c := range []struct {
		name   string
		secret []byte
		msg    string
	}{
		{"view link", secrets[store.RoleView], "this link does not allow this action"},
		{"read token", readTok, tokenMsg},
		{"edit token", editTok, tokenMsg},
	} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/tokens", nil, bearer(c.secret))
		if code, errCode, msg := errorBody(t, rec); code != 403 || errCode != "forbidden" || msg != c.msg {
			t.Errorf("%s GET: %d %s %q", c.name, code, errCode, msg)
		}
		rec, _, _ = postToken(t, s, roomID, c.secret, "local", "read")
		if code, _, msg := errorBody(t, rec); code != 403 || msg != c.msg {
			t.Errorf("%s POST: %d %q", c.name, code, msg)
		}
		rec = doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+victimID, nil, bearer(c.secret))
		if code, _, msg := errorBody(t, rec); code != 403 || msg != c.msg {
			t.Errorf("%s DELETE: %d %q", c.name, code, msg)
		}
	}
	for _, role := range []store.Role{store.RoleEdit, store.RoleOwner} {
		listTokens(t, s, roomID, secrets[role])
		id, _ := mustToken(t, s, roomID, secrets[role], "local", "read")
		rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(secrets[role]))
		if rec.Code != http.StatusNoContent {
			t.Errorf("%s link DELETE: %d %s", role, rec.Code, rec.Body.String())
		}
	}
	// Unknown token → 404; malformed id → 400.
	rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/AAAAAAAAAAA", nil, bearer(secrets[store.RoleEdit]))
	if code, errCode, _ := errorBody(t, rec); code != 404 || errCode != "not_found" {
		t.Errorf("unknown token: %d %s", code, errCode)
	}
	rec = doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/short", nil, bearer(secrets[store.RoleEdit]))
	if code, errCode, _ := errorBody(t, rec); code != 400 || errCode != "bad_request" {
		t.Errorf("bad token id: %d %s", code, errCode)
	}
}

func TestCreateWebTokenNeedsOwner(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	rec, _, _ := postToken(t, s, roomID, secrets[store.RoleEdit], "web", "read")
	if code, errCode, msg := errorBody(t, rec); code != 403 || errCode != "forbidden" || msg != "Only the owner can create a web connector token." {
		t.Errorf("edit link + web: %d %s %q", code, errCode, msg)
	}
	mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "read")
	mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "edit")
}

func TestCreateTokenValidation(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	good := map[string]any{"secretHash": strings.Repeat("a", 64), "kind": "local", "rights": "read", "nameBlob": "AAAA"}
	with := func(k string, v any) map[string]any {
		m := map[string]any{}
		for kk, vv := range good {
			m[kk] = vv
		}
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
		return m
	}
	cases := []struct {
		name  string
		body  map[string]any
		field string
	}{
		{"hash 63", with("secretHash", strings.Repeat("a", 63)), "secretHash"},
		{"hash uppercase", with("secretHash", strings.Repeat("A", 64)), "secretHash"},
		{"hash missing", with("secretHash", nil), "secretHash"},
		{"kind x", with("kind", "x"), "kind"},
		{"rights owner", with("rights", "owner"), "rights"},
		{"nameBlob empty", with("nameBlob", ""), "nameBlob"},
		{"nameBlob 1025", with("nameBlob", strings.Repeat("A", 1025)), "nameBlob"},
		{"nameBlob plus", with("nameBlob", "AB+C"), "nameBlob"},
		{"burn field", with("burn", true), "burn"},
		{"unknown field", with("x", 1), "x"},
	}
	for _, c := range cases {
		b, _ := json.Marshal(c.body)
		rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", b, bearer(secrets[store.RoleOwner]))
		code, errCode, msg := errorBody(t, rec)
		if code != 400 || errCode != "bad_request" || !strings.Contains(msg, c.field) {
			t.Errorf("%s: %d %s %q, want 400 naming %s", c.name, code, errCode, msg, c.field)
		}
	}
	// 1024 characters is fine.
	b, _ := json.Marshal(with("nameBlob", strings.Repeat("A", 1024)))
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", b, bearer(secrets[store.RoleOwner])); rec.Code != 201 {
		t.Errorf("nameBlob 1024: %d %s", rec.Code, rec.Body.String())
	}
	// Body over 8 KiB → 413.
	big, _ := json.Marshal(with("nameBlob", strings.Repeat("A", 9000)))
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", big, bearer(secrets[store.RoleOwner]))
	if code, errCode, _ := errorBody(t, rec); code != 413 || errCode != "payload_too_large" {
		t.Errorf("body over 8 KiB: %d %s, want 413", code, errCode)
	}
	// A hash already in use → 409; no response holds "burn".
	b, _ = json.Marshal(good)
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", b, bearer(secrets[store.RoleOwner]))
	if code, errCode, msg := errorBody(t, rec); code != 409 || errCode != "conflict" || msg != "secretHash is already in use" {
		t.Errorf("reused hash: %d %s %q", code, errCode, msg)
	}
	for _, tok := range listTokens(t, s, roomID, secrets[store.RoleOwner]) {
		if _, has := tok["burn"]; has {
			t.Errorf("token list item has burn: %v", tok)
		}
	}
}

func TestTokenListCreatedBy(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newRoomWithLinkVersion(t, s, 1)
	byEdit, _ := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	byOwner, _ := mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "edit")
	owner := listTokens(t, s, roomID, secrets[store.RoleOwner])
	if len(owner) != 2 {
		t.Fatalf("owner list = %v", owner)
	}
	want := map[string]string{byEdit: `{"linkVersion":1,"role":"edit"}`, byOwner: `{"linkVersion":0,"role":"owner"}`}
	for _, tok := range owner {
		got, _ := json.Marshal(tok["createdBy"])
		if string(got) != want[tok["tokenId"].(string)] {
			t.Errorf("createdBy of %v = %s, want %s", tok["tokenId"], got, want[tok["tokenId"].(string)])
		}
		keys := []string{}
		for k := range tok {
			keys = append(keys, k)
		}
		if fmt.Sprint(sorted(keys)) != "[createdAt createdBy kind lastUsedAt nameBlob rights tokenId]" {
			t.Errorf("owner item keys = %v", sorted(keys))
		}
		if tok["lastUsedAt"] != nil || tok["nameBlob"] != testNameBlob {
			t.Errorf("item = %v", tok)
		}
	}
	for _, tok := range listTokens(t, s, roomID, secrets[store.RoleEdit]) {
		if _, has := tok["createdBy"]; has {
			t.Errorf("edit link sees createdBy: %v", tok)
		}
	}
	// The owner still sees the true link versions.
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleOwner]))
	var info struct {
		LinkVersions map[string]int `json:"linkVersions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil || info.LinkVersions["view"] != 1 || info.LinkVersions["edit"] != 1 {
		t.Errorf("linkVersions with tokens = %v, %v; want view 1 edit 1", info.LinkVersions, err)
	}
}

func TestRevokeEndsTokenStream(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	id, tok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	_, tokStream := openStream(t, ts, roomID, tok, "")
	_, linkStream := openStream(t, ts, roomID, secrets[store.RoleView], "")
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 2 }, "two streams subscribed")
	rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(secrets[store.RoleEdit]))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", rec.Code, rec.Body.String())
	}
	waitStreamClosed(t, tokStream, 2*time.Second)
	linkStream.expectNone(t, 100*time.Millisecond) // the link's stream stays open
	if s.hub.Subscribers(roomID) != 1 {
		t.Errorf("subscribers = %d, want 1", s.hub.Subscribers(roomID))
	}
	// The revoked token gets 401 at once, and the list no longer shows it.
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(tok)); rec.Code != 401 {
		t.Errorf("revoked token: %d, want 401", rec.Code)
	}
	if list := listTokens(t, s, roomID, secrets[store.RoleEdit]); len(list) != 0 {
		t.Errorf("list after revoke = %v", list)
	}
}

func TestTokenActivity(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	clock := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return clock }
	activity := func() int64 {
		t.Helper()
		m, err := s.st.Room(t.Context(), roomID)
		if err != nil {
			t.Fatal(err)
		}
		return m.LastActivityAt
	}
	start := activity()
	clock = clock.Add(time.Hour)
	listTokens(t, s, roomID, secrets[store.RoleEdit])
	if got := activity(); got != start {
		t.Errorf("GET tokens moved activity %d → %d", start, got)
	}
	id, _ := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	if got := activity(); got != clock.UnixMilli() {
		t.Errorf("POST tokens: activity %d, want %d", got, clock.UnixMilli())
	}
	clock = clock.Add(time.Hour)
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(secrets[store.RoleEdit])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if got := activity(); got != clock.UnixMilli() {
		t.Errorf("DELETE token: activity %d, want %d", got, clock.UnixMilli())
	}
}

func TestRoomInfoTokenFields(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	readID, readTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	editID, editTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "edit")
	info := func(secret []byte) map[string]any {
		t.Helper()
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secret))
		if rec.Code != 200 {
			t.Fatalf("room info: %d %s", rec.Code, rec.Body.String())
		}
		var m map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	for name, c := range map[string]struct {
		secret []byte
		rights any
		role   string
	}{
		"read token": {readTok, "read", "view"},
		"edit token": {editTok, "edit", "edit"},
		"edit link":  {secrets[store.RoleEdit], nil, "edit"},
		"view link":  {secrets[store.RoleView], nil, "view"},
	} {
		m := info(c.secret)
		if m["rights"] != c.rights || m["role"] != c.role {
			t.Errorf("%s: rights %v role %v, want %v %v", name, m["rights"], m["role"], c.rights, c.role)
		}
		if v, has := m["webConnectorSince"]; !has || v != nil {
			t.Errorf("%s: webConnectorSince %v (present %v), want null", name, v, has)
		}
		if _, has := m["burn"]; has {
			t.Errorf("%s: room info has burn", name)
		}
		if ids, has := m["activeTokens"].([]any); has != (c.rights != nil) || has && (len(ids) != 2 || !slices.Contains(ids, any(readID)) || !slices.Contains(ids, any(editID))) {
			t.Errorf("%s: activeTokens %v", name, m["activeTokens"])
		}
	}
	// A revoked token is not among them any more.
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+readID, nil, bearer(secrets[store.RoleEdit])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if ids, _ := info(editTok)["activeTokens"].([]any); len(ids) != 1 || ids[0] != any(editID) {
		t.Errorf("activeTokens after a revoke: %v", ids)
	}
}

func TestTokenLimitError(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	var first string
	for i := 0; i < s.cfg.MaxTokensPerRoom; i++ {
		id, _ := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
		if i == 0 {
			first = id
		}
	}
	rec, _, _ := postToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	want := fmt.Sprintf("This room already has %d API tokens. Revoke one to create another.", s.cfg.MaxTokensPerRoom)
	if code, errCode, msg := errorBody(t, rec); code != 403 || errCode != "token_limit_reached" || msg != want {
		t.Errorf("21st token: %d %s %q", code, errCode, msg)
	}
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+first, nil, bearer(secrets[store.RoleEdit])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
}

func TestTokenRoleOnRoomEndpoints(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	readID, readTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	_, editTok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "edit")
	events := "/api/v1/rooms/" + roomID + "/events"
	if rec := doReq(t, s, "POST", events, eventBody(t, roomID, eventIDA), bearer(readTok)); rec.Code != 403 {
		t.Errorf("read token POST events: %d, want 403", rec.Code)
	}
	if rec := doReq(t, s, "POST", events, eventBody(t, roomID, eventIDA), bearer(editTok)); rec.Code != 201 {
		t.Errorf("edit token POST events: %d, want 201", rec.Code)
	}
	if rec := doReq(t, s, "GET", events+"?after=0", nil, bearer(readTok)); rec.Code != 200 {
		t.Errorf("read token GET events: %d, want 200", rec.Code)
	}
	put := []byte(`{"upToSeq":1,"blob":"` + sealTestBlob(t, roomID) + `"}`)
	if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", put, bearer(readTok)); rec.Code != 403 {
		t.Errorf("read token PUT snapshot: %d, want 403", rec.Code)
	}
	if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+roomID+"/snapshot", put, bearer(editTok)); rec.Code != 204 {
		t.Errorf("edit token PUT snapshot: %d, want 204", rec.Code)
	}
	reset := []byte(`{"secretHash":"` + hashOf(t) + `","version":1}`)
	if rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/links/edit", reset, bearer(editTok)); rec.Code != 403 {
		t.Errorf("edit token link reset: %d, want 403", rec.Code)
	}
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+readID, nil, bearer(secrets[store.RoleEdit])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if rec := doReq(t, s, "GET", events+"?after=0", nil, bearer(readTok)); rec.Code != 401 {
		t.Errorf("revoked token: %d, want 401", rec.Code)
	}
}

func TestTokenLastUsed(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	clock := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return clock }
	_, tok := mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	lastUsed := func() any {
		t.Helper()
		return listTokens(t, s, roomID, secrets[store.RoleEdit])[0]["lastUsedAt"]
	}
	if v := lastUsed(); v != nil {
		t.Fatalf("lastUsedAt before use = %v, want null", v)
	}
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(tok))
	if v := lastUsed(); v != float64(clock.UnixMilli()) {
		t.Errorf("after use = %v, want %d", v, clock.UnixMilli())
	}
	first := clock.UnixMilli()
	clock = clock.Add(30 * time.Second)
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(tok))
	if v := lastUsed(); v != float64(first) {
		t.Errorf("30 s later = %v, want %d (at most one write per minute)", v, first)
	}
	clock = clock.Add(31 * time.Second)
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(tok))
	if v := lastUsed(); v != float64(clock.UnixMilli()) {
		t.Errorf("61 s later = %v, want %d", v, clock.UnixMilli())
	}
}

func TestWebTokenPublishesRoomEvent(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	clock := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return clock }
	fillRoom(t, s, roomID, secrets, 3, 100)
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "3")
	waitFor(t, 2*time.Second, func() bool { return s.hub.Subscribers(roomID) == 1 }, "stream subscribed")
	// A local token sends no room message.
	mustToken(t, s, roomID, secrets[store.RoleOwner], "local", "read")
	c.expectNone(t, 100*time.Millisecond)

	id, _ := mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "read")
	m := c.nextEvent(t, 2*time.Second)
	var data struct {
		ExpiresAt          int64  `json:"expiresAt"`
		InactivityDays     int    `json:"inactivityDays"`
		WebConnectorActive bool   `json:"webConnectorActive"`
		WebConnectorSince  *int64 `json:"webConnectorSince"`
	}
	if err := json.Unmarshal([]byte(m.data), &data); err != nil || m.event != "room" {
		t.Fatalf("message %+v: %v", m, err)
	}
	created := clock.UnixMilli()
	if !data.WebConnectorActive || data.WebConnectorSince == nil || *data.WebConnectorSince != created ||
		data.InactivityDays != 30 || data.ExpiresAt != created+30*86_400_000 {
		t.Errorf("after create: %s", m.data)
	}
	clock = clock.Add(time.Hour)
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	m = c.nextEvent(t, 2*time.Second)
	data.WebConnectorSince = nil
	if err := json.Unmarshal([]byte(m.data), &data); err != nil || m.event != "room" {
		t.Fatalf("message %+v: %v", m, err)
	}
	if data.WebConnectorActive || data.WebConnectorSince == nil || *data.WebConnectorSince != created {
		t.Errorf("after revoke: %s, want active false and since %d", m.data, created)
	}
	// The room info agrees.
	rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secrets[store.RoleEdit]))
	if !strings.Contains(rec.Body.String(), `"webConnectorActive":false`) ||
		!strings.Contains(rec.Body.String(), fmt.Sprintf(`"webConnectorSince":%d`, created)) {
		t.Errorf("room info after revoke: %s", rec.Body.String())
	}
}

func TestTokenAPINoSecretsInLogs(t *testing.T) {
	var buf bytes.Buffer
	s := newTestServerWithLog(t, &buf)
	roomID, secrets := newTestRoom(t, s)
	secret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	hash := crypto.HashSecret(secret)
	const name = "c2VjcmV0LW5hbWUtYmxvYg"
	body, _ := json.Marshal(map[string]string{"secretHash": hash, "kind": "local", "rights": "edit", "nameBlob": name})
	rec := doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", body, bearer(secrets[store.RoleEdit]))
	if rec.Code != 201 {
		t.Fatalf("create: %d", rec.Code)
	}
	var resp struct {
		TokenID string `json:"tokenId"`
	}
	// The 201 above proves the body; a failed decode only leaves the id empty.
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	// The same hash again: 409.
	doReq(t, s, "POST", "/api/v1/rooms/"+roomID+"/tokens", body, bearer(secrets[store.RoleEdit]))
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secret))
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID+"/tokens", nil, bearer(secrets[store.RoleEdit]))
	doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+resp.TokenID, nil, bearer(secrets[store.RoleEdit]))
	doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(secret)) // 401
	logs := buf.String()
	for what, v := range map[string]string{"secret": bearer(secret), "hash": hash, "name blob": name,
		"edit secret": bearer(secrets[store.RoleEdit]), "edit hash": crypto.HashSecret(secrets[store.RoleEdit])} {
		if strings.Contains(logs, v) {
			t.Errorf("log holds the %s", what)
		}
	}
	if !strings.Contains(logs, "/tokens") {
		t.Errorf("no token request was logged, so the check proves nothing:\n%s", logs)
	}
}

// TestCreateTokenStorageFull: a new token is refused at the total storage limit and at the room
// size limit; revoking one still works.
func TestCreateTokenStorageFull(t *testing.T) {
	s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
	roomID, secrets := newTestRoom(t, s)
	edit := secrets[store.RoleEdit]
	id, _ := mustToken(t, s, roomID, edit, "local", "edit")

	s.st.SetLimits(1)
	rec, _, _ := postToken(t, s, roomID, edit, "local", "edit")
	if status, code, _ := errorBody(t, rec); status != 507 || code != "room_full" {
		t.Errorf("token in a full room: %d %s, want 507 room_full", status, code)
	}
	fillStorage(s, clock)
	rec, _, _ = postToken(t, s, roomID, edit, "local", "edit")
	if status, code, msg := errorBody(t, rec); status != 507 || code != "storage_full" || msg != storageFullMessage {
		t.Errorf("token on full storage: %d %s %q, want 507 storage_full", status, code, msg)
	}
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+id, nil, bearer(edit)); rec.Code != 204 {
		t.Errorf("revoke on full storage: %d", rec.Code)
	}
}

// TestWebTokenEndsByServerClock: the store and the server have one clock, so a web token leaves the
// list 90 days after its creation on that clock.
func TestWebTokenEndsByServerClock(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	clock := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return clock }
	roomID, secrets := newRoomWithLinkVersion(t, s, 1)
	mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "read")
	for _, c := range []struct {
		wait time.Duration
		want int
	}{{90*24*time.Hour - time.Second, 1}, {time.Second, 0}} {
		clock = clock.Add(c.wait)
		if got := len(listTokens(t, s, roomID, secrets[store.RoleOwner])); got != c.want {
			t.Errorf("%v later: %d tokens, want %d", c.wait, got, c.want)
		}
	}
}

// TestForbiddenStoreError: a write that the stored role no longer allows is 403, not 500.
func TestForbiddenStoreError(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	rec := httptest.NewRecorder()
	s.writeStoreError(rec, store.ErrForbidden)
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), `"code":"forbidden"`) {
		t.Errorf("%d %s, want 403 forbidden", rec.Code, rec.Body)
	}
}

// TestWebTokenStaysOut: a web token is refused on every room route, before anything else about the
// request counts, and the refusal is no use of the token. A local token with the same rights works.
func TestWebTokenStaysOut(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	webID, web := mustToken(t, s, roomID, owner, "web", "edit")
	_, webRead := mustToken(t, s, roomID, owner, "web", "read")
	_, local := mustToken(t, s, roomID, owner, "local", "edit")
	event := string(eventBody(t, roomID, eventIDA))
	snapshot := fmt.Sprintf(`{"upToSeq":1,"blob":%q}`, sealTestBlob(t, roomID))
	for _, c := range []struct {
		method, route, body string
		local               int // status for the local token; 0: a stream
	}{
		{"GET", "", "", 200},
		{"POST", "/events", event, 201},
		{"GET", "/events", "", 200},
		{"PUT", "/snapshot", snapshot, 204},
		{"GET", "/snapshot", "", 200},
		{"GET", "/stream", "", 0},
		{"POST", "/presence", `{"blob":"` + presenceBlob(29) + `"}`, 204},
		{"POST", "/links/view", "{}", 403},
		{"GET", "/tokens", "", 403},
		{"POST", "/tokens", "{}", 403},
		{"PATCH", "/tokens/" + webID, `{"rights":"edit"}`, 403},
		{"DELETE", "/tokens/" + webID, "", 403},
	} {
		var body []byte
		if c.body != "" {
			body = []byte(c.body)
		}
		for name, secret := range map[string][]byte{"edit": web, "read": webRead} {
			rec := doReq(t, s, c.method, "/api/v1/rooms/"+roomID+c.route, body, bearer(secret))
			if code, errCode, msg := errorBody(t, rec); code != 403 || errCode != "forbidden" || msg != "This token works only through an AI connection." {
				t.Errorf("%s %s with a web token (%s): %d %s %q", c.method, c.route, name, code, errCode, msg)
			}
		}
		if c.local == 0 {
			continue // TestStreamAuth opens it with a local credential
		}
		if rec := doReq(t, s, c.method, "/api/v1/rooms/"+roomID+c.route, body, bearer(local)); rec.Code != c.local {
			t.Errorf("%s %s with a local token: %d %s, want %d", c.method, c.route, rec.Code, rec.Body.String(), c.local)
		}
	}
	for _, tok := range listTokens(t, s, roomID, owner) {
		if tok["kind"] == "web" && tok["lastUsedAt"] != nil {
			t.Errorf("a refused request counts as use of the token: %v", tok["lastUsedAt"])
		}
	}
	if n := s.hub.Subscribers(roomID); n != 0 {
		t.Errorf("%d open streams", n)
	}
	// An unknown secret still gets 401, and a revoked web token is unknown.
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID+"/tokens/"+webID, nil, bearer(owner)); rec.Code != 204 {
		t.Fatalf("revoke: %d", rec.Code)
	}
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(web)); rec.Code != 401 {
		t.Errorf("revoked web token: %d, want 401", rec.Code)
	}
}

// TestWebTokenBudget: a refused request with a web token uses the token's budget.
func TestWebTokenBudget(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitToken.N = 3
	s, _ := configuredServer(t, cfg)
	roomID, secrets := newTestRoom(t, s)
	_, web := mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "edit")
	for range 3 {
		wantError(t, "web token", doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(web)), 403, "forbidden")
	}
	want429(t, doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, bearer(web)))
}

func TestTokenRights(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	clock := &fakeClock{t: time.UnixMilli(1_900_000_000_000)}
	s.now = clock.now
	roomID, secrets := newTestRoom(t, s)
	owner := secrets[store.RoleOwner]
	webID, webSecret := mustToken(t, s, roomID, owner, "web", "read")
	localID, _ := mustToken(t, s, roomID, owner, "local", "read")
	path := "/api/v1/rooms/" + roomID + "/tokens/"
	patch := func(id, body string, auth []byte) *httptest.ResponseRecorder {
		t.Helper()
		return doReq(t, s, "PATCH", path+id, []byte(body), bearer(auth))
	}
	const edit = `{"rights":"edit"}`
	rights := func(id string) any {
		t.Helper()
		for _, tok := range listTokens(t, s, roomID, owner) {
			if tok["tokenId"] == id {
				return tok["rights"]
			}
		}
		return nil
	}

	for _, c := range []struct {
		name     string
		id, body string
		auth     []byte
		status   int
		code     string
	}{
		{"view link", webID, edit, secrets[store.RoleView], 403, "forbidden"},
		{"join link", webID, edit, secrets[store.RoleEdit], 403, "forbidden"},
		{"the token itself", webID, edit, webSecret, 403, "forbidden"},
		{"wrong secret", webID, edit, make([]byte, 32), 401, "unauthorized"},
		{"local token", localID, edit, owner, 400, "bad_request"},
		{"unknown token", "AAAAAAAAAAA", edit, owner, 404, "not_found"},
		{"malformed id", "x", edit, owner, 400, "bad_request"},
		{"no rights", webID, `{}`, owner, 400, "bad_request"},
		{"other rights", webID, `{"rights":"owner"}`, owner, 400, "bad_request"},
		{"unknown field", webID, `{"rights":"edit","kind":"local"}`, owner, 400, "bad_request"},
		{"no body", webID, ``, owner, 400, "bad_request"},
	} {
		wantError(t, c.name, patch(c.id, c.body, c.auth), c.status, c.code)
	}
	if rights(webID) != "read" || rights(localID) != "read" {
		t.Error("a refused request changed rights")
	}

	clock.add(time.Hour)
	sub := s.hub.Subscribe(roomID, "link:view")
	defer s.hub.Unsubscribe(sub)
	if rec := patch(webID, edit, owner); rec.Code != 204 || rec.Body.Len() != 0 {
		t.Fatalf("change: %d %s", rec.Code, rec.Body.String())
	}
	select {
	case m := <-sub.C():
		t.Errorf("the change sent a %q message", m.Event)
	default: // publishing is done when the answer is
	}
	if got := rights(webID); got != "edit" {
		t.Errorf("rights = %v, want edit", got)
	}
	// /mcp takes rights and role from here.
	cred, err := s.st.Authenticate(t.Context(), roomID, crypto.HashSecret(webSecret))
	if err != nil || cred.Rights != "edit" || cred.Role != store.RoleEdit {
		t.Errorf("credential after the change: rights %q, role %q (%v)", cred.Rights, cred.Role, err)
	}
	if m, err := s.st.Room(t.Context(), roomID); err != nil || m.LastActivityAt != clock.now().UnixMilli() {
		t.Errorf("the change is no room activity (%v)", err)
	}
	if rec := doReq(t, s, "DELETE", path+webID, nil, bearer(owner)); rec.Code != 204 {
		t.Fatal(rec.Code)
	}
	wantError(t, "revoked token", patch(webID, `{"rights":"read"}`, owner), 404, "not_found")
}
