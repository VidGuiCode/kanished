package server

import (
	"slices"
	"strings"
	"testing"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// claudeID is base64url of {"r":["https://claude.ai/api/mcp/auth_callback"],"n":"Claude"} after "kc1_",
// made with another program. AI apps keep their id for years: when this test fails, their ids are lost.
const claudeID = "kc1_eyJyIjpbImh0dHBzOi8vY2xhdWRlLmFpL2FwaS9tY3AvYXV0aF9jYWxsYmFjayJdLCJuIjoiQ2xhdWRlIn0"

func TestClientID(t *testing.T) {
	for _, c := range []struct {
		name, id string
		client   oauthClient
	}{
		{"claude.ai", claudeID, oauthClient{[]string{claudeReturn}, "Claude"}},
		// {"r":["http://localhost:5/cb?a=1&b=<2>","com.example.app:/cb"],"n":"Fünf & \"zwei\""}
		{"special characters", "kc1_eyJyIjpbImh0dHA6Ly9sb2NhbGhvc3Q6NS9jYj9hPTEmYj08Mj4iLCJjb20uZXhhbXBsZS5hcHA6L2NiIl0sIm4iOiJGw7xuZiAmIFwiendlaVwiIn0",
			oauthClient{[]string{"http://localhost:5/cb?a=1&b=<2>", "com.example.app:/cb"}, `Fünf & "zwei"`}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if id, err := c.client.id(); err != nil || id != c.id {
				t.Errorf("id = %q, %v", id, err)
			}
			got, ok := parseClientID(c.id)
			if !ok || got.Name != c.client.Name || !slices.Equal(got.RedirectURIs, c.client.RedirectURIs) {
				t.Errorf("read %+v, %t", got, ok)
			}
		})
	}
}

// TestClientIDUnknown: reading an id checks everything that a registration checks.
func TestClientIDUnknown(t *testing.T) {
	made := func(text string) string { return clientIDPrefix + crypto.B64U([]byte(text)) }
	for name, id := range map[string]string{
		"empty":                "",
		"prefix only":          clientIDPrefix,
		"no prefix":            strings.TrimPrefix(claudeID, clientIDPrefix),
		"other prefix":         "kc2_" + strings.TrimPrefix(claudeID, clientIDPrefix),
		"cut":                  claudeID[:len(claudeID)-4],
		"padding":              claudeID + "=",
		"line break":           claudeID + "\n",
		"changed":              strings.Replace(claudeID, "eyJ", "eyK", 1),
		"not JSON":             made("x"),
		"null":                 made("null"),
		"forbidden address":    made(`{"r":["http://evil.example/cb"],"n":"A"}`),
		"no address":           made(`{"r":[],"n":"A"}`),
		"address with a code":  made(`{"r":["https://a.example/?code=x"],"n":"A"}`),
		"name too long":        made(`{"r":["https://a.example/"],"n":"` + strings.Repeat("x", 101) + `"}`),
		"name not trimmed":     made(`{"r":["https://a.example/"],"n":"A "}`),
		"no name":              made(`{"r":["https://a.example/"]}`),
		"unknown field":        made(`{"r":["https://a.example/"],"n":"A","x":1}`),
		"field twice":          made(`{"r":["https://a.example/"],"n":"B","n":"A"}`),
		"other order":          made(`{"n":"A","r":["https://a.example/"]}`),
		"not compact":          made(`{"r":["https://a.example/"], "n":"A"}`),
		"escaped for no cause": made(`{"r":["https://a.example/"],"n":"\u0041"}`),
	} {
		t.Run(name, func(t *testing.T) {
			if c, ok := parseClientID(id); ok || c.Name != "" || c.RedirectURIs != nil {
				t.Errorf("accepted: %+v", c)
			}
		})
	}
	// The form of the cases above is good otherwise.
	if _, ok := parseClientID(made(`{"r":["https://a.example/"],"n":"A"}`)); !ok {
		t.Error("a good id is refused")
	}
}

func TestCleanClientName(t *testing.T) {
	for in, want := range map[string]string{
		"":                                    "",
		" \tClaude\n":                         "Claude",
		strings.Repeat("ü", 100):              strings.Repeat("ü", 100),
		strings.Repeat("ü", 101):              strings.Repeat("ü", 100),
		strings.Repeat("a", 99) + " and more": strings.Repeat("a", 99),
	} {
		if got := cleanClientName(in); got != want || cleanClientName(got) != got {
			t.Errorf("cleanClientName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCheckReturnAddress(t *testing.T) {
	for _, good := range []string{
		claudeReturn,
		"https://chatgpt.com/connector/oauth/abc_DEF-1",
		"https://a.example:8443/cb",
		"https://A.example/cb",
		"COM.example.app:/cb",
		"https://a.example",
		"https://192.0.2.1/cb",
		"https://1.2.3.example/cb",
		"https://0x7f.example./cb",
		"https://a.example1/cb",
		"https://[2001:db8::1]:8443/cb",
		"https://xn--80ak6aa92e.example/cb",
		"https://a.example/cb?b=2&a=1&flag",
		"https://a.example/cb?mycode=1&next=%2Fx",
		"http://localhost/callback",
		"http://localhost:33418/callback",
		"http://127.0.0.1:65535/callback",
		"http://[::1]:1/callback",
		"com.example.app:/cb",
		"com.example.app:cb",
		"com.example.app://cb/x?y=1",
	} {
		if problem := checkReturnAddress(good); problem != "" {
			t.Errorf("%s: %s", good, problem)
		}
	}
	for name, bad := range map[string]string{
		"empty":                           "",
		"no scheme":                       "claude.ai/cb",
		"path only":                       "/cb",
		"http elsewhere":                  "http://evil.example/cb",
		"http, name that begins the same": "http://localhost.evil.example/cb",
		"http, another loopback address":  "http://127.0.0.2/cb",
		"http, loopback in capitals":      "http://LOCALHOST/cb",
		"https in capitals":               "HTTPS://a.example:8443/cb",
		"https with one capital":          "Https://a.example/cb",
		"http in capitals":                "HTTP://localhost:5/callback",
		"script":                          "javascript:alert(1)",
		"data":                            "data:text/html,x",
		"private-use scheme, no dot":      "myapp:/cb",
		"Cyrillic a in the host":          "https://cl\u0430ude.ai/cb",
		"the same, escaped":               "https://cl%D0%B0ude.ai/cb",
		"not ASCII in the path":           "https://a.example/ü",
		"space":                           "https://a.example/a b",
		"space at the end":                "https://a.example/cb ",
		"line break":                      "https://a.example/cb\n",
		"control character":               "https://a.example/\x7f",
		"user info":                       "https://claude.ai@evil.example/cb",
		"empty user info":                 "https://@evil.example/cb",
		"user info on loopback":           "http://user@localhost:5/callback",
		"user info, private-use scheme":   "com.example.app://user@x/cb",
		"no host, port":                   "https://:443/cb",
		"no host":                         "https:///evil/cb",
		"one slash":                       "https:/evil.example/cb",
		"opaque":                          "https:evil.example/cb",
		"opaque loopback":                 "http:localhost/cb",
		"backslash":                       `https://claude.ai\.evil.example/cb`,
		"quote in the host":               `https://claude.ai".evil.example/cb`,
		"IPv4 as one number":              "https://2130706433/cb",
		"IPv4 in hexadecimal":             "https://0x7f.1/cb",
		"IPv4, last part in hexadecimal":  "https://127.0.0.0X1/cb",
		"IPv4, a part is empty hex":       "https://a.0x/cb",
		"IPv4 in octal":                   "https://0177.0.0.1/cb",
		"IPv4, part too large":            "https://1.2.3.256/cb",
		"IPv4 with a dot at the end":      "https://192.0.2.1./cb",
		"name that ends in a number":      "https://a.1/cb",
		"zone":                            "https://[fe80::1%25eth0]/cb",
		"port 0":                          "https://a.example:0/cb",
		"port too large":                  "https://a.example:65536/cb",
		"port far too large":              "http://localhost:99999999999999999999/cb",
		"port without a number":           "https://a.example:/cb",
		"port that is a word":             "https://a.example:x/cb",
		"fragment":                        "https://a.example/cb#x",
		"empty fragment":                  "https://a.example/cb#",
		"code":                            "http://localhost:5/callback?code=x",
		"state":                           "https://a.example/cb?a=1&state",
		"iss":                             "https://a.example/cb?iss=x",
		"error":                           "https://a.example/cb?error=x",
		"code, escaped":                   "https://a.example/cb?%63ode=x",
		"code behind a semicolon":         "https://a.example/cb?a=1;code=x",
		"code, private-use scheme":        "com.example.app:cb?code=x",
		"broken escape":                   "https://a.example/cb?a=%zz",
	} {
		if checkReturnAddress(bad) == "" {
			t.Errorf("%s: %q is accepted", name, bad)
		}
	}
}
