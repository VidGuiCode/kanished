package bridge

import (
	"fmt"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/server"
	"github.com/VidGuiCode/kanished/internal/store"
)

// TestLoadLargeRoom loads a room with several megabytes of events from a real server, which ends
// every page long before the 1000 events the bridge asks for (PROTOCOL.md §6.1): the board is
// complete.
func TestLoadLargeRoom(t *testing.T) {
	cfg := config.Default()
	cfg.DataDir = t.TempDir()
	log := slog.New(slog.DiscardHandler)
	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	srv := httptest.NewServer(server.New(cfg, log, fstest.MapFS{}, st).Handler())
	t.Cleanup(srv.Close)

	tok := testToken(t, srv.URL)
	hashes := map[store.Role]string{store.RoleEdit: crypto.HashSecret(tok.Secret)}
	for _, role := range []store.Role{store.RoleView, store.RoleOwner} {
		secret, err := crypto.NewSecret()
		if err != nil {
			t.Fatal(err)
		}
		hashes[role] = crypto.HashSecret(secret)
	}
	if err := st.CreateRoom(t.Context(), testRoomID, hashes, 0, 1); err != nil {
		t.Fatal(err)
	}
	cred, err := st.Authenticate(t.Context(), testRoomID, hashes[store.RoleOwner])
	if err != nil {
		t.Fatal(err)
	}
	add := func(typ, data string) {
		t.Helper()
		blob, err := events.Encrypt(tok.Key, testRoomID, events.Payload{V: 1, Type: typ, By: "memberAna01", At: 1, Data: []byte(data)})
		if err != nil {
			t.Fatal(err)
		}
		id, err := crypto.NewID(16)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := st.AppendEvent(t.Context(), testRoomID, id, cred, blob, 1); err != nil {
			t.Fatal(err)
		}
	}
	add(events.TypeRoomCreated, `{"name":"Large","columns":[{"columnId":"colTodo0001","title":"To do","done":false}]}`)
	const cards = 60
	description := strings.Repeat("é", 20_000) // the longest a card takes; about 53 KB as a blob
	for i := range cards {
		add(events.TypeCardCreated, fmt.Sprintf(`{"cardId":"card%07d","columnId":"colTodo0001","title":"Card %d","after":null}`, i, i))
		add(events.TypeCardUpdated, fmt.Sprintf(`{"cardId":"card%07d","description":%q}`, i, description))
	}

	r, _ := newTestRoom(t, srv, tok, nil)
	state, err := r.Load(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Cards) != cards || state.LastSeq != 1+2*cards {
		t.Fatalf("loaded %d cards up to seq %d, want %d up to %d", len(state.Cards), state.LastSeq, cards, 1+2*cards)
	}
	for id, c := range state.Cards {
		if c.Description != description {
			t.Errorf("card %s has a description of %d bytes", id, len(c.Description))
		}
	}
}
