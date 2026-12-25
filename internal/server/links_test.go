package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// newRoomWithLinkVersion creates a room over HTTP with the given link version and returns its id
// and secrets, like newTestRoom (PROTOCOL.md §2: version 1 links derive from the owner secret).
func newRoomWithLinkVersion(t *testing.T, s *Server, linkVersion int) (string, map[store.Role][]byte) {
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
	body, _ := json.Marshal(map[string]any{"secretHashes": hashes, "linkVersion": linkVersion})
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
	return resp.RoomID, secrets
}

// hashOf returns a fresh secret hash for a reset body.
func hashOf(t *testing.T) string {
	t.Helper()
	s, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	return crypto.HashSecret(s)
}

// waitStreamClosed fails unless the stream's body ends within d (messages already on their way are
// drained first).
func waitStreamClosed(t *testing.T, c *sseConn, d time.Duration) {
	t.Helper()
	deadline := time.Now().Add(d)
	for {
		select {
		case <-c.errs:
			return
		case <-c.msgs:
			// an event published before the reset may still arrive
		case <-time.After(time.Until(deadline)):
			t.Fatal("stream did not end in time")
		}
	}
}

// TestReplaceLink resets the join link through the API and checks that the old secret stops working
// at once, that its open stream ends, that the new one works, and that a view stream stays open
// (FR-LINK-05, P2-18).
func TestReplaceLink(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newRoomWithLinkVersion(t, s, 1)
	owner := bearer(secrets[store.RoleOwner])
	oldEdit := bearer(secrets[store.RoleEdit])
	base := "/api/v1/rooms/" + roomID

	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close) // registered first, so the stream cleanups below run before it
	_, editConn := openStream(t, ts, roomID, secrets[store.RoleEdit], "")
	_, viewConn := openStream(t, ts, roomID, secrets[store.RoleView], "")
	if got := s.hub.Subscribers(roomID); got != 2 {
		t.Fatalf("open streams = %d, want 2", got)
	}

	newSecret, err := crypto.NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	newHash := crypto.HashSecret(newSecret)
	body, _ := json.Marshal(map[string]any{"secretHash": newHash, "version": 2})
	if rec := doReq(t, s, "POST", base+"/links/edit", body, owner); rec.Code != http.StatusNoContent {
		t.Fatalf("reset: %d %s", rec.Code, rec.Body.String())
	}

	// Another owner page that still has version 1 sends the very same body. It resets nothing, so it
	// must not read as a success.
	if status, code, _ := errorBody(t, doReq(t, s, "POST", base+"/links/edit", body, owner)); status != http.StatusConflict || code != "conflict" {
		t.Errorf("the same reset from another page: %d %q, want 409 conflict", status, code)
	}

	// The old join secret is dead at once; the new one works with the same role.
	if status, code, _ := errorBody(t, doReq(t, s, "GET", base, nil, oldEdit)); status != http.StatusUnauthorized || code != "unauthorized" {
		t.Errorf("old secret after the reset: %d %q, want 401 unauthorized", status, code)
	}
	rec := doReq(t, s, "GET", base, nil, bearer(newSecret))
	if rec.Code != http.StatusOK {
		t.Fatalf("new secret: %d %s", rec.Code, rec.Body.String())
	}
	var info struct {
		Role          string `json:"role"`
		FormatVersion int    `json:"formatVersion"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.Role != "edit" {
		t.Errorf("role of the new secret = %q, want edit", info.Role)
	}
	// The owner sees the new version.
	rec = doReq(t, s, "GET", base, nil, owner)
	var ownerInfo struct {
		LinkVersions struct {
			View int `json:"view"`
			Edit int `json:"edit"`
		} `json:"linkVersions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ownerInfo); err != nil {
		t.Fatal(err)
	}
	if ownerInfo.LinkVersions.Edit != 2 || ownerInfo.LinkVersions.View != 1 {
		t.Errorf("linkVersions = %+v, want view 1 edit 2", ownerInfo.LinkVersions)
	}

	// The old join link's stream ended; the view stream is untouched and still receives events.
	waitStreamClosed(t, editConn, time.Second)
	// The others learn of the reset by one room message, without the versions or the hash; the refused
	// reset sent none, so the event is the next message.
	if m := viewConn.nextEvent(t, 2*time.Second); m.event != "room" || strings.Contains(m.data, "ersion") || strings.Contains(m.data, newHash) {
		t.Errorf("message after the reset: %+v, want room without link data", m)
	}
	postBody, _ := json.Marshal(map[string]any{"id": newEventID(t), "blob": sealTestBlob(t, roomID)})
	if rec := doReq(t, s, "POST", base+"/events", postBody, bearer(newSecret)); rec.Code != http.StatusCreated {
		t.Fatalf("post event: %d %s", rec.Code, rec.Body.String())
	}
	if env := envOf(t, viewConn.nextEvent(t, 2*time.Second)); env.Seq != 1 {
		t.Errorf("view stream seq = %d, want 1", env.Seq)
	}
}

// TestReplaceLinkErrors covers every refusal of POST /rooms/{id}/links/{role} (PROTOCOL.md §6.1).
func TestReplaceLinkErrors(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newRoomWithLinkVersion(t, s, 1)
	base := "/api/v1/rooms/" + roomID
	owner := bearer(secrets[store.RoleOwner])

	cases := []struct {
		name   string
		path   string
		auth   string
		body   string
		status int
		code   string
	}{
		{"view secret", base + "/links/edit", bearer(secrets[store.RoleView]), `{"secretHash":"` + hashOf(t) + `","version":2}`, 403, "forbidden"},
		{"join secret", base + "/links/edit", bearer(secrets[store.RoleEdit]), `{"secretHash":"` + hashOf(t) + `","version":2}`, 403, "forbidden"},
		{"owner link", base + "/links/owner", owner, `{"secretHash":"` + hashOf(t) + `","version":2}`, 400, "bad_request"},
		{"unknown role", base + "/links/x", owner, `{"secretHash":"` + hashOf(t) + `","version":2}`, 400, "bad_request"},
		{"short hash", base + "/links/edit", owner, `{"secretHash":"abc","version":2}`, 400, "bad_request"},
		{"upper-case hash", base + "/links/edit", owner, `{"secretHash":"ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789","version":2}`, 400, "bad_request"},
		{"non-hex hash", base + "/links/edit", owner, `{"secretHash":"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz","version":2}`, 400, "bad_request"},
		{"version 0", base + "/links/edit", owner, `{"secretHash":"` + hashOf(t) + `","version":0}`, 400, "bad_request"},
		{"version too high", base + "/links/edit", owner, `{"secretHash":"` + hashOf(t) + `","version":1000001}`, 400, "bad_request"},
		{"the stored version again", base + "/links/edit", owner, `{"secretHash":"` + hashOf(t) + `","version":1}`, 409, "conflict"},
		{"two versions ahead", base + "/links/edit", owner, `{"secretHash":"` + hashOf(t) + `","version":3}`, 409, "conflict"},
		{"an unknown field", base + "/links/edit", owner, `{"secretHash":"` + hashOf(t) + `","version":2,"role":"view"}`, 400, "bad_request"},
		{"the owner's own hash", base + "/links/view", owner, `{"secretHash":"` + crypto.HashSecret(secrets[store.RoleOwner]) + `","version":2}`, 409, "conflict"},
	}
	for _, c := range cases {
		rec := doReq(t, s, "POST", c.path, []byte(c.body), c.auth)
		status, code, _ := errorBody(t, rec)
		if status != c.status || code != c.code {
			t.Errorf("%s: %d %q, want %d %q", c.name, status, code, c.status, c.code)
		}
	}

	// An unknown room is a 404, and nothing was reset by any of the calls above.
	if status, code, _ := errorBody(t, doReq(t, s, "POST", "/api/v1/rooms/AQIDBAUGBwgJCgsMDQ4PEA/links/edit",
		[]byte(`{"secretHash":"`+hashOf(t)+`","version":1}`), owner)); status != 404 || code != "room_not_found" {
		t.Errorf("unknown room: %d %q, want 404 room_not_found", status, code)
	}
	rec := doReq(t, s, "GET", base, nil, owner)
	var info struct {
		LinkVersions struct {
			View int `json:"view"`
			Edit int `json:"edit"`
		} `json:"linkVersions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.LinkVersions.Edit != 1 || info.LinkVersions.View != 1 {
		t.Errorf("linkVersions after the refused calls = %+v, want view 1 edit 1", info.LinkVersions)
	}
	// The old join secret still works, because no reset happened.
	if rec := doReq(t, s, "GET", base, nil, bearer(secrets[store.RoleEdit])); rec.Code != http.StatusOK {
		t.Errorf("old join secret after refused resets: %d", rec.Code)
	}
}
