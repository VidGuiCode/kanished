package server

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// roomFiles returns the files of a room in the data folder.
func roomFiles(t *testing.T, s *Server, roomID string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(s.cfg.DataDir, "rooms", roomID+"*"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestDeleteRoom(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	other, otherSecrets := newTestRoom(t, s)
	owner := bearer(secrets[store.RoleOwner])
	token := func(kind, rights string) string {
		_, secret := mustToken(t, s, roomID, secrets[store.RoleOwner], kind, rights)
		return bearer(secret)
	}
	const onlyOwner = "Only the owner link can burn this room."
	for _, c := range []struct {
		name, room, auth, body string
		status                 int
		code, message          string
	}{
		{"no credential", roomID, "", "", 401, "unauthorized", ""},
		{"the owner of another room", roomID, bearer(otherSecrets[store.RoleOwner]), "", 401, "unauthorized", ""},
		{"view link", roomID, bearer(secrets[store.RoleView]), "", 403, "forbidden", onlyOwner},
		{"edit link", roomID, bearer(secrets[store.RoleEdit]), "", 403, "forbidden", onlyOwner},
		{"read token", roomID, token("local", "read"), "", 403, "forbidden", onlyOwner},
		{"edit token", roomID, token("local", "edit"), "", 403, "forbidden", onlyOwner},
		{"web token", roomID, token("web", "edit"), "", 403, "forbidden", ""},
		{"unknown room", "AAAAAAAAAAAAAAAAAAAAAA", owner, "", 404, "room_not_found", ""},
		{"no room id", "x", owner, "", 404, "room_not_found", ""},
		{"owner, with a body that nobody reads", roomID, owner, "{not json", 204, "", ""},
		{"owner, again", roomID, owner, "", 404, "room_not_found", ""},
	} {
		before := len(roomFiles(t, s, roomID))
		rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+c.room, []byte(c.body), c.auth)
		if c.status == 204 {
			if rec.Code != 204 || rec.Body.Len() != 0 {
				t.Errorf("%s: %d %q", c.name, rec.Code, rec.Body)
			}
			if left := roomFiles(t, s, roomID); before == 0 || len(left) != 0 {
				t.Errorf("%s: %d files before, left %v", c.name, before, left)
			}
			continue
		}
		if msg := wantError(t, c.name, rec, c.status, c.code); c.message != "" && msg != c.message {
			t.Errorf("%s: %q", c.name, msg)
		}
		if after := len(roomFiles(t, s, roomID)); after != before {
			t.Errorf("%s: %d files, want %d", c.name, after, before)
		}
	}
	if rec := doReq(t, s, "GET", "/api/v1/rooms/"+other, nil, bearer(otherSecrets[store.RoleView])); rec.Code != 200 {
		t.Errorf("the other room: %d", rec.Code)
	}
}

// TestDeleteRoomIfLastSeq: with the last event that the browser knows, a room with a newer one stays.
func TestDeleteRoomIfLastSeq(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	owner := bearer(secrets[store.RoleOwner])
	base := "/api/v1/rooms/" + roomID
	for range 2 {
		event := `{"id":"` + newEventID(t) + `","blob":"` + sealTestBlob(t, roomID) + `"}`
		if rec := doReq(t, s, "POST", base+"/events", []byte(event), owner); rec.Code != 201 {
			t.Fatalf("event: %d %s", rec.Code, rec.Body)
		}
	}
	for _, c := range []struct {
		value, auth string
		status      int
		code        string
	}{
		{"", owner, 400, "bad_request"},
		{"-1", owner, 400, "bad_request"},
		{"x", owner, 400, "bad_request"},
		{"1.5", owner, 400, "bad_request"},
		{"9223372036854775808", owner, 400, "bad_request"},
		{"2", bearer(secrets[store.RoleEdit]), 403, "forbidden"},
		{"0", owner, 409, "conflict"},
		{"1", owner, 409, "conflict"},
	} {
		wantError(t, "ifLastSeq="+c.value, doReq(t, s, "DELETE", base+"?ifLastSeq="+c.value, nil, c.auth), c.status, c.code)
		if rec := doReq(t, s, "GET", base+"/events", nil, owner); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"lastSeq":2`) {
			t.Errorf("ifLastSeq=%s: the room afterwards: %d", c.value, rec.Code)
		}
	}
	if rec := doReq(t, s, "DELETE", base+"?ifLastSeq=2", nil, owner); rec.Code != 204 || rec.Body.Len() != 0 {
		t.Errorf("the newest event: %d %q", rec.Code, rec.Body)
	}
	if left := roomFiles(t, s, roomID); len(left) != 0 {
		t.Errorf("files left: %v", left)
	}
	wantError(t, "again", doReq(t, s, "DELETE", base+"?ifLastSeq=2", nil, owner), 404, "room_not_found")
}

// TestDeleteRoomFilesRemain: the answer says that the room is gone and its file is not. The room is gone for
// everybody all the same, and its streams end.
func TestDeleteRoomFilesRemain(t *testing.T) {
	s, ts, roomID, secrets := newStreamTestServer(t)
	_, c := openStream(t, ts, roomID, secrets[store.RoleView], "")
	select { // after its first message the stream reads no more of the room, so the burn deletes the files itself
	case <-c.opening:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream did not open")
	}
	stays := filepath.Join(s.cfg.DataDir, "rooms", roomID+".db-journal")
	if err := os.MkdirAll(filepath.Join(stays, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	owner := bearer(secrets[store.RoleOwner])
	msg := wantError(t, "burn", doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID, nil, owner), 500, "files_remain")
	if !strings.HasPrefix(msg, "The room is gone for everybody") {
		t.Errorf("message %q", msg)
	}
	c.wantBurned(t)
	wantError(t, "the room", doReq(t, s, "GET", "/api/v1/rooms/"+roomID, nil, owner), 404, "room_not_found")
	wantError(t, "burn again", doReq(t, s, "DELETE", "/api/v1/rooms/"+roomID, nil, owner), 404, "room_not_found")
}

// TestDeleteRoomThenEveryEndpoint404: no former link and no former token opens anything of the room.
func TestDeleteRoomThenEveryEndpoint404(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	credentials := map[string][]byte{}
	for role, secret := range secrets {
		credentials[string(role)] = secret
	}
	var tokenID string
	tokenID, credentials["edit token"] = mustToken(t, s, roomID, secrets[store.RoleOwner], "local", "edit")
	_, credentials["read token"] = mustToken(t, s, roomID, secrets[store.RoleEdit], "local", "read")
	_, credentials["web token"] = mustToken(t, s, roomID, secrets[store.RoleOwner], "web", "edit")
	base := "/api/v1/rooms/" + roomID
	if rec := doReq(t, s, "DELETE", base, nil, bearer(secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("burn: %d", rec.Code)
	}
	event := `{"id":"` + newEventID(t) + `","blob":"` + sealTestBlob(t, roomID) + `"}`
	for name, secret := range credentials {
		for _, r := range [][3]string{
			{"GET", ""}, {"PATCH", "", `{"inactivityDays":7}`}, {"DELETE", ""},
			{"GET", "/events"}, {"POST", "/events", event}, {"POST", "/events/batch", `{"events":[` + event + `]}`},
			{"GET", "/snapshot"}, {"PUT", "/snapshot", `{"upToSeq":1,"blob":"` + sealTestBlob(t, roomID) + `"}`},
			{"GET", "/stream"}, {"POST", "/presence", `{"blob":"` + sealTestBlob(t, roomID) + `"}`},
			{"POST", "/links/edit", `{"secretHash":"` + crypto.HashSecret(secret) + `","version":2}`},
			{"GET", "/tokens"}, {"POST", "/tokens", `{"secretHash":"` + strings.Repeat("a", 64) + `","kind":"local","rights":"read","nameBlob":"AQxx"}`},
			{"PATCH", "/tokens/" + tokenID, `{"rights":"read"}`}, {"DELETE", "/tokens/" + tokenID},
		} {
			wantError(t, name+" "+r[0]+" "+r[1], doReq(t, s, r[0], base+r[1], []byte(r[2]), bearer(secret)), 404, "room_not_found")
		}
	}
	if left := roomFiles(t, s, roomID); len(left) != 0 {
		t.Errorf("a request brought files back: %v", left)
	}
}

// TestDeleteRoomMCP: an AI app that had the board hears that it is closed, its other boards stay open, and the
// former token of the board opens nothing.
func TestDeleteRoomMCP(t *testing.T) {
	s, _ := newRecordServer(t, io.Discard, nil)
	burned, open := newWebBoard(t, s, "edit"), newWebBoard(t, s, "edit")
	cs := connectApp(t, s, burned, open).session(t, newHTTP(t, s))
	args := map[string]any{"board": burned.entry.RoomID}
	if text, failed := callTool(t, cs, "get_board", args); failed {
		t.Fatalf("before: %q", text)
	}
	if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+burned.entry.RoomID, nil, bearer(burned.secrets[store.RoleOwner])); rec.Code != 204 {
		t.Fatalf("burn: %d", rec.Code)
	}
	for _, tool := range []string{"get_board", "create_card"} {
		if tool == "create_card" {
			args["title"], args["column"] = "Too late", "To do"
		}
		if text, failed := callTool(t, cs, tool, args); !failed || text != "The board "+webName+" is not open to this AI app any more." {
			t.Errorf("%s: %v %q", tool, failed, text)
		}
	}
	if text, failed := callTool(t, cs, "get_board", map[string]any{"board": open.entry.RoomID}); failed {
		t.Errorf("the other board: %q", text)
	}
	former := crypto.Token{Kind: "web", URL: "http://localhost", RoomID: burned.entry.RoomID, TokenID: burned.entry.TokenID, Secret: burned.entry.Secret, Key: burned.entry.Key}
	for _, auth := range []string{bearer(burned.entry.Secret), former.String()} {
		rec := reqFrom(s, "POST", mcpPath, appAddress, initialize, acceptBoth, "Authorization: Bearer "+strings.TrimPrefix(auth, "Bearer "))
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("/mcp with the former web token: %d", rec.Code)
		}
	}
}
