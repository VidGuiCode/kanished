package server

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// TestNoPlaintextOnDisk (P1-13, PRD §5 criterion 4): a room is created over HTTP, ≥ 20 events whose
// plaintext all contains a unique marker are posted, and a snapshot of the resulting state is PUT.
// After closing the server and the store, no file in the data dir and no log line may contain the
// marker, the room name, the raw or base64url room key, or any raw or base64url access secret —
// while some file must contain a posted blob and a secret hash, so an empty directory cannot pass.
func TestNoPlaintextOnDisk(t *testing.T) {
	dir := t.TempDir()
	var logBuf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&logBuf, nil))
	st, err := store.Open(dir, log)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	useTestLimits(&cfg)
	cfg.DataDir = dir
	srv := httptest.NewServer(New(cfg, log, fstest.MapFS{}, st).Handler())
	defer srv.Close()
	defer func() { _ = st.Close() }()

	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	mark := "PLAINTEXT-CANARY-" + hex.EncodeToString(raw)
	roomName := "Room " + mark
	memberName := "Ana " + mark
	cardDesc := "Grüße " + mark // non-ASCII plaintext too

	key, err := crypto.NewKey()
	if err != nil {
		t.Fatal(err)
	}
	secrets := map[store.Role][]byte{}
	hashes := map[string]string{}
	for _, role := range []store.Role{store.RoleView, store.RoleEdit, store.RoleOwner} {
		s, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		secrets[role] = s
		hashes[string(role)] = crypto.HashSecret(s)
	}

	do := func(method, path string, body []byte, auth string) (int, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			rdr = bytes.NewReader(body)
		}
		req, err := http.NewRequest(method, srv.URL+path, rdr)
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		b, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return res.StatusCode, b
	}

	// Create the room.
	createBody, _ := json.Marshal(map[string]any{"secretHashes": hashes})
	code, resp := do("POST", "/api/v1/rooms", createBody, "")
	if code != http.StatusCreated {
		t.Fatalf("create room: %d %s", code, resp)
	}
	var created struct {
		RoomID string `json:"roomId"`
	}
	if err := json.Unmarshal(resp, &created); err != nil {
		t.Fatal(err)
	}
	roomID := created.RoomID
	editAuth := crypto.B64U(secrets[store.RoleEdit])

	h := hex.EncodeToString(raw)
	memberID := "m" + h[:10] // ids are exactly 11 base64url chars
	colTodo := "colA" + h[:7]
	colDoing := "colB" + h[:7]
	colDone := "colC" + h[:7]
	cardIDs := []string{}
	for i := 0; i < 5; i++ {
		cardIDs = append(cardIDs, fmt.Sprintf("card%07d", i+1)) // exactly 11 chars
	}

	state := events.NewState(events.Limits{MaxCardsPerRoom: 1000, MaxColumnsPerBoard: 20})
	blobs := []string{}
	var lastSeq int64

	post := func(p events.Payload) {
		t.Helper()
		blob, err := events.Encrypt(key, roomID, p)
		if err != nil {
			t.Fatal(err)
		}
		blobs = append(blobs, blob)
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(map[string]any{"id": id, "blob": blob})
		code, resp := do("POST", "/api/v1/rooms/"+roomID+"/events", body, editAuth)
		if code != http.StatusCreated {
			t.Fatalf("post event %s: %d %s", p.Type, code, resp)
		}
		var pr struct {
			Seq int64 `json:"seq"`
		}
		if err := json.Unmarshal(resp, &pr); err != nil {
			t.Fatal(err)
		}
		lastSeq = pr.Seq
		env := events.Envelope{Seq: pr.Seq, ID: id, Actor: "link:owner", TS: 1000 + pr.Seq, Blob: blob}
		state.Apply(env, p)
	}

	data := func(v any) json.RawMessage {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	payload := func(typ, by string, d any) events.Payload {
		return events.Payload{V: 1, Type: typ, By: by, At: 1795770000000, Data: data(d)}
	}

	// ≥ 20 events, every string containing the marker.
	post(payload(events.TypeRoomCreated, memberID, map[string]any{
		"name": roomName,
		"columns": []map[string]any{
			{"columnId": colTodo, "title": "Todo " + mark, "done": false},
			{"columnId": colDoing, "title": "Doing " + mark, "done": false},
			{"columnId": colDone, "title": "Done " + mark, "done": true},
		},
	}))
	post(payload(events.TypeMemberJoined, memberID, map[string]any{"memberId": memberID, "name": memberName, "kind": "human"}))
	for i, cardID := range cardIDs {
		post(payload(events.TypeCardCreated, memberID, map[string]any{
			"cardId": cardID, "columnId": colTodo, "title": fmt.Sprintf("Card %d %s", i+1, mark), "after": nil,
		}))
	}
	for _, cardID := range cardIDs {
		post(payload(events.TypeCardUpdated, memberID, map[string]any{"cardId": cardID, "description": cardDesc}))
	}
	for _, cardID := range cardIDs[2:] {
		post(payload(events.TypeCardUpdated, memberID, map[string]any{"cardId": cardID, "title": "Again " + mark}))
	}
	post(payload(events.TypeCardMoved, memberID, map[string]any{"cardId": cardIDs[0], "columnId": colDoing, "after": nil}))
	post(payload(events.TypeColumnRenamed, memberID, map[string]any{"columnId": colDoing, "title": "Doing2 " + mark}))
	post(payload(events.TypeRoomRenamed, memberID, map[string]any{"name": "Renamed " + mark}))
	post(payload(events.TypeMemberRenamed, memberID, map[string]any{"memberId": memberID, "name": "Bo " + mark}))
	post(payload(events.TypeCardArchived, memberID, map[string]any{"cardId": cardIDs[1]}))
	if lastSeq < 20 {
		t.Fatalf("only %d events posted, want >= 20", lastSeq)
	}

	// PUT a snapshot of the state (sealed with purpose snapshot, like the client).
	canonical, err := state.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	snapBlob, err := crypto.Seal(key, roomID, crypto.PurposeSnapshot, canonical)
	if err != nil {
		t.Fatal(err)
	}
	snapBody, _ := json.Marshal(map[string]any{"upToSeq": lastSeq, "blob": snapBlob})
	if code, resp := do("PUT", "/api/v1/rooms/"+roomID+"/snapshot", snapBody, editAuth); code != http.StatusNoContent {
		t.Fatalf("put snapshot: %d %s", code, resp)
	}

	srv.Close()
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Forbidden in every file of the data dir and in the log.
	forbidden := []string{mark, roomName, cardDesc, string(key[:]), crypto.B64U(key[:])}
	for _, s := range secrets {
		forbidden = append(forbidden, string(s), crypto.B64U(s))
	}

	// Walk the data dir (the room .db and any -wal/-shm).
	var files []string
	err = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatal("no files in the data dir — the test would pass vacuously")
	}
	foundBlob := false
	foundHash := false
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		text := string(b)
		for _, needle := range forbidden {
			if strings.Contains(text, needle) {
				t.Errorf("file %s contains forbidden plaintext (%s…)", filepath.Base(f), needle[:min(len(needle), 24)])
			}
		}
		if strings.Contains(text, blobs[0]) {
			foundBlob = true
		}
		if strings.Contains(text, hashes[string(store.RoleEdit)]) {
			foundHash = true
		}
	}
	if !foundBlob {
		t.Error("no file contains a posted event blob — the scan looks in the wrong place")
	}
	if !foundHash {
		t.Error("no file contains a secret hash — the scan looks in the wrong place")
	}

	// The log must contain none of the forbidden strings and none of the blobs.
	logText := logBuf.String()
	for _, needle := range forbidden {
		if strings.Contains(logText, needle) {
			t.Errorf("server log contains forbidden plaintext (%s…)", needle[:min(len(needle), 24)])
		}
	}
	for _, blob := range blobs {
		if strings.Contains(logText, blob) {
			t.Error("server log contains an event blob")
		}
	}
}
