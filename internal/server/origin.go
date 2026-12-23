package server

import (
	"net/http"
	"net/netip"

	"github.com/VidGuiCode/kanished/internal/limits"
)

// publicOrigin returns the origin people reach this server at, without a slash at the end:
// KANISHED_PUBLIC_URL when it is set, else what the request says (DECISIONS.md D-016). Without the
// setting the host is the one the client asked for, so the result goes only into the answer to that
// same request.
func (s *Server) publicOrigin(r *http.Request) string {
	if s.cfg.PublicURL != "" {
		return s.cfg.PublicURL
	}
	if r.TLS != nil || s.forwardedHTTPS(r) {
		return "https://" + r.Host
	}
	return "http://" + r.Host
}

// forwardedHTTPS reports whether a trusted proxy says that the client came over https. Only one header
// that is exactly "https" counts: a second one can come from the client.
func (s *Server) forwardedHTTPS(r *http.Request) bool {
	proto := r.Header.Values("X-Forwarded-Proto")
	if len(proto) != 1 || proto[0] != "https" {
		return false
	}
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	return err == nil && limits.IsTrusted(peer.Addr().Unmap(), s.cfg.TrustedProxies)
}
