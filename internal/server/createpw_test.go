package server

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

func TestCheckCreatePassword(t *testing.T) {
	const nfc = "caf\u00e9-пароль-🔑"  // é as one code point
	const nfd = "cafe\u0301-пароль-🔑" // e + combining acute: the same letters, other bytes
	cases := []struct {
		name       string
		configured string
		given      string
		wantOK     bool
		wantMsg    string
	}{
		{"not configured, empty", "", "", true, ""},
		{"not configured, any value", "", "anything", true, ""},
		{"configured, empty", "letmein", "", false, createPasswordMissing},
		{"wrong", "letmein", "letmeout", false, createPasswordWrong},
		{"same length wrong", "letmein", "letmeim", false, createPasswordWrong},
		{"prefix", "letmein", "letme", false, createPasswordWrong},
		{"trailing space is not trimmed", "letmein", "letmein ", false, createPasswordWrong},
		{"right", "letmein", "letmein", true, ""},
		{"257 bytes", strings.Repeat("a", 257), strings.Repeat("a", 257), false, createPasswordWrong},
		{"256 bytes", strings.Repeat("a", 256), strings.Repeat("a", 256), true, ""},
		{"non-ASCII right", "пароль-🔑", "пароль-🔑", true, ""},
		{"NFD vs NFC", nfc, nfd, false, createPasswordWrong},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ok, msg := checkCreatePassword(c.configured, c.given)
			if ok != c.wantOK || msg != c.wantMsg {
				t.Errorf("checkCreatePassword = (%v, %q), want (%v, %q)", ok, msg, c.wantOK, c.wantMsg)
			}
		})
	}
	if createPasswordMissing != "This server needs a password to create rooms. Ask the server's operator for it." {
		t.Errorf("missing message changed: %q", createPasswordMissing)
	}
	if createPasswordWrong != "The room creation password is not correct." {
		t.Errorf("wrong message changed: %q", createPasswordWrong)
	}
}

// newPasswordServer is a test server with KANISHED_CREATE_PASSWORD set to password; its log goes
// to buf.
func newPasswordServer(t *testing.T, password string, buf *bytes.Buffer) *Server {
	t.Helper()
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = t.TempDir()
	cfg.CreatePassword = password
	log := slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return New(cfg, log, testWebFS(), st)
}

// createBody returns a valid POST /rooms body with fresh hashes and the extra fields.
func createBody(t *testing.T, extra map[string]any) []byte {
	t.Helper()
	hashes := map[string]string{}
	for _, role := range []string{"view", "edit", "owner"} {
		secret, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		hashes[role] = crypto.HashSecret(secret)
	}
	body := map[string]any{"secretHashes": hashes}
	for k, v := range extra {
		body[k] = v
	}
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCreateRoomPassword(t *testing.T) {
	const password = "letmein-пароль"
	var logBuf bytes.Buffer
	s := newPasswordServer(t, password, &logBuf)

	cases := []struct {
		name     string
		extra    map[string]any
		wantCode int
		wantErr  string
		wantMsg  string
	}{
		{"no field", nil, 403, "create_password_required", createPasswordMissing},
		{"empty field", map[string]any{"createPassword": ""}, 403, "create_password_required", createPasswordMissing},
		{"wrong", map[string]any{"createPassword": "letmein"}, 403, "create_password_required", createPasswordWrong},
		{"right", map[string]any{"createPassword": password}, 201, "", ""},
		{"right with linkVersion", map[string]any{"createPassword": password, "linkVersion": 1}, 201, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := doReq(t, s, "POST", "/api/v1/rooms", createBody(t, c.extra), "")
			if c.wantCode == 201 {
				if rec.Code != 201 {
					t.Fatalf("status = %d, body %s", rec.Code, rec.Body.String())
				}
			} else {
				code, errCode, msg := errorBody(t, rec)
				if code != c.wantCode || errCode != c.wantErr || msg != c.wantMsg {
					t.Errorf("got %d %s %q, want %d %s %q", code, errCode, msg, c.wantCode, c.wantErr, c.wantMsg)
				}
			}
			if strings.Contains(rec.Body.String(), "letmein") || strings.Contains(rec.Body.String(), "пароль") {
				t.Errorf("response body holds the password: %s", rec.Body.String())
			}
		})
	}

	// The password check comes before every other check: a wrong password with a broken body
	// still answers 403, not 400.
	rec := doReq(t, s, "POST", "/api/v1/rooms", []byte(`{"secretHashes":{},"createPassword":"nope"}`), "")
	if code, errCode, _ := errorBody(t, rec); code != 403 || errCode != "create_password_required" {
		t.Errorf("wrong password with bad hashes: %d %s, want 403 create_password_required", code, errCode)
	}
	// An unknown extra field is still refused, while createPassword is accepted.
	rec = doReq(t, s, "POST", "/api/v1/rooms", createBody(t, map[string]any{"createPassword": password, "x": 1}), "")
	if code, errCode, _ := errorBody(t, rec); code != 400 || errCode != "bad_request" {
		t.Errorf("unknown field: %d %s, want 400 bad_request", code, errCode)
	}

	for _, part := range []string{"letmein", "пароль", password} {
		if strings.Contains(logBuf.String(), part) {
			t.Errorf("log holds %q:\n%s", part, logBuf.String())
		}
	}
	if !strings.Contains(logBuf.String(), `"status":403`) {
		t.Errorf("log has no 403 request line, so the leak check proves nothing:\n%s", logBuf.String())
	}
}

// TestCreateRoomPasswordNotConfigured: without a configured password a sent createPassword is
// ignored and the room is created.
func TestCreateRoomPasswordNotConfigured(t *testing.T) {
	s := newPasswordServer(t, "", &bytes.Buffer{})
	for _, extra := range []map[string]any{nil, {"createPassword": "anything"}, {"createPassword": ""}} {
		rec := doReq(t, s, "POST", "/api/v1/rooms", createBody(t, extra), "")
		if rec.Code != 201 {
			t.Errorf("extra %v: status = %d, body %s", extra, rec.Code, rec.Body.String())
		}
	}
}

// TestOtherEndpointsIgnorePassword: with a password configured, every room request but creation
// needs only the link.
func TestOtherEndpointsIgnorePassword(t *testing.T) {
	const password = "letmein"
	s := newPasswordServer(t, password, &bytes.Buffer{})
	// newTestRoom cannot be used (it sends no password), so create the room with known secrets.
	secrets := map[string][]byte{}
	hashes := map[string]string{}
	for _, role := range []string{"view", "edit", "owner"} {
		secret, _ := crypto.NewSecret()
		secrets[role] = secret
		hashes[role] = crypto.HashSecret(secret)
	}
	body, _ := json.Marshal(map[string]any{"secretHashes": hashes, "createPassword": password})
	rec := doReq(t, s, "POST", "/api/v1/rooms", body, "")
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		RoomID string `json:"roomId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"view", "edit", "owner"} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+resp.RoomID, nil, bearer(secrets[role]))
		if rec.Code != http.StatusOK {
			t.Errorf("%s: room info status %d, body %s", role, rec.Code, rec.Body.String())
		}
	}
	rec = doReq(t, s, "GET", "/api/v1/rooms/"+resp.RoomID+"/events?after=0", nil, bearer(secrets["edit"]))
	if rec.Code != http.StatusOK {
		t.Errorf("events: status %d, body %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, s, "POST", "/api/v1/rooms/"+resp.RoomID+"/events",
		[]byte(`{"id":"`+strings.Repeat("A", 22)+`","blob":"`+sealTestBlob(t, resp.RoomID)+`"}`), bearer(secrets["edit"]))
	if rec.Code != http.StatusCreated {
		t.Errorf("post event: status %d, body %s", rec.Code, rec.Body.String())
	}
}
