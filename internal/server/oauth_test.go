package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
)

const claudeReturn = "https://claude.ai/api/mcp/auth_callback"

// register sends a registration and returns the answer.
func register(s *Server, body string) *httptest.ResponseRecorder {
	return reqFrom(s, "POST", "/oauth/register", "198.51.100.9:4000", body)
}

// registerBody is the text of a registration with these addresses.
func registerBody(t *testing.T, name string, addresses ...string) string {
	t.Helper()
	b, err := json.Marshal(map[string]any{"redirect_uris": addresses, "client_name": name})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// wantOAuthError checks an error in the format of OAuth and returns its sentence.
func wantOAuthError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) string {
	t.Helper()
	var got map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("%d %s: %v", rec.Code, rec.Body, err)
	}
	if rec.Code != status || got["error"] != code || got["error_description"] == "" || len(got) != 2 {
		t.Fatalf("got %d %s, want %d %s", rec.Code, rec.Body, status, code)
	}
	return got["error_description"]
}

func TestOAuthMetadata(t *testing.T) {
	const resource = `{"resource":"ORIGIN/mcp","authorization_servers":["ORIGIN"],"bearer_methods_supported":["header"],"resource_name":"Kanished"}`
	const authServer = `{"issuer":"ORIGIN","authorization_endpoint":"ORIGIN/oauth/authorize","token_endpoint":"ORIGIN/oauth/token",` +
		`"registration_endpoint":"ORIGIN/oauth/register","response_types_supported":["code"],` +
		`"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],` +
		`"token_endpoint_auth_methods_supported":["none"],"authorization_response_iss_parameter_supported":true}`
	s := newTestServerWithLog(t, &bytes.Buffer{})
	for _, origin := range []struct{ config, want string }{
		{"", "http://example.com"}, // the host of httptest.NewRequest
		{"https://board.example.org", "https://board.example.org"},
	} {
		s.cfg.PublicURL = origin.config
		for path, body := range map[string]string{
			"/.well-known/oauth-protected-resource":     resource,
			"/.well-known/oauth-protected-resource/mcp": resource,
			"/.well-known/oauth-authorization-server":   authServer,
		} {
			rec := reqFrom(s, "GET", path, "198.51.100.9:4000", "")
			want := strings.ReplaceAll(body, "ORIGIN", origin.want) + "\n"
			if rec.Code != http.StatusOK || rec.Body.String() != want {
				t.Errorf("%s: %d\n got %s\nwant %s", path, rec.Code, rec.Body, want)
			}
			if h := rec.Header(); h.Get("Content-Type") != "application/json" || h.Get("Cache-Control") != "max-age=300" {
				t.Errorf("%s: headers %v", path, h)
			}
		}
	}
}

// TestOAuthOtherAddresses: an AI app that tries addresses must never take the web app for an answer.
func TestOAuthOtherAddresses(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const peer = "198.51.100.9:4000"
	for _, c := range []struct {
		method, path string
		status       int
		allow        string
	}{
		{"GET", "/.well-known/openid-configuration", 404, ""},
		{"GET", "/.well-known/oauth-authorization-server/mcp", 404, ""},
		{"GET", "/.well-known/oauth-protected-resource/", 404, ""},
		{"GET", "/.well-known%2Fopenid-configuration", 404, ""},
		{"GET", "/.well-known/", 404, ""},
		{"POST", "/.well-known/x", 404, ""},
		{"GET", "/oauth/", 404, ""},
		{"GET", "/oauth/x", 404, ""},
		{"GET", "/oauth/x.js", 404, ""},
		{"GET", "/oauth/authorize/", 404, ""},
		{"DELETE", "/oauth/x", 404, ""},
		{"GET", "/oauth/register", 405, "POST"},
		{"OPTIONS", "/oauth/register", 405, "POST"},
		{"POST", "/oauth/authorize", 405, "GET, HEAD"},
		{"POST", "/oauth/authorize/info", 405, "GET, HEAD"},
		{"GET", "/oauth/consent", 405, "POST"},
		{"GET", "/oauth/token", 405, "POST"},
		{"OPTIONS", "/oauth/token", 405, "POST"},
		{"POST", "/.well-known/oauth-authorization-server", 405, "GET, HEAD"},
		{"PUT", "/.well-known/oauth-protected-resource/mcp", 405, "GET, HEAD"},
	} {
		t.Run(c.method+" "+c.path, func(t *testing.T) {
			rec := reqFrom(s, c.method, c.path, peer, "")
			status, code, _ := errorBody(t, rec)
			want := map[int]string{404: "not_found", 405: "method_not_allowed"}[c.status]
			if status != c.status || code != want || rec.Header().Get("Allow") != c.allow {
				t.Errorf("got %d %s, Allow %q", status, code, rec.Header().Get("Allow"))
			}
		})
	}
	page := reqFrom(s, "GET", "/oauth/authorize?client_id=x", peer, "")
	if page.Code != http.StatusOK || !strings.HasPrefix(page.Header().Get("Content-Type"), "text/html") || page.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("the page: %d %v", page.Code, page.Header())
	}
	if rec := reqFrom(s, "HEAD", "/.well-known/oauth-authorization-server", peer, ""); rec.Code != http.StatusOK {
		t.Errorf("HEAD: %d", rec.Code)
	}
}

func TestRegisterResponse(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.now = func() time.Time { return time.Unix(1_800_000_000, 999_000_000) }
	rec := register(s, `{"redirect_uris":["`+claudeReturn+`"],"client_name":" Claude ","token_endpoint_auth_method":"client_secret_post",`+
		`"grant_types":["implicit"],"response_types":["token"],"scope":"x","logo_uri":"https://claude.ai/logo.png"}`)
	want := `{"client_id":"` + claudeID + `","client_id_issued_at":1800000000,"client_name":"Claude",` +
		`"redirect_uris":["` + claudeReturn + `"],"token_endpoint_auth_method":"none",` +
		`"grant_types":["authorization_code","refresh_token"],"response_types":["code"]}` + "\n"
	if rec.Code != http.StatusCreated || rec.Body.String() != want {
		t.Errorf("%d\n got %s\nwant %s", rec.Code, rec.Body, want)
	}
	if h := rec.Header(); h.Get("Content-Type") != "application/json" || h.Get("Cache-Control") != "no-store" {
		t.Errorf("headers %v", h)
	}
}

func TestRegisterValidation(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	const badMetadata, badAddress = "invalid_client_metadata", "invalid_redirect_uri"
	long := func(n int) string { return "https://a.example/" + strings.Repeat("x", n-len("https://a.example/")) }
	for name, c := range map[string]struct{ body, code string }{
		"https":                      {registerBody(t, "A", claudeReturn), ""},
		"loopback":                   {registerBody(t, "A", "http://localhost:33418/callback"), ""},
		"private-use scheme":         {registerBody(t, "A", "com.example.app:/cb"), ""},
		"five addresses":             {registerBody(t, "A", slices.Repeat([]string{claudeReturn}, 5)...), ""},
		"no name":                    {`{"redirect_uris":["` + claudeReturn + `"]}`, ""},
		"2000 characters":            {registerBody(t, "A", long(2000)), ""},
		"2000 characters together":   {registerBody(t, "A", long(1000), long(1000)), ""},
		"2001 characters":            {registerBody(t, "A", long(2001)), badAddress},
		"2001 characters together":   {registerBody(t, "A", long(1000), long(1001)), badAddress},
		"http elsewhere":             {registerBody(t, "A", "http://evil.example/cb"), badAddress},
		"script":                     {registerBody(t, "A", "javascript:alert(1)"), badAddress},
		"second one bad":             {registerBody(t, "A", claudeReturn, claudeReturn+"#x"), badAddress},
		"six addresses":              {registerBody(t, "A", slices.Repeat([]string{claudeReturn}, 6)...), badAddress},
		"empty list":                 {`{"redirect_uris":[]}`, badAddress},
		"null instead of a list":     {`{"redirect_uris":null}`, badMetadata},
		"no addresses":               {`{"client_name":"A"}`, badMetadata},
		"not a list":                 {`{"redirect_uris":"` + claudeReturn + `"}`, badMetadata},
		"name is a number":           {`{"redirect_uris":["` + claudeReturn + `"],"client_name":5}`, badMetadata},
		"bad JSON":                   {`{"redirect_uris":`, badMetadata},
		"two values":                 {registerBody(t, "A", claudeReturn) + `{}`, badMetadata},
		"no body":                    {"", badMetadata},
		"over 16 KiB":                {`{"redirect_uris":["` + claudeReturn + `"],"x":"` + strings.Repeat("x", registerBodyLimit) + `"}`, badMetadata},
		"exactly 16 KiB is accepted": {padded(`{"redirect_uris":["` + claudeReturn + `"]}`), ""},
	} {
		t.Run(name, func(t *testing.T) {
			rec := register(s, c.body)
			if c.code != "" {
				if text := wantOAuthError(t, rec, http.StatusBadRequest, c.code); strings.Contains(text, "example") || strings.Contains(text, "alert") {
					t.Errorf("the error repeats an address: %s", text)
				}
				return
			}
			if rec.Code != http.StatusCreated {
				t.Fatalf("%d %s", rec.Code, rec.Body)
			}
		})
	}
	if text := wantOAuthError(t, register(s, registerBody(t, "A", claudeReturn, "http://evil.example/")), 400, badAddress); !strings.HasPrefix(text, "redirect_uris[1] must be https") {
		t.Errorf("the error does not name the address: %s", text)
	}
	if text := wantOAuthError(t, register(s, padded(registerBody(t, "A", claudeReturn))+" "), 400, badMetadata); text != "The request is too large." {
		t.Errorf("too large: %s", text)
	}
}

// TestRegisterBodyIncomplete: what arrived is not registered, even when it is a whole request by itself.
func TestRegisterBodyIncomplete(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	body := io.MultiReader(strings.NewReader(registerBody(t, "A", claudeReturn)), iotest.ErrReader(io.ErrUnexpectedEOF))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest("POST", "/oauth/register", body))
	if text := wantOAuthError(t, rec, http.StatusBadRequest, "invalid_client_metadata"); text != "The request did not arrive completely." {
		t.Error(text)
	}
}

// padded returns text with spaces up to the body limit of a registration.
func padded(text string) string { return text + strings.Repeat(" ", registerBodyLimit-len(text)) }

// TestRegisterStoresNothing: an id works on another server too, so also after a restart, and neither
// the data folder nor the log knows of the app.
func TestRegisterStoresNothing(t *testing.T) {
	var log bytes.Buffer
	s := newTestServerWithLog(t, &log)
	files := func() (names []string) {
		if err := filepath.WalkDir(s.cfg.DataDir, func(p string, _ os.DirEntry, err error) error {
			names = append(names, p)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return names
	}
	before := files()
	body := registerBody(t, "Some app", "https://app.example/cb")
	first := registeredID(t, register(s, body))
	if after := files(); !slices.Equal(before, after) {
		t.Errorf("files before %v, after %v", before, after)
	}
	for _, word := range []string{"Some app", "app.example", first} {
		if strings.Contains(log.String(), word) {
			t.Errorf("the log has %q", word)
		}
	}
	if again := registeredID(t, register(newTestServerWithLog(t, &bytes.Buffer{}), body)); again != first {
		t.Errorf("another server gives another id")
	}
	c, ok := parseClientID(first)
	if !ok || c.Name != "Some app" || !slices.Equal(c.RedirectURIs, []string{"https://app.example/cb"}) {
		t.Errorf("read %+v, %t", c, ok)
	}
}

// registeredID returns the client id of a successful registration.
func registeredID(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var got registration
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusCreated {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	return got.ClientID
}

// TestRegisterRateLimited: registration has a wide budget per address, and its 429 is one that OAuth
// clients read.
func TestRegisterRateLimited(t *testing.T) {
	cfg := config.Default()
	cfg.RateLimit.N = 1
	cfg.RateLimitAddress = config.RateLimit{N: 5, Per: time.Minute}
	s, clock := configuredServer(t, cfg)
	body := registerBody(t, "A", claudeReturn)
	for i := range 5 {
		if rec := register(s, body); rec.Code != http.StatusCreated {
			t.Fatalf("registration %d: %d", i+1, rec.Code)
		}
	}
	rec := register(s, body)
	wantOAuthError(t, rec, http.StatusTooManyRequests, "temporarily_unavailable")
	if retry, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || retry != 12 {
		t.Errorf("Retry-After %q, want 12", rec.Header().Get("Retry-After"))
	}
	clock.add(12 * time.Second)
	if rec := register(s, body); rec.Code != http.StatusCreated {
		t.Errorf("after the wait: %d", rec.Code)
	}
}

// TestRegisterWithoutMemory: a body that finds no memory gets the 429 of OAuth clients too.
func TestRegisterWithoutMemory(t *testing.T) {
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.apiBodies = newUploads(1, 1)
	s.memoryWait = time.Millisecond
	rec := register(s, padded(registerBody(t, "A", claudeReturn)))
	wantOAuthError(t, rec, http.StatusTooManyRequests, "temporarily_unavailable")
	if rec.Header().Get("Retry-After") != "5" {
		t.Errorf("Retry-After %q", rec.Header().Get("Retry-After"))
	}
}
