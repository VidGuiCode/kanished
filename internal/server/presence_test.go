package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/store"
)

// presenceBlob builds a format-valid encrypted presence blob (version byte 0x01) of n decoded
// bytes.
func presenceBlob(n int) string {
	raw := make([]byte, n)
	raw[0] = 0x01
	for i := 1; i < n; i++ {
		raw[i] = 0xAB
	}
	return crypto.B64U(raw)
}

// postPresence posts a presence body over HTTP and returns the response.
func postPresence(t *testing.T, tsURL, roomID, auth, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, tsURL+"/api/v1/rooms/"+roomID+"/presence", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestPresenceRelayed(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	blob := presenceBlob(29)

	_, c1 := openStream(t, ts, roomID, secrets[store.RoleView], "0")
	_, c2 := openStream(t, ts, roomID, secrets[store.RoleEdit], "0")

	// The edit link posts presence → 204.
	resp := postPresence(t, ts.URL, roomID, bearer(secrets[store.RoleEdit]), `{"blob":"`+blob+`"}`)
	if resp.StatusCode != http.StatusNoContent {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("presence post: status %d, want 204; body %s", resp.StatusCode, b)
	}
	_ = resp.Body.Close()

	// Both open streams receive event: presence with the poster's actor and the blob.
	for i, c := range []*sseConn{c1, c2} {
		m := c.nextEvent(t, 2*time.Second)
		if m.event != "presence" {
			t.Fatalf("stream %d: event = %q, want presence", i, m.event)
		}
		var got struct {
			Actor string `json:"actor"`
			Blob  string `json:"blob"`
		}
		if err := json.Unmarshal([]byte(m.data), &got); err != nil {
			t.Fatalf("stream %d: presence data %q: %v", i, m.data, err)
		}
		if got.Actor != "link:edit" {
			t.Errorf("stream %d: actor = %q, want link:edit", i, got.Actor)
		}
		if got.Blob != blob {
			t.Errorf("stream %d: blob mismatch", i)
		}
	}

	// Presence is never stored: GET /events over the live server still shows lastSeq 0.
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/rooms/"+roomID+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer(secrets[store.RoleView]))
	evResp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = evResp.Body.Close() }()
	var le listEventsResponse
	if err := json.NewDecoder(evResp.Body).Decode(&le); err != nil {
		t.Fatal(err)
	}
	if le.LastSeq != 0 || len(le.Events) != 0 {
		t.Errorf("GET /events after presence: lastSeq %d events %d, want 0 and none (presence is not stored)", le.LastSeq, len(le.Events))
	}
}

func TestPresenceViewRoleAllowed(t *testing.T) {
	_, ts, roomID, secrets := newStreamTestServer(t)
	resp := postPresence(t, ts.URL, roomID, bearer(secrets[store.RoleView]), `{"blob":"`+presenceBlob(29)+`"}`)
	if resp.StatusCode != http.StatusNoContent {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("view presence: status %d, want 204; body %s", resp.StatusCode, b)
	}
	_ = resp.Body.Close()
}

func TestPresenceValidation(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	roomID, secrets := newTestRoom(t, s)
	view := bearer(secrets[store.RoleView])

	valid := `{"blob":"` + presenceBlob(29) + `"}`
	cases := []struct {
		name   string
		body   string
		auth   string
		status int
		code   string
	}{
		{"body over 2 KiB", `{"blob":"` + strings.Repeat("A", 2100) + `"}`, view, http.StatusRequestEntityTooLarge, "payload_too_large"},
		{"blob of 1025 chars", `{"blob":"` + strings.Repeat("A", 1025) + `"}`, view, http.StatusRequestEntityTooLarge, "payload_too_large"},
		{"missing blob", `{}`, view, http.StatusBadRequest, "bad_request"},
		{"empty blob", `{"blob":""}`, view, http.StatusBadRequest, "bad_request"},
		{"unknown field", `{"blob":"` + presenceBlob(29) + `","x":1}`, view, http.StatusBadRequest, "bad_request"},
		{"not base64url", `{"blob":"!!"}`, view, http.StatusBadRequest, "bad_request"},
		{"1-byte blob", `{"blob":"` + crypto.B64U([]byte{0x01}) + `"}`, view, http.StatusBadRequest, "bad_request"},
		{"28-byte blob", `{"blob":"` + presenceBlob(28) + `"}`, view, http.StatusBadRequest, "bad_request"},
		{"version byte 0x02", `{"blob":"` + crypto.B64U([]byte{0x02, 1, 2, 3}) + `"}`, view, http.StatusBadRequest, "bad_request"},
		{"no auth", valid, "", http.StatusUnauthorized, "unauthorized"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := doReq(t, s, http.MethodPost, "/api/v1/rooms/"+roomID+"/presence", []byte(c.body), c.auth)
			status, code, _ := errorBody(t, rec)
			if status != c.status || code != c.code {
				t.Errorf("status %d code %q, want %d %q; body %s", status, code, c.status, c.code, rec.Body.String())
			}
		})
	}
	// A valid blob with the view secret → 204 with an empty body.
	rec := doReq(t, s, http.MethodPost, "/api/v1/rooms/"+roomID+"/presence", []byte(valid), view)
	if rec.Code != http.StatusNoContent {
		t.Errorf("valid: status %d, want 204; body %s", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Errorf("valid: 204 must have an empty body, got %q", rec.Body.String())
	}
}
