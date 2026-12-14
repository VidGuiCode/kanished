package limits

import (
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func TestClientIP(t *testing.T) {
	ten := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("fd00::/8")}
	many := make([]string, 0, 25)
	for i := 0; i < 5; i++ {
		many = append(many, "203.0.113.99")
	}
	for i := 0; i < 20; i++ {
		many = append(many, "10.0.0.7")
	}
	cases := []struct {
		name    string
		remote  string
		xff     []string
		trusted []netip.Prefix
		want    string
	}{
		{"untrusted peer with a spoofed header", "198.51.100.9:4000", []string{"1.2.3.4"}, nil, "198.51.100.9"},
		{"trusted peer, no header", "10.0.0.2:4000", nil, ten, "10.0.0.2"},
		{"trusted peer, one entry", "10.0.0.2:4000", []string{"203.0.113.5"}, ten, "203.0.113.5"},
		{"chain: rightmost untrusted", "10.0.0.2:4000", []string{"6.6.6.6, 203.0.113.5, 10.0.0.3"}, ten, "203.0.113.5"},
		{"all entries trusted: leftmost", "10.0.0.2:4000", []string{"10.1.1.1, 10.0.0.3"}, ten, "10.1.1.1"},
		{"invalid entry in the middle", "10.0.0.2:4000", []string{"6.6.6.6, junk, 10.0.0.3"}, ten, "10.0.0.3"},
		{"invalid last entry", "10.0.0.2:4000", []string{"6.6.6.6, junk"}, ten, "10.0.0.2"},
		{"two headers are one list", "10.0.0.2:4000", []string{"6.6.6.6", "203.0.113.5, 10.0.0.3"}, ten, "203.0.113.5"},
		{"entries with ports", "10.0.0.2:4000", []string{"203.0.113.5:1234, 10.0.0.3:80"}, ten, "203.0.113.5"},
		{"ipv6 entry with port", "10.0.0.2:4000", []string{"[2001:db8::1]:443"}, ten, "2001:db8::1"},
		{"ipv6 peer and chain", "[fd00::1]:4000", []string{"2001:db8::5, fd00::2"}, ten, "2001:db8::5"},
		{"ipv4-mapped peer", "[::ffff:10.0.0.2]:4000", []string{"203.0.113.5"}, ten, "203.0.113.5"},
		{"ipv4-mapped entry", "10.0.0.2:4000", []string{"::ffff:203.0.113.5"}, ten, "203.0.113.5"},
		{"only the last 20 entries", "10.0.0.2:4000", []string{strings.Join(many, ", ")}, ten, "10.0.0.7"},
		{"garbage RemoteAddr", "nonsense", []string{"203.0.113.5"}, ten, "invalid IP"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/", nil)
			r.RemoteAddr = c.remote
			for _, v := range c.xff {
				r.Header.Add("X-Forwarded-For", v)
			}
			r.Header.Set("X-Real-IP", "9.9.9.9")
			r.Header.Set("Forwarded", "for=8.8.8.8")
			if got := ClientIP(r, c.trusted).String(); got != c.want {
				t.Fatalf("ClientIP = %s, want %s", got, c.want)
			}
		})
	}
}

func TestIPKey(t *testing.T) {
	a := netip.MustParseAddr("2001:db8:1:2::1")
	b := netip.MustParseAddr("2001:db8:1:2:ffff::9")
	c := netip.MustParseAddr("2001:db8:1:3::1")
	if IPKey(netip.MustParseAddr("203.0.113.5")) != "203.0.113.5" {
		t.Error("ipv4 is not the full address")
	}
	if IPKey(a) != IPKey(b) || IPKey(a) != "2001:db8:1:2::/64" {
		t.Errorf("one /64: %s %s", IPKey(a), IPKey(b))
	}
	if IPKey(a) == IPKey(c) {
		t.Error("two /64 share a key")
	}
	if IPKey(netip.MustParseAddr("fe80::1%eth0")) != "fe80::/64" {
		t.Errorf("zone: %s", IPKey(netip.MustParseAddr("fe80::1%eth0")))
	}
	if IPKey(netip.Addr{}) != "invalid" {
		t.Error("zero address")
	}
}

func TestIsTrusted(t *testing.T) {
	p := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	if !IsTrusted(netip.MustParseAddr("10.2.3.4"), p) || IsTrusted(netip.MustParseAddr("11.0.0.1"), p) || IsTrusted(netip.Addr{}, p) {
		t.Fatal("IsTrusted")
	}
}
