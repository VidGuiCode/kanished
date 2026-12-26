package server

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/store"
)

// lateBody is a request body that arrives late: before its first byte is read, which is after the
// request was authenticated, it runs before once.
type lateBody struct {
	io.Reader
	before func()
	once   sync.Once
}

func (b *lateBody) Read(p []byte) (int, error) {
	b.once.Do(b.before)
	return b.Reader.Read(p)
}

// lateReq is doReq with a body that arrives only after before ran.
func lateReq(s *Server, method, path string, body []byte, auth string, before func()) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, &lateBody{Reader: bytes.NewReader(body), before: before})
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+auth)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

// tokenBody returns a POST /tokens body for a local edit token.
func tokenBody(t *testing.T) []byte {
	t.Helper()
	return []byte(fmt.Sprintf(`{"secretHash":%q,"kind":"local","rights":"edit","nameBlob":%q}`, hashOf(t), testNameBlob))
}

// TestWriteRechecksCredential: a write whose body arrives after its credential was replaced or
// revoked is refused and changes nothing, although the credential was valid when the request
// started.
func TestWriteRechecksCredential(t *testing.T) {
	type room struct {
		id    string
		owner string
		edit  []byte // the join link's secret
		token string // an edit token's secret
		tokID string
	}
	reset := func(t *testing.T, s *Server, r room) {
		body := []byte(fmt.Sprintf(`{"secretHash":%q,"version":1}`, hashOf(t)))
		if rec := doReq(t, s, "POST", "/api/v1/rooms/"+r.id+"/links/edit", body, r.owner); rec.Code != http.StatusNoContent {
			t.Errorf("reset: %d %s", rec.Code, rec.Body.String())
		}
	}
	revoke := func(t *testing.T, s *Server, r room) {
		if rec := doReq(t, s, "DELETE", "/api/v1/rooms/"+r.id+"/tokens/"+r.tokID, nil, r.owner); rec.Code != http.StatusNoContent {
			t.Errorf("revoke: %d %s", rec.Code, rec.Body.String())
		}
	}
	link := func(r room) string { return bearer(r.edit) }
	token := func(r room) string { return r.token }
	event := func(t *testing.T, id string) []byte { return eventBody(t, id, eventIDB) }
	batch := func(t *testing.T, id string) []byte {
		return batchBody(testEvent(t, id, eventIDA), testEvent(t, id, eventIDB))
	}
	snapshot := func(t *testing.T, id string) []byte {
		return []byte(fmt.Sprintf(`{"upToSeq":1,"blob":%q,"formatVersion":%d}`, sealTestBlob(t, id), events.FormatVersion))
	}
	cases := []struct {
		name, method, path string
		auth               func(room) string
		body               func(t *testing.T, id string) []byte
		before             func(*testing.T, *Server, room)
		tokens             int  // active tokens afterwards
		full               bool // the server's storage is full: the event path that writes nothing
	}{
		{"create token, link reset", "POST", "/tokens", link, func(t *testing.T, _ string) []byte { return tokenBody(t) }, reset, 1, false},
		{"event, link reset", "POST", "/events", link, event, reset, 1, false},
		{"event, token revoked", "POST", "/events", token, event, revoke, 0, false},
		{"batch, link reset", "POST", "/events/batch", link, batch, reset, 1, false},
		{"batch, token revoked", "POST", "/events/batch", token, batch, revoke, 0, false},
		{"snapshot, link reset", "PUT", "/snapshot", link, snapshot, reset, 1, false},
		{"snapshot, token revoked", "PUT", "/snapshot", token, snapshot, revoke, 0, false},
		{"repeated event on full storage, link reset", "POST", "/events", link,
			func(t *testing.T, id string) []byte { return eventBody(t, id, eventIDA) }, reset, 1, true},
		{"repeated batch on full storage, link reset", "POST", "/events/batch", link,
			func(t *testing.T, id string) []byte { return batchBody(testEvent(t, id, eventIDA)) }, reset, 1, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, clock := newCapServer(t, 500, config.Default().MaxTotalStorage)
			id, secrets := newTestRoom(t, s)
			r := room{id: id, owner: bearer(secrets[store.RoleOwner]), edit: secrets[store.RoleEdit]}
			tokID, tokSecret := mustToken(t, s, id, r.edit, "local", "edit")
			r.tokID, r.token = tokID, bearer(tokSecret)
			base := "/api/v1/rooms/" + id
			if rec := doReq(t, s, "POST", base+"/events", eventBody(t, id, eventIDA), bearer(r.edit)); rec.Code != http.StatusCreated {
				t.Fatalf("first event: %d", rec.Code)
			}
			if c.full {
				fillStorage(s, clock)
			}
			rec := lateReq(s, c.method, base+c.path, c.body(t, id), c.auth(r), func() { c.before(t, s, r) })
			if status, code, _ := errorBody(t, rec); status != http.StatusUnauthorized || code != "unauthorized" {
				t.Errorf("late %s: %d %q, want 401 unauthorized", c.path, status, code)
			}
			m, err := s.st.Room(t.Context(), id)
			if err != nil {
				t.Fatal(err)
			}
			if m.LastSeq != 1 {
				t.Errorf("lastSeq = %d, want 1: the late event was stored", m.LastSeq)
			}
			if _, err := s.st.Snapshot(t.Context(), id, 0); !errors.Is(err, store.ErrNoSnapshot) {
				t.Errorf("snapshot after the late PUT: %v, want none", err)
			}
			if got := len(listTokens(t, s, id, secrets[store.RoleOwner])); got != c.tokens {
				t.Errorf("active tokens = %d, want %d", got, c.tokens)
			}
		})
	}
}
