package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// TestStoreSnapshotShared checks that PUT …/snapshot and storeSnapshot (the /mcp sink's path,
// P3-11) store the same snapshot, record the same room activity and report a conflict the same
// way.
func TestStoreSnapshotShared(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	clock := time.UnixMilli(1_900_000_000_000)
	s.now = func() time.Time { return clock }

	// Two rooms with two events each: one gets its snapshot over HTTP, one through storeSnapshot.
	type room struct {
		id   string
		edit string
		view string
	}
	var rooms []room
	for range 2 {
		id, secrets := newTestRoom(t, s)
		r := room{id: id, edit: bearer(secrets[store.RoleEdit]), view: bearer(secrets[store.RoleView])}
		for range 2 {
			evID, _ := crypto.NewID(16)
			body, _ := json.Marshal(map[string]any{"id": evID, "blob": sealTestBlob(t, id)})
			if rec := doReq(t, s, "POST", "/api/v1/rooms/"+id+"/events", body, r.edit); rec.Code != 201 {
				t.Fatalf("post event: %d %s", rec.Code, rec.Body.String())
			}
		}
		rooms = append(rooms, r)
	}
	clock = clock.Add(time.Hour)
	httpRoom, sharedRoom := rooms[0], rooms[1]
	httpBlob, sharedBlob := sealTestBlob(t, httpRoom.id), sealTestBlob(t, sharedRoom.id)

	put, _ := json.Marshal(map[string]any{"upToSeq": 2, "blob": httpBlob})
	if rec := doReq(t, s, "PUT", "/api/v1/rooms/"+httpRoom.id+"/snapshot", put, httpRoom.edit); rec.Code != 204 {
		t.Fatalf("PUT snapshot: %d %s", rec.Code, rec.Body.String())
	}
	secret, err := crypto.DecodeB64U(sharedRoom.edit)
	if err != nil {
		t.Fatal(err)
	}
	cred, err := s.st.Authenticate(t.Context(), sharedRoom.id, crypto.HashSecret(secret))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.storeSnapshot(t.Context(), sharedRoom.id, cred, 2, sharedBlob); err != nil {
		t.Fatalf("storeSnapshot: %v", err)
	}

	for _, c := range []struct {
		r    room
		blob string
	}{{httpRoom, httpBlob}, {sharedRoom, sharedBlob}} {
		rec := doReq(t, s, "GET", "/api/v1/rooms/"+c.r.id+"/snapshot", nil, c.r.view)
		var snap snapshotResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
			t.Fatal(err)
		}
		if snap.UpToSeq != 2 || snap.Blob == nil || *snap.Blob != c.blob || snap.FormatVersion != events.FormatVersion {
			t.Errorf("stored snapshot: %s", rec.Body.String())
		}
		m, err := s.st.Room(t.Context(), c.r.id)
		if err != nil {
			t.Fatal(err)
		}
		if m.LastActivityAt != clock.UnixMilli() {
			t.Errorf("activity = %d, want %d", m.LastActivityAt, clock.UnixMilli())
		}
	}

	// Ahead of the log: the handler answers 409 conflict, storeSnapshot returns store.ErrConflict.
	ahead, _ := json.Marshal(map[string]any{"upToSeq": 99, "blob": httpBlob})
	rec := doReq(t, s, "PUT", "/api/v1/rooms/"+httpRoom.id+"/snapshot", ahead, httpRoom.edit)
	if code, c, _ := errorBody(t, rec); code != 409 || c != "conflict" {
		t.Errorf("ahead over HTTP: %d %s", code, c)
	}
	if err := s.storeSnapshot(t.Context(), sharedRoom.id, cred, 99, sharedBlob); !errors.Is(err, store.ErrConflict) {
		t.Errorf("ahead through storeSnapshot: %v, want store.ErrConflict", err)
	}
}
