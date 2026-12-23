package server

import (
	"bytes"
	"crypto/tls"
	"net/http/httptest"
	"net/netip"
	"testing"
)

func TestPublicOrigin(t *testing.T) {
	const proxy, stranger = "172.30.80.1:50000", "203.0.113.9:50000"
	cases := []struct {
		name   string
		config string
		peer   string
		tls    bool
		proto  []string // X-Forwarded-Proto
		want   string
	}{
		{"setting wins", "https://kanban.example.org", stranger, false, nil, "https://kanban.example.org"},
		{"setting wins over TLS and the proxy", "http://kanban.example.org:8080", proxy, true, []string{"https"}, "http://kanban.example.org:8080"},
		{"plain request", "", stranger, false, nil, "http://board.example.com"},
		{"TLS", "", stranger, true, nil, "https://board.example.com"},
		{"trusted proxy", "", proxy, false, []string{"https"}, "https://board.example.com"},
		{"trusted proxy, IPv4 in IPv6 form", "", "[::ffff:172.30.80.1]:50000", false, []string{"https"}, "https://board.example.com"},
		{"trusted proxy without the header", "", proxy, false, nil, "http://board.example.com"},
		{"trusted proxy, plain http", "", proxy, false, []string{"http"}, "http://board.example.com"},
		{"trusted proxy, another value", "", proxy, false, []string{"HTTPS, http"}, "http://board.example.com"},
		{"trusted proxy, two headers", "", proxy, false, []string{"https", "http"}, "http://board.example.com"},
		{"unknown peer with the header", "", stranger, false, []string{"https"}, "http://board.example.com"},
		{"peer that does not parse", "", "pipe", false, []string{"https"}, "http://board.example.com"},
	}
	s := newTestServerWithLog(t, &bytes.Buffer{})
	s.cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("172.30.80.0/24")}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s.cfg.PublicURL = c.config
			r := httptest.NewRequest("POST", "http://board.example.com/mcp", nil)
			r.RemoteAddr = c.peer
			if c.tls {
				r.TLS = &tls.ConnectionState{}
			}
			for _, v := range c.proto {
				r.Header.Add("X-Forwarded-Proto", v)
			}
			if got := s.publicOrigin(r); got != c.want {
				t.Errorf("publicOrigin = %q, want %q", got, c.want)
			}
		})
	}
}
