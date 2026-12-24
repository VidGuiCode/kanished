package server

import (
	jsonv2 "encoding/json/v2"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/VidGuiCode/kanished/internal/crypto"
)

// A client id contains the whole registration, so the server keeps no table of AI apps that strangers
// could fill, and no app is ever forgotten (DECISIONS.md D-017). It is not signed: anybody can write
// one, as anybody can register, and it gives no access to anything.

const (
	clientIDPrefix = "kc1_"
	// maxReturnAddresses is how many return addresses an app can have, maxReturnAddressChars how long
	// they can be together: the client id has to fit into the address of the consent page.
	maxReturnAddresses    = 5
	maxReturnAddressChars = 2000
	maxClientNameChars    = 100 // code points
)

// oauthClient is a registered AI app. The order of the fields is a part of the format.
type oauthClient struct {
	RedirectURIs []string `json:"r"`
	Name         string   `json:"n"` // as cleanClientName leaves it
}

// id returns the client id of an app.
func (c oauthClient) id() (string, error) {
	text, err := jsonv2.Marshal(c)
	if err != nil {
		return "", fmt.Errorf("encode client id: %w", err)
	}
	return clientIDPrefix + crypto.B64U(text), nil
}

// parseClientID reads a client id. It accepts only what a registration of the same app would give now;
// anything else is an unknown app.
func parseClientID(id string) (c oauthClient, ok bool) {
	text, found := strings.CutPrefix(id, clientIDPrefix)
	if !found {
		return oauthClient{}, false
	}
	raw, err := crypto.DecodeB64U(text)
	if err != nil || jsonv2.Unmarshal(raw, &c) != nil {
		return oauthClient{}, false
	}
	if checkReturnAddresses(c.RedirectURIs) != "" || cleanClientName(c.Name) != c.Name {
		return oauthClient{}, false
	}
	// Every app has one id: no spaces, other order of the fields or unknown fields.
	if again, err := c.id(); err != nil || again != id {
		return oauthClient{}, false
	}
	return c, true
}

// cleanClientName returns the name an app gave itself, trimmed and cut.
func cleanClientName(name string) string {
	name = strings.TrimSpace(name)
	if runes := []rune(name); len(runes) > maxClientNameChars {
		name = strings.TrimSpace(string(runes[:maxClientNameChars]))
	}
	return name
}

// checkReturnAddresses checks all return addresses of an app. The sentence says what is wrong; it is
// empty when they are good.
func checkReturnAddresses(addresses []string) (problem string) {
	if len(addresses) < 1 || len(addresses) > maxReturnAddresses {
		return fmt.Sprintf("redirect_uris must have 1 to %d addresses.", maxReturnAddresses)
	}
	total := 0
	for _, a := range addresses {
		total += len(a)
	}
	if total > maxReturnAddressChars {
		return fmt.Sprintf("redirect_uris must have at most %d characters together.", maxReturnAddressChars)
	}
	for i, a := range addresses {
		if problem := checkReturnAddress(a); problem != "" {
			return fmt.Sprintf("redirect_uris[%d] %s.", i, problem)
		}
	}
	return ""
}

var (
	hostName = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	// numericHost matches a host whose last part is a number. A browser reads every such host as an IPv4
	// address: 2130706433 and 0x7f.1 are 127.0.0.1.
	numericHost = regexp.MustCompile(`(^|\.)([0-9]+|0[xX][0-9A-Fa-f]*)\.?$`)
)

// checkReturnAddress checks one return address. The code of a sign-in goes there, and the consent page
// shows its host to the person. So it refuses every host that Go and a browser would read as different
// ones, and every query that would bring a code of its own. It returns what is wrong, or "". An accepted
// address can still be one that a browser refuses: broken xn-- names and what follows a private-use scheme
// are not checked.
func checkReturnAddress(address string) (problem string) {
	const wrongKind = "must be https, http on localhost, 127.0.0.1 or [::1], or a private-use scheme with a dot"
	const capitals = "must have https or http in small letters"
	for i := range len(address) {
		if address[i] <= ' ' || address[i] > '~' {
			return "must have only printable ASCII characters and no spaces"
		}
	}
	u, err := url.Parse(address)
	if err != nil {
		return "is not a valid address"
	}
	if strings.Contains(address, "#") { // url.Parse does not tell an empty fragment
		return "must not have a fragment"
	}
	if u.User != nil {
		return "must not have a user name"
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return "has a query that cannot be read"
	}
	for _, name := range []string{"code", "state", "iss", "error"} {
		if query.Has(name) {
			return "must not have code, state, iss or error in its query"
		}
	}
	switch {
	// url.Parse makes the scheme small, but addresses are compared as they are written.
	case (u.Scheme == "https" || u.Scheme == "http") && !strings.HasPrefix(address, u.Scheme+":"):
		return capitals
	case u.Scheme == "https":
	case u.Scheme == "http" && isLoopbackHost(u.Hostname()):
	case strings.Contains(u.Scheme, "."): // an app on the device (RFC 8252 §7.1); it has no host to check
		return ""
	default:
		return wrongKind
	}
	// An address like https:example.com has no host for Go, but one for a browser.
	if !validHost(u.Hostname()) {
		return "must have a plain host name"
	}
	if !validPort(u) {
		return "must have a port from 1 to 65535, or none"
	}
	return ""
}

// isLoopbackHost reports whether a host is the person's own device. Other spellings are not accepted.
func isLoopbackHost(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// validHost accepts a name or an IP address. Go also takes %D0%B0 in a host, and a browser turns that
// into another name.
func validHost(host string) bool {
	if hostName.MatchString(host) && !numericHost.MatchString(host) {
		return true
	}
	ip, err := netip.ParseAddr(host) // only the usual spelling of IPv4
	return err == nil && ip.Zone() == ""
}

func validPort(u *url.URL) bool {
	if u.Port() == "" {
		return !strings.HasSuffix(u.Host, ":")
	}
	port, err := strconv.Atoi(u.Port())
	return err == nil && port >= 1 && port <= 65535
}
