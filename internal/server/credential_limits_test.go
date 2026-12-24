package server

import (
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/crypto"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/store"
)

func TestRouteClass(t *testing.T) {
	s, _ := configuredServer(t, config.Default())
	const free, strict, oauth = "free", "strict", "oauth"
	names := map[*limits.Limiter]string{nil: free, s.rl.ip: strict, s.rl.oauth: oauth}
	for path, want := range map[string]string{
		"/healthz": free, "/": free, "/app.js": free, "/api/v1/rooms": strict,
		"/api/v1/rooms/id/events": free, "/api/v1/rooms/id/presence": free, "/mcp": free,
		"/api/v1/ai-connection": strict, "/api/v1/my-boards": strict, "/api/v1/ai-connection/token": free, "/api/v1/my-boards/code": free,
		"/oauth/register": oauth, "/oauth/x": oauth, "/oauth/authorize": free, "/oauth": free,
		"/.well-known/oauth-authorization-server": oauth, "/.well-known/x": oauth,
	} {
		method := "POST"
		if path == "/healthz" || path == "/" || path == "/app.js" {
			method = "GET"
		}
		r := httptest.NewRequest(method, path, nil)
		for _, header := range []string{"", "Bearer garbage"} {
			if header != "" {
				r.Header.Set("Authorization", header)
			}
			if got := names[s.rl.chargedByRoute(r)]; got != want {
				t.Errorf("%s is charged as %q, want %q", path, got, want)
			}
		}
	}
}

func TestRateLimitNoHeaderBypass(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimit.N = 2
	s, _ := configuredServer(t, cfg)
	for i := range 3 {
		rec := reqFrom(s, "POST", "/api/v1/rooms", "192.0.2.1:42", "{}", "Authorization: Bearer garbage")
		if i == 2 {
			want429(t, rec)
		} else if rec.Code != 400 {
			t.Fatal(rec.Code)
		}
	}
}

func TestTenClientsOneLink(t *testing.T) {
	s, clock := configuredServer(t, config.Default())
	room, secrets := newTestRoom(t, s)
	auth := "Authorization: Bearer " + bearer(secrets[store.RoleEdit])
	blob := sealTestBlob(t, room)
	for tick := range 300 {
		for client := range 10 {
			peer := fmt.Sprintf("192.0.2.2:%d", 1000+client)
			post := func(route, body string, want int) {
				t.Helper()
				rec := reqFrom(s, "POST", "/api/v1/rooms/"+room+route, peer, body, auth)
				if rec.Code != want {
					t.Fatalf("tick %d, client %d, %s: %d", tick, client, route, rec.Code)
				}
			}
			id, err := crypto.NewID(16)
			if err != nil {
				t.Fatal(err)
			}
			post("/events", fmt.Sprintf(`{"id":%q,"blob":%q}`, id, blob), 201)
			if tick%10 == 0 {
				post("/presence", `{"blob":"`+presenceBlob(29)+`"}`, 204)
			}
		}
		clock.add(2 * time.Second)
	}
}

func TestPresenceBudget(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitPresence.N = 5
	cfg.RateLimitLink.N = 1
	cfg.RateLimitAddress.N = 1
	s, _ := configuredServer(t, cfg)
	room, secrets := newTestRoom(t, s)
	auth := bearer(secrets[store.RoleEdit])
	path := "/api/v1/rooms/" + room
	for i := range 6 {
		rec := doReq(t, s, "POST", path+"/presence", []byte(`{"blob":"`+presenceBlob(29)+`"}`), auth)
		if i == 5 {
			want429(t, rec)
		} else if rec.Code != 204 {
			t.Fatal(rec.Code)
		}
	}
	id, err := crypto.NewID(16)
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(fmt.Sprintf(`{"id":%q,"blob":%q}`, id, sealTestBlob(t, room)))
	if rec := doReq(t, s, "POST", path+"/events", body, auth); rec.Code != 201 {
		t.Fatal(rec.Code)
	}
	want429(t, doReq(t, s, "GET", path, nil, auth))
}

func TestAddressBudget(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitAddress.N = 10
	s, _ := configuredServer(t, cfg)
	for room := range 2 {
		id, secrets := newTestRoom(t, s)
		for i := range 6 {
			rec := doReq(t, s, "GET", "/api/v1/rooms/"+id, nil, bearer(secrets[store.RoleEdit]))
			if room == 1 && i >= 4 {
				want429(t, rec)
			} else if rec.Code != 200 {
				t.Fatal(rec.Code)
			}
		}
	}
}

// TestOAuthBudgetApart: OAuth and metadata need no credential, and any web page can send them from the
// browser of a person. They must not use up what the links of that person need, nor the reverse.
func TestOAuthBudgetApart(t *testing.T) {
	const peer = "198.51.100.9:4000"
	cfg := config.Default()
	cfg.RateLimitAddress.N = 3
	setup := func(t *testing.T) (oauth, board func() *httptest.ResponseRecorder) {
		s, _ := configuredServer(t, cfg)
		room, secrets := newTestRoom(t, s)
		auth := "Authorization: Bearer " + bearer(secrets[store.RoleOwner])
		return func() *httptest.ResponseRecorder { return reqFrom(s, "GET", "/.well-known/x", peer, "") },
			func() *httptest.ResponseRecorder { return reqFrom(s, "GET", "/api/v1/rooms/"+room, peer, "", auth) }
	}
	t.Run("a board opens without the OAuth budget", func(t *testing.T) {
		oauth, board := setup(t)
		for range 3 {
			oauth()
		}
		want429(t, oauth())
		if rec := board(); rec.Code != 200 {
			t.Errorf("the board: %d", rec.Code)
		}
	})
	t.Run("an app finds the sign-in without the budget of links", func(t *testing.T) {
		oauth, board := setup(t)
		for range 3 {
			board()
		}
		want429(t, board())
		if rec := oauth(); rec.Code != 404 {
			t.Errorf("OAuth: %d", rec.Code)
		}
	})
}

func TestFailedAuthLimited(t *testing.T) {
	s, _ := newLimitServer(t, nil, nil)
	a, sa := newTestRoomFrom(t, s, "192.0.2.1:42")
	b, sb := newTestRoomFrom(t, s, "192.0.2.1:42")
	for i := range 6 {
		room, wrong := a, sb
		if i%2 == 1 {
			room, wrong = b, sa
		}
		rec := reqFrom(s, "GET", "/api/v1/rooms/"+room, "198.51.100.9:4000", "", "Authorization: Bearer "+bearer(wrong[store.RoleEdit]))
		if i == 5 {
			want429(t, rec)
		} else if rec.Code != 401 {
			t.Fatal(rec.Code)
		}
	}
}

func TestAllowCredential(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitToken.N = 1
	cfg.RateLimitLink.N = 1
	s, clock := configuredServer(t, cfg)
	check := func(room, token string, want bool) {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/v1/rooms/"+room, nil)
		w := httptest.NewRecorder()
		ok := s.allowCredential(w, r, room, store.Credential{ID: "link", TokenID: token})
		if ok != want {
			t.Fatalf("allowed=%t, want %t", ok, want)
		}
		if !ok {
			want429(t, w)
		}
	}
	check("room", "first", true)
	check("room", "first", false)
	check("room", "second", true)
	check("room", "", true)
	check("room", "", false)
	check("other", "", true)
	clock.add(time.Minute)
	check("room", "first", true)
	check("room", "", true)
}

func TestTokenBudgetIncludesPresence(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimitToken.N = 1
	s, _ := configuredServer(t, cfg)
	room, secrets := newTestRoom(t, s)
	edit := secrets[store.RoleEdit]
	_, secret := mustToken(t, s, room, edit, "local", "read")
	path := "/api/v1/rooms/" + room
	if rec := doReq(t, s, "GET", path, nil, bearer(secret)); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	want429(t, doReq(t, s, "POST", path+"/presence", nil, bearer(secret)))
	if rec := doReq(t, s, "GET", path, nil, bearer(edit)); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
}
